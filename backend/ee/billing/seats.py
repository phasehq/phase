"""Syncs an organisation's seat count to Stripe in the background, at most
once an hour, so changes made close together are billed as one."""

from datetime import timedelta

import django_rq
from django.conf import settings
from django.core.cache import cache
from django.db import transaction

from api.models import Organisation
from ee.billing.stripe import update_stripe_subscription_seats

SEAT_SYNC_INTERVAL = timedelta(hours=1)


def _pending_key(organisation_id):
    return f"ee.billing.seat_sync_pending:{organisation_id}"


def schedule_seat_sync(organisation):
    """Call after a change to the organisation's members, service accounts or
    Agents. Safe inside a transaction, and never fails the change itself."""
    if settings.APP_HOST != "cloud":
        return
    organisation_id = organisation.id
    transaction.on_commit(lambda: _enqueue_seat_sync(organisation_id), robust=True)


def _enqueue_seat_sync(organisation_id):
    key = _pending_key(organisation_id)
    if cache.get(key):
        return
    django_rq.get_scheduler("scheduled-jobs").enqueue_in(
        SEAT_SYNC_INTERVAL, sync_seats, organisation_id, queue_name="default"
    )
    # Outlives the wait, but not by much: a lost job must not block the next.
    cache.set(key, True, timeout=2 * SEAT_SYNC_INTERVAL.total_seconds())


def sync_seats(organisation_id):
    # Cleared before counting, so a change made from here on gets its own sync.
    cache.delete(_pending_key(organisation_id))

    # Pending deletion: not billed. Restoring the organisation syncs its seats.
    organisation = Organisation.objects.filter(
        id=organisation_id, deleted_at=None
    ).first()
    if organisation is None or not organisation.stripe_subscription_id:
        return
    update_stripe_subscription_seats(organisation)
