"""Bills seat changes once the count has settled, not as each one is made.

A seat added and removed again within the hour is never billed, and a burst of
changes is billed as one.
"""

import time
from datetime import timedelta

import django_rq
from django.conf import settings
from django.core.cache import cache
from django.db import transaction

from api.models import Organisation
from ee.billing.stripe import update_stripe_subscription_seats

SEAT_SYNC_DELAY = timedelta(hours=1)
# Seats that keep changing are still billed this often.
SEAT_SYNC_MAX_WAIT = timedelta(hours=6)

_CACHE_TTL = 24 * 60 * 60


def _first_change_key(organisation_id):
    return f"ee.billing.seats.first_change:{organisation_id}"


def _last_change_key(organisation_id):
    return f"ee.billing.seats.last_change:{organisation_id}"


def schedule_seat_sync(organisation):
    """Call after a change to the organisation's members, service accounts or
    Agents. Safe inside a transaction, and never fails the change itself."""
    if settings.APP_HOST != "cloud":
        return
    organisation_id = organisation.id
    transaction.on_commit(lambda: _enqueue_seat_sync(organisation_id), robust=True)


def _enqueue_seat_sync(organisation_id):
    changed_at = time.time()
    cache.add(_first_change_key(organisation_id), changed_at, timeout=_CACHE_TTL)
    cache.set(_last_change_key(organisation_id), changed_at, timeout=_CACHE_TTL)
    # One job per change, not one shared id: a job rescheduled while it runs
    # would inherit the expiry of the run that is ending, and be lost.
    django_rq.get_scheduler("scheduled-jobs").enqueue_in(
        SEAT_SYNC_DELAY,
        sync_seats,
        organisation_id,
        changed_at,
        queue_name="default",
    )


def sync_seats(organisation_id, changed_at):
    """Bill the organisation for the seats it has now, unless a later change
    is still settling: that change has its own job."""
    last_change = cache.get(_last_change_key(organisation_id), changed_at)
    first_change = cache.get(_first_change_key(organisation_id), changed_at)
    waited = time.time() - first_change
    if last_change > changed_at and waited < SEAT_SYNC_MAX_WAIT.total_seconds():
        return
    cache.delete(_first_change_key(organisation_id))

    # Pending deletion: not billed. Restoring the organisation syncs its seats.
    organisation = Organisation.objects.filter(
        id=organisation_id, deleted_at=None
    ).first()
    if organisation is None or not organisation.stripe_subscription_id:
        return
    update_stripe_subscription_seats(organisation)
