"""An organisation's seats are synced to Stripe in the background, once an hour
at most, however many changes were made."""

from datetime import timedelta
from unittest.mock import MagicMock, patch
from uuid import uuid4

import pytest
from django.db import transaction
from django.test import override_settings
from django.utils import timezone

from api.models import Organisation
from ee.billing import seats
from ee.billing import stripe as billing

LOCMEM = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
MINUTE = 60
HOUR = 60 * MINUTE


class Worker:
    """A clock, and the jobs due as it moves."""

    def __init__(self):
        self.now = 1_000_000.0
        self.jobs = []

    def enqueue_in(self, delay, func, *args, queue_name):
        assert queue_name == "default"
        self.jobs.append((self.now + delay.total_seconds(), func, args))

    def advance(self, seconds):
        until = self.now + seconds
        while due := [job for job in self.jobs if job[0] <= until]:
            job = min(due, key=lambda job: job[0])
            self.jobs.remove(job)
            self.now, func, args = job
            func(*args)
        self.now = until


@pytest.fixture
def worker():
    worker = Worker()
    with override_settings(APP_HOST="cloud", CACHES=LOCMEM), patch.object(
        seats.django_rq, "get_scheduler", return_value=worker
    ):
        seats.cache.clear()
        yield worker


@pytest.fixture
def bill():
    with patch.object(seats, "update_stripe_subscription_seats") as bill:
        yield bill


@pytest.fixture
def organisation(transactional_db):
    organisation = Organisation.objects.create(
        name=f"Seats {uuid4().hex[:6]}",
        identity_key="00" * 32,
        plan=Organisation.PRO_PLAN,
        stripe_subscription_id="sub_123",
    )
    # Loaded: its id is a string, as on the one the job loads.
    return Organisation.objects.get(id=organisation.id)


class TestHourlySync:
    def test_a_change_is_billed_an_hour_later(self, worker, bill, organisation):
        seats.schedule_seat_sync(organisation)
        worker.advance(59 * MINUTE)
        bill.assert_not_called()

        worker.advance(MINUTE)
        bill.assert_called_once_with(organisation)

    def test_changes_within_the_hour_share_one_sync(self, worker, bill, organisation):
        for _ in range(10):
            seats.schedule_seat_sync(organisation)
            worker.advance(5 * MINUTE)
        assert len(worker.jobs) == 1

        worker.advance(3 * HOUR)
        assert bill.call_count == 1

    def test_steady_changes_are_billed_every_hour(self, worker, bill, organisation):
        for _ in range(6 * 4):
            seats.schedule_seat_sync(organisation)
            worker.advance(15 * MINUTE)

        assert 5 <= bill.call_count <= 6

    def test_a_change_during_the_sync_gets_its_own(self, worker, bill, organisation):
        bill.side_effect = lambda org: (
            bill.call_count == 1 and seats.schedule_seat_sync(org)
        )
        seats.schedule_seat_sync(organisation)
        worker.advance(HOUR)
        assert bill.call_count == 1

        worker.advance(HOUR)
        assert bill.call_count == 2

    def test_organisations_are_synced_separately(self, worker, bill, organisation):
        other = Organisation.objects.create(
            name="Other", identity_key="00" * 32, stripe_subscription_id="sub_456"
        )
        seats.schedule_seat_sync(organisation)
        worker.advance(30 * MINUTE)
        seats.schedule_seat_sync(other)
        worker.advance(30 * MINUTE)

        bill.assert_called_once_with(organisation)

    def test_a_queue_error_does_not_block_the_next_change(
        self, worker, bill, organisation
    ):
        with patch.object(
            seats.django_rq, "get_scheduler", side_effect=ConnectionError
        ):
            seats.schedule_seat_sync(organisation)
        seats.schedule_seat_sync(organisation)
        worker.advance(HOUR)

        bill.assert_called_once_with(organisation)


class TestScheduling:
    def test_waits_for_the_commit(self, worker, organisation):
        with transaction.atomic():
            seats.schedule_seat_sync(organisation)
            assert worker.jobs == []
        assert len(worker.jobs) == 1

    def test_a_rolled_back_change_is_not_scheduled(self, worker, organisation):
        with pytest.raises(RuntimeError), transaction.atomic():
            seats.schedule_seat_sync(organisation)
            raise RuntimeError
        assert worker.jobs == []

    def test_self_hosted_schedules_nothing(self, worker, organisation):
        with override_settings(APP_HOST="self"):
            seats.schedule_seat_sync(organisation)
        assert worker.jobs == []

    def test_a_queue_error_does_not_fail_the_change(self, worker, organisation):
        with patch.object(
            seats.django_rq, "get_scheduler", side_effect=ConnectionError
        ) as get_scheduler:
            seats.schedule_seat_sync(organisation)
        get_scheduler.assert_called_once()


class TestNothingToBill:
    @pytest.mark.parametrize(
        "changed",
        [
            {"deleted_at": timezone.now() - timedelta(minutes=5)},
            {"stripe_subscription_id": None},
        ],
        ids=["pending-deletion", "no-subscription"],
    )
    def test_skips_an_organisation_that_changed_meanwhile(
        self, changed, worker, bill, organisation
    ):
        seats.schedule_seat_sync(organisation)
        Organisation.objects.filter(id=organisation.id).update(**changed)
        worker.advance(HOUR)

        bill.assert_not_called()

    def test_skips_a_purged_organisation(self, worker, bill, organisation):
        seats.schedule_seat_sync(organisation)
        organisation.delete()
        worker.advance(HOUR)

        bill.assert_not_called()


class TestStripeUpdate:
    @pytest.fixture
    def subscription(self):
        with patch.object(
            billing.settings, "STRIPE", {"secret_key": "sk_test"}
        ), patch.object(billing.stripe, "Subscription") as subscription:
            subscription.retrieve.return_value = {
                "items": {"data": [{"id": "si_1", "quantity": 4}]}
            }
            yield subscription

    def _update(self, count):
        with patch.object(billing, "get_org_billable_seats", return_value=count):
            billing.update_stripe_subscription_seats(
                MagicMock(stripe_subscription_id="sub_123")
            )

    def test_bills_a_new_count(self, subscription):
        self._update(14)

        subscription.modify.assert_called_once_with(
            "sub_123",
            items=[{"id": "si_1", "quantity": 14}],
            proration_behavior="always_invoice",
        )

    def test_an_unchanged_count_is_not_billed(self, subscription):
        self._update(4)

        subscription.modify.assert_not_called()
