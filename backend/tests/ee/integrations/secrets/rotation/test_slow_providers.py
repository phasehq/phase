"""Providers that take minutes to apply a change, such as ElastiCache."""

from dataclasses import replace
from datetime import timedelta
from itertools import count
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from django.utils import timezone

from api.models import RotatingSecret, RotatingSecretCredential
from ee.integrations.secrets.providers.base import MintResult
from ee.integrations.secrets.providers.exceptions import (
    ProviderConfigError,
    ProviderNotFound,
    ProviderTransientError,
)
from ee.integrations.secrets.rotation import engine


class _Credentials(list):
    """The queryset calls the engine makes, over a list."""

    def filter(
        self,
        status=None,
        status__in=None,
        created_at__lt=None,
        revoked_at__isnull=None,
        rotating_secret_id=None,
    ):
        return _Credentials(
            c
            for c in self
            if (status is None or c.status == status)
            and (status__in is None or c.status in status__in)
            and (created_at__lt is None or c.created_at < created_at__lt)
            and (revoked_at__isnull is None or (c.revoked_at is None) == revoked_at__isnull)
        )

    def select_related(self, *fields):
        return self

    def exclude(self, id=None):
        return _Credentials(c for c in self if c.id != id)

    def order_by(self, field):
        return _Credentials(
            sorted(self, key=lambda c: c.created_at, reverse=field.startswith("-"))
        )

    def first(self):
        return self[0] if self else None

    def exists(self):
        return bool(self)

    def all(self):
        return self


class _Slow:
    """A rotating secret on a provider that is busy after every change."""

    def __init__(self):
        self.settled = True
        self.credentials = _Credentials()
        self.served = []
        self.events = []
        self._ids = count(1)
        self.rs = MagicMock(
            id="rs-1",
            is_active=True,
            health=RotatingSecret.HEALTHY,
            consecutive_failure_count=0,
            credentials=self.credentials,
            rotation_interval=timedelta(days=30),
            revocation_delay=timedelta(minutes=1),
            deleted_at=None,
        )
        self.provider = MagicMock(
            applies_slowly=True, uses_live_values=True, max_live_credentials=2
        )
        self.provider.name = "AWS ElastiCache"
        self.provider.is_settled.side_effect = lambda *args: self.settled
        self.provider.mint.side_effect = self._mint
        self.provider.revoke.side_effect = self._change
        self.provider.teardown.return_value = None
        self.check_account = MagicMock()
        self.target_in_use = MagicMock(return_value=False)

    def _change(self, *args, **kwargs):
        self.settled = False

    def _mint(self, *args, **kwargs):
        self._change()
        name = f"password-{next(self._ids)}"
        return MintResult(provider_credential_id=name, values={"password": name})

    def add(self, status, **kwargs):
        number = next(self._ids)
        credential = SimpleNamespace(
            **{
                "id": f"cred-{number}",
                "rotating_secret": self.rs,
                "status": status,
                "provider_credential_id": f"password-{number}",
                "encrypted_values": {},
                "metadata": {},
                "failure_count": 0,
                "revoke_job_id": None,
                "revoked_at": None,
                "created_at": timezone.now(),
                "save": lambda **kwargs: None,
                "refresh_from_db": lambda: None,
                **kwargs,
            }
        )
        self.credentials.append(credential)
        return credential

    def rotate(self):
        engine.perform_rotation("rs-1")

    def revoke(self, credential, **kwargs):
        engine.revoke_credential(credential.id, **kwargs)


@pytest.fixture
def slow(monkeypatch):
    slow = _Slow()

    secrets, credentials = MagicMock(), MagicMock()
    for name in ("HEALTHY", "DEGRADED", "FAILED"):
        setattr(secrets, name, getattr(RotatingSecret, name))
    secrets.objects.select_for_update.return_value.get.return_value = slow.rs
    for name in ("PENDING", "ACTIVE", "EXPIRING", "REVOKING", "REVOKED", "REVOKE_FAILED", "EXTERNAL"):
        setattr(credentials, name, getattr(RotatingSecretCredential, name))
    credentials.objects.create.side_effect = lambda **kwargs: slow.add(**kwargs)
    credentials.objects.select_for_update.return_value.select_related.return_value.get.side_effect = (
        lambda id: next(c for c in slow.credentials if c.id == id)
    )
    credentials.objects.filter = slow.credentials.filter
    models = {"RotatingSecret": secrets, "RotatingSecretCredential": credentials}

    monkeypatch.setattr(engine.apps, "get_model", lambda app, name: models[name])
    monkeypatch.setattr(engine, "transaction", MagicMock())
    monkeypatch.setattr(engine, "organisation_is_locked", lambda id: False)
    monkeypatch.setattr(engine, "environment_is_locked", lambda id: False)
    monkeypatch.setattr(engine, "get_provider", lambda id: slow.provider)
    monkeypatch.setattr(engine, "get_credentials", lambda id: {})
    monkeypatch.setattr(engine, "decrypt_credentials", lambda provider, credentials: {})
    monkeypatch.setattr(engine, "check_account", slow.check_account)
    monkeypatch.setattr(engine, "target_in_use", slow.target_in_use)
    monkeypatch.setattr(engine, "get_environment_keys", lambda id: ("public", "private"))
    monkeypatch.setattr(engine, "encrypt_values_for_env", lambda values, env: values)
    monkeypatch.setattr(engine, "decrypt_asymmetric", lambda value, *keys: value)
    slow.scheduler = MagicMock()
    monkeypatch.setattr(engine, "_scheduler", lambda: slow.scheduler)
    monkeypatch.setattr(
        engine, "_materialise_secret_rows", lambda rs, credential: slow.served.append(credential)
    )
    monkeypatch.setattr(
        engine, "record_event", lambda rs, event_type, **kwargs: slow.events.append(event_type)
    )
    return slow


def test_a_rotation_waits_for_the_provider_at_every_step(slow):
    old = slow.add("active")

    slow.rotate()
    new = slow.credentials[-1]
    assert (new.status, old.status, slow.served) == ("pending", "active", [])

    slow.rotate()
    assert (new.status, slow.provider.mint.call_count) == ("pending", 1)

    slow.settled = True
    slow.rotate()
    assert (new.status, old.status, slow.served) == ("active", "expiring", [new])

    slow.revoke(old)
    slow.revoke(old)
    assert (old.status, slow.provider.revoke.call_count) == ("revoking", 1)

    slow.settled = True
    slow.revoke(old)
    assert (old.status, slow.provider.revoke.call_count) == ("revoked", 1)

    assert slow.rs.health == RotatingSecret.HEALTHY
    assert slow.events == [
        "mint_attempted",
        "rotated",
        "revoke_attempted",
        "revoked",
    ]


def test_the_first_credential_is_served_while_it_is_applied(slow):
    engine.perform_initial_rotation(slow.rs, actor_kwargs={})

    (first,) = slow.credentials
    assert (first.status, slow.served) == ("pending", [first])

    slow.settled = True
    slow.rotate()
    assert (first.status, slow.served) == ("active", [first])


@pytest.fixture
def checked(slow):
    """Like AWS IAM, where a new key takes a few seconds to work."""
    slow.provider.applies_slowly = slow.provider.uses_live_values = False
    slow.wait = MagicMock()
    slow.provider.mint.side_effect = lambda *args, **kwargs: replace(
        slow._mint(), wait_until_usable=slow.wait
    )
    return slow


def test_a_scheduled_key_is_saved_before_it_works_and_served_on_the_next_run(checked):
    old = checked.add("active")

    checked.rotate()
    new = checked.credentials[-1]
    checked.wait.assert_not_called()
    assert (new.status, old.status, checked.served) == ("pending", "active", [])

    checked.rotate()
    assert (new.status, old.status, checked.served) == ("active", "expiring", [new])
    assert checked.provider.mint.call_count == 1


def test_rotate_now_makes_room_and_serves_a_key_that_works(checked):
    old, unserved = checked.add("active"), checked.add("pending")

    engine.manual_rotate(checked.rs)

    new = checked.credentials[-1]
    checked.wait.assert_called_once_with()
    assert (new.status, checked.served) == ("active", [new])
    assert (old.status, unserved.status) == ("revoked", "revoked")
    assert checked.events.index("revoked") < checked.events.index("mint_attempted")


def test_credentials_edited_to_another_account_stop_a_rotation_first(slow):
    slow.add("active")
    slow.check_account.side_effect = ProviderConfigError("other account")

    slow.rotate()

    slow.provider.mint.assert_not_called()
    assert (slow.rs.health, slow.rs.is_active) == (RotatingSecret.FAILED, False)


def test_a_revoke_keeps_a_credential_that_is_being_applied(slow):
    slow.add("active", encrypted_values={"password": "current"})
    slow.add("pending", encrypted_values={"password": "next"})
    old = slow.add("expiring", encrypted_values={"password": "old"})

    slow.revoke(old)

    live_values = slow.provider.revoke.call_args.kwargs["live_values"]
    assert {"password": "next"} in live_values
    assert {"password": "old"} not in live_values


def test_deletion_drops_every_credential_in_one_change(slow):
    active, expiring = slow.add("active"), slow.add("expiring")

    assert engine.run_teardown(**engine.teardown_args(slow.rs)) is None

    slow.provider.revoke.assert_called_once_with(
        {}, active.provider_credential_id, live_values=[]
    )
    assert (active.status, expiring.status) == ("revoked", "revoked")
    assert slow.events == ["revoked", "revoked"]


def test_deletion_leaves_a_user_that_another_rotating_secret_took_over(slow):
    credential = slow.add("active")
    slow.target_in_use.return_value = True

    engine.run_teardown(**engine.teardown_args(slow.rs))
    slow.rs.deleted_at = timezone.now()
    engine.revoke_credential(slow.add("expiring").id)

    slow.provider.revoke.assert_not_called()
    assert credential.status == "revoked"


def test_deletion_waits_for_an_earlier_change(slow):
    credential = slow.add("active")
    slow.provider.revoke.side_effect = ProviderTransientError("busy", user_message="busy")
    args = engine.teardown_args(slow.rs)
    last = len(engine.TEARDOWN_BACKOFF_SECONDS) + 1

    engine.teardown_rotating_secret(**args)
    retry = slow.scheduler.enqueue_at.call_args
    assert retry.args[1] == engine.teardown_rotating_secret
    assert retry.kwargs == {"attempt": 2, **args}
    assert credential.status == "active"

    engine.teardown_rotating_secret(attempt=last, **args)
    assert (credential.status, slow.events) == ("revoke_failed", ["revoke_failed"])


def test_rotate_now_waits_its_turn_then_drops_every_other_credential_at_once(slow):
    old = slow.add("active", encrypted_values={"password": "leaked"})
    slow.settled = False
    with pytest.raises(ProviderTransientError, match="still applying"):
        engine.manual_rotate(slow.rs)
    slow.provider.mint.assert_not_called()

    slow.settled = True
    engine.manual_rotate(slow.rs)

    new = slow.credentials[-1]
    assert slow.provider.mint.call_args.kwargs["live_values"] == []
    assert (new.status, old.status, slow.served) == ("active", "revoking", [new])

    slow.settled = True
    slow.revoke(old)
    assert old.status == "revoked"
    slow.provider.revoke.assert_not_called()


def test_rotate_now_waits_for_a_new_user_to_join_its_group(slow):
    slow.add("pending")
    slow.provider.finish_mint.return_value = False
    with pytest.raises(ProviderTransientError, match="still applying"):
        engine.manual_rotate(slow.rs)
    slow.provider.mint.assert_not_called()

    # Deleted by hand meanwhile: rotating makes it again.
    slow.provider.finish_mint.side_effect = ProviderNotFound("gone")
    engine.manual_rotate(slow.rs)
    slow.provider.mint.assert_called_once()


def test_rotate_now_finishes_a_user_it_had_to_make_again(slow):
    old = slow.add("active")
    slow.provider.mint.side_effect = lambda *args, **kwargs: replace(slow._mint(), finished=False)

    engine.manual_rotate(slow.rs)
    new = slow.credentials[-1]
    assert (new.status, old.status, slow.served) == ("pending", "revoking", [new])

    slow.settled = True
    slow.rotate()
    slow.provider.finish_mint.assert_called_once()
    slow.provider.mint.assert_called_once()
    assert (new.status, slow.served) == ("active", [new])


def test_deleting_the_service_credentials_stops_a_rotation_that_is_being_applied(slow):
    slow.add("pending")
    slow.rs.authentication_id = None

    slow.rotate()

    assert (slow.rs.health, slow.rs.is_active) == (RotatingSecret.FAILED, False)
    assert "Service credentials are missing" in slow.rs.last_failure_reason


def test_a_change_that_never_ends_is_reported(slow):
    slow.add("active")
    slow.add("pending", created_at=timezone.now() - timedelta(hours=1))
    slow.settled = False

    slow.rotate()

    assert slow.rs.health == RotatingSecret.DEGRADED
    assert "health_degraded" in slow.events


def test_a_rotation_waits_for_the_slot_it_frees(slow):
    slow.add("active")
    expiring = slow.add("expiring", created_at=timezone.now() - timedelta(days=1))

    slow.rotate()
    assert expiring.status == "revoking"
    slow.provider.mint.assert_not_called()

    slow.settled = True
    slow.rotate()
    assert expiring.status == "revoked"
    slow.provider.mint.assert_called_once()


@pytest.mark.parametrize("run", ["rotate", "revoke"])
def test_a_killed_run_leaves_one_to_pick_it_up(slow, run):
    old = slow.add("active" if run == "rotate" else "expiring")
    left = {}

    def mid_run(*args, **kwargs):
        # All that would be left if the process died here.
        left["booked"] = slow.scheduler.enqueue_at.call_args
        left["cancelled"] = slow.scheduler.cancel.called
        raise ProviderTransientError("busy")

    slow.provider.mint.side_effect = slow.provider.revoke.side_effect = mid_run
    if run == "rotate":
        slow.rotate()
        expected = ((engine.perform_rotation, "rs-1"), {"if_killed": True})
    else:
        slow.revoke(old)
        expected = ((engine.revoke_credential, old.id), {})

    assert (left["booked"].args[1:], left["booked"].kwargs) == expected
    assert not left["cancelled"]
    assert slow.scheduler.cancel.called


def test_editing_the_interval_does_not_hold_back_a_new_credential(slow):
    slow.add("active")
    slow.add("pending")

    engine._schedule_next_rotation(slow.rs)

    next_check = slow.scheduler.enqueue_at.call_args.args[0]
    assert next_check <= timezone.now() + engine.SETTLE_POLL


def test_picking_up_a_killed_run_does_nothing_once_another_finished_it(slow):
    slow.add("active")
    slow.rs.next_rotation_at = timezone.now() + timedelta(days=30)

    engine.perform_rotation("rs-1", if_killed=True)

    slow.provider.mint.assert_not_called()


@pytest.mark.parametrize("status", ["active", "pending", "external"])
def test_a_credential_that_was_not_retired_does_not_expire(slow, status):
    # The run that retired it was killed after it booked this, and rolled back.
    credential = slow.add(status)

    slow.revoke(credential)

    slow.provider.revoke.assert_not_called()
    assert credential.status == status
