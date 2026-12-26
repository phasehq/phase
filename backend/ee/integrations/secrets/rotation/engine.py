"""Provider-agnostic rotation engine."""

from __future__ import annotations

import logging
from contextlib import contextmanager, suppress
from datetime import timedelta
from typing import Optional

import django_rq
from django.apps import apps
from django.db import transaction
from django.utils import timezone
from django_rq import job
from api.utils.crypto import decrypt_asymmetric, encrypt_asymmetric
from api.utils.organisation_deletion import organisation_is_locked
from api.utils.resource_deletion import environment_is_locked
from api.utils.secrets import get_environment_keys
from api.utils.syncing.auth import decrypt_credentials, get_credentials

from ee.integrations.secrets.providers.exceptions import (
    ProviderConfigError,
    ProviderError,
    ProviderNotFound,
    ProviderTransientError,
)
from ee.integrations.secrets.providers.sanitize import sanitize

from .providers import get_provider
from .utils import check_account, target_in_use, untracked_credentials

logger = logging.getLogger(__name__)

QUEUE_NAME = "scheduled-jobs"

MINT_BACKOFF_SECONDS = (60, 300, 1800, 7200)
REVOKE_BACKOFF_SECONDS = (60, 300, 1800, 7200, 21600, 43200, 86400)
MAX_CONSECUTIVE_TRANSIENT_FAILURES = 5
# How often to look whether a slow provider has applied a change, and when
# waiting for it becomes a problem to report.
SETTLE_POLL = timedelta(minutes=1)
SETTLE_LIMIT = timedelta(minutes=30)
# When a run that was killed is picked up again. Longer than a job can take.
IF_KILLED_DELAY = timedelta(minutes=5)


def record_event(
    rotating_secret,
    event_type,
    *,
    credential=None,
    organisation_member=None,
    service_account=None,
    ip_address=None,
    user_agent=None,
    metadata: Optional[dict] = None,
):
    RotatingSecretEvent = apps.get_model("api", "RotatingSecretEvent")
    try:
        RotatingSecretEvent.objects.create(
            rotating_secret=rotating_secret,
            credential=credential,
            event_type=event_type,
            organisation_member=organisation_member,
            service_account=service_account,
            ip_address=ip_address,
            user_agent=user_agent,
            metadata=sanitize(metadata or {}),
        )
    except Exception:
        logger.exception(
            "Failed to record rotation event",
            extra={
                "rotating_secret_id": rotating_secret.id,
                "event_type": event_type,
            },
        )


def _materialise_secret_rows(rotating_secret, credential) -> None:
    Secret = apps.get_model("api", "Secret")
    SecretEvent = apps.get_model("api", "SecretEvent")
    key_map = rotating_secret.key_map or []
    encrypted_values = credential.encrypted_values or {}
    for entry in key_map:
        if not isinstance(entry, dict):
            continue
        output_id = entry.get("id")
        encrypted_value = encrypted_values.get(output_id) if output_id else None
        if not output_id or encrypted_value is None:
            continue
        encrypted_key_name = entry.get("key_name") or entry.get("key") or ""
        key_digest = entry.get("key_digest") or entry.get("keyDigest") or ""
        secret, created = Secret.objects.get_or_create(
            rotating_secret=rotating_secret,
            rotating_output_id=output_id,
            defaults={
                "environment": rotating_secret.environment,
                "folder": rotating_secret.folder,
                "path": rotating_secret.path,
                "key": encrypted_key_name,
                "key_digest": key_digest,
                "value": encrypted_value,
                "comment": "",
                "type": "secret",
            },
        )
        if not created:
            # Only rotate the value — tags/comment/type are user-owned.
            new_version = secret.version + 1
            Secret.objects.filter(id=secret.id).update(
                value=encrypted_value,
                version=new_version,
            )
            secret.value = encrypted_value
            secret.version = new_version

        # No actor — engine-driven. Frontend renders these as "Phase".
        SecretEvent.objects.create(
            secret=secret,
            environment=secret.environment,
            folder=secret.folder,
            path=secret.path,
            key=secret.key,
            key_digest=secret.key_digest,
            value=secret.value,
            version=secret.version,
            comment=secret.comment,
            type=secret.type,
            event_type=SecretEvent.CREATE if created else SecretEvent.UPDATE,
        )


def encrypt_values_for_env(values: dict, environment) -> dict:
    env_pubkey, _ = get_environment_keys(environment.id)
    return {k: encrypt_asymmetric(str(v), env_pubkey) for k, v in values.items()}


def _live_values(rotating_secret, *, exclude_id=None) -> list[dict]:
    """Values of the credentials that must keep working, newest first."""
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    credentials = (
        rotating_secret.credentials.filter(
            status__in=[
                RotatingSecretCredential.PENDING,
                RotatingSecretCredential.ACTIVE,
                RotatingSecretCredential.EXPIRING,
            ]
        )
        .exclude(id=exclude_id)
        .order_by("-created_at")
    )
    env_pubkey, env_privkey = get_environment_keys(rotating_secret.environment_id)
    return [
        {
            key: decrypt_asymmetric(value, env_privkey, env_pubkey)
            for key, value in (credential.encrypted_values or {}).items()
        }
        for credential in credentials
    ]


def _live_kwargs(provider_cls, rotating_secret, *, exclude_id=None) -> dict:
    if not provider_cls.uses_live_values:
        return {}
    return {"live_values": _live_values(rotating_secret, exclude_id=exclude_id)}


@contextmanager
def _held(provider_cls, rotating_secret):
    """Holds the rotating secret while a revoke reads and replaces the live
    set, so it can't drop what a rotation is minting."""
    if not provider_cls.uses_live_values:
        yield
        return
    with transaction.atomic():
        apps.get_model("api", "RotatingSecret").objects.select_for_update().get(
            id=rotating_secret.id
        )
        yield


def _service_credentials(rotating_secret) -> dict:
    # ProviderCredentials FK is SET_NULL on delete — surface a typed error
    # so the failure path records the event and pauses the schedule.
    if not rotating_secret.authentication_id:
        raise ProviderConfigError(
            "Rotating secret has no root credentials",
            user_message=(
                "Service credentials are missing. Reattach a provider credential "
                "in the rotating-secret config and resume rotation."
            ),
        )
    return get_credentials(rotating_secret.authentication_id)


def _is_settled(rotating_secret) -> bool:
    provider_cls = get_provider(rotating_secret.provider)
    if not provider_cls.applies_slowly or not rotating_secret.authentication_id:
        return True
    return provider_cls.is_settled(
        get_credentials(rotating_secret.authentication_id), rotating_secret.config
    )


def _is_minting(rotating_secret) -> bool:
    """Whether the provider still has steps of the last mint to take."""
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    provider_cls = get_provider(rotating_secret.provider)
    if (
        not provider_cls.applies_slowly
        or not rotating_secret.credentials.filter(
            status=RotatingSecretCredential.PENDING
        ).exists()
    ):
        return False
    try:
        return not provider_cls.finish_mint(
            _service_credentials(rotating_secret), rotating_secret.config
        )
    except ProviderNotFound:
        # Someone deleted what it was minting on, so a new mint starts over.
        return False


def _wait_until_settled(rotating_secret) -> None:
    """Come back for a change the provider is still applying. Not a failure,
    unless it never ends."""
    RotatingSecret = apps.get_model("api", "RotatingSecret")
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    if (
        rotating_secret.health == RotatingSecret.HEALTHY
        and rotating_secret.credentials.filter(
            status=RotatingSecretCredential.PENDING,
            created_at__lt=timezone.now() - SETTLE_LIMIT,
        ).exists()
    ):
        name = get_provider(rotating_secret.provider).name
        _set_health(
            rotating_secret,
            RotatingSecret.DEGRADED,
            reason=f"{name} is taking unusually long to apply the new credential.",
        )
    _schedule_next_rotation(rotating_secret, delay=SETTLE_POLL, trigger_syncs=False)


def _set_health(rotating_secret, status, *, reason: str = ""):
    RotatingSecret = apps.get_model("api", "RotatingSecret")
    prior = rotating_secret.health
    rotating_secret.health = status
    if status == RotatingSecret.HEALTHY:
        rotating_secret.consecutive_failure_count = 0
        rotating_secret.last_failure_at = None
        rotating_secret.last_failure_reason = ""
    else:
        rotating_secret.last_failure_at = timezone.now()
        rotating_secret.last_failure_reason = reason[:1024]
    rotating_secret.save(
        update_fields=[
            "health",
            "consecutive_failure_count",
            "last_failure_at",
            "last_failure_reason",
            "updated_at",
        ]
    )

    if prior == status:
        return
    if status == RotatingSecret.DEGRADED:
        record_event(
            rotating_secret,
            "health_degraded",
            metadata={"reason": reason},
        )
        _notify_health_transition(rotating_secret)
    elif status == RotatingSecret.FAILED:
        record_event(
            rotating_secret,
            "health_failed",
            metadata={"reason": reason},
        )
        _notify_health_transition(rotating_secret)
    elif status == RotatingSecret.HEALTHY and prior != RotatingSecret.HEALTHY:
        record_event(rotating_secret, "health_recovered")


def _notify_health_transition(rotating_secret) -> None:
    # Best-effort enqueue — never let a Redis blip in the email queue knock
    # over the rotation worker. The audit event is already recorded above.
    try:
        from api.tasks.emails import send_rotation_unhealthy_email_job

        send_rotation_unhealthy_email_job(rotating_secret.id)
    except Exception:
        logger.exception(
            "Failed to enqueue rotation-unhealthy email",
            extra={"rotating_secret_id": rotating_secret.id},
        )


def _scheduler():
    return django_rq.get_scheduler(QUEUE_NAME)


def _cancel_job(job_id: Optional[str]) -> None:
    # scheduler.cancel() removes the entry from rq-scheduler's sorted set
    # (ZREM). Job.cancel() alone only marks the job state and leaves the
    # scheduler-side entry, so the job still fires at its scheduled time.
    if not job_id:
        return
    scheduler = _scheduler()
    try:
        scheduler.cancel(job_id)
    except Exception:
        logger.debug("Could not cancel scheduled job %s", job_id, exc_info=True)


@contextmanager
def _picked_up_if_killed(job_function, *args, **kwargs):
    """Books another run, for when a deploy or a crash kills this one before
    it can schedule what comes next."""
    booked = _scheduler().enqueue_at(
        timezone.now() + IF_KILLED_DELAY, job_function, *args, **kwargs
    )
    try:
        yield
    finally:
        _cancel_job(booked.id)
        # Cancelling leaves the job's data in Redis for good.
        with suppress(Exception):
            booked.delete()


def _schedule_next_rotation(
    rotating_secret, *, delay: Optional[timedelta] = None, trigger_syncs: bool = True
):
    _cancel_job(rotating_secret.rotation_job_id)
    # bool(timedelta(0)) is False — explicit None check so a zero-remaining
    # resume fires immediately instead of waiting a full interval.
    if delay is None:
        RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
        # A credential the provider is applying is served as soon as it works.
        applying = rotating_secret.credentials.filter(
            status=RotatingSecretCredential.PENDING
        ).exists()
        delay = SETTLE_POLL if applying else rotating_secret.rotation_interval
    when = timezone.now() + delay
    new_job = _scheduler().enqueue_at(when, perform_rotation, rotating_secret.id)
    rotating_secret.rotation_job_id = new_job.id
    rotating_secret.next_rotation_at = when
    if trigger_syncs:
        rotating_secret.save(
            update_fields=["rotation_job_id", "next_rotation_at", "updated_at"]
        )
    else:
        # update(), not save(): RotatingSecret.save() saves the environment,
        # which re-runs its syncs and queues a scan of the organisation's
        # references.
        RotatingSecret = apps.get_model("api", "RotatingSecret")
        rotating_secret.updated_at = timezone.now()
        RotatingSecret.objects.filter(pk=rotating_secret.pk).update(
            rotation_job_id=rotating_secret.rotation_job_id,
            next_rotation_at=rotating_secret.next_rotation_at,
            updated_at=rotating_secret.updated_at,
        )


def cancel_rotation_jobs(rotating_secret) -> None:
    _cancel_job(rotating_secret.rotation_job_id)
    for cred in rotating_secret.credentials.all():
        _cancel_job(cred.revoke_job_id)


def _mint_once(rotating_secret, *, actor_kwargs: dict, manual: bool):
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")

    provider_cls = get_provider(rotating_secret.provider)
    root_creds = _service_credentials(rotating_secret)

    attempt_number = rotating_secret.consecutive_failure_count + 1
    record_event(
        rotating_secret,
        "mint_attempted",
        metadata={
            "attempt_number": attempt_number,
            "manual": manual,
            "provider": rotating_secret.provider,
        },
        **actor_kwargs,
    )

    # Break-glass: replacing the whole set drops the others right away.
    live_kwargs = (
        {"live_values": []}
        if manual and provider_cls.uses_live_values
        else _live_kwargs(provider_cls, rotating_secret)
    )
    try:
        check_account(rotating_secret, root_creds)
        result = provider_cls.mint(
            root_creds,
            rotating_secret.config,
            caller_id=str(rotating_secret.id),
            **live_kwargs,
        )
    except ProviderError as e:
        record_event(
            rotating_secret,
            "mint_failed",
            metadata={
                "attempt_number": attempt_number,
                "error_class": e.__class__.__name__,
                "user_message": e.user_message,
                "raw": e.raw,
                "is_terminal": not e.retryable,
                "manual": manual,
                "provider": rotating_secret.provider,
            },
            **actor_kwargs,
        )
        raise

    try:
        encrypted = encrypt_values_for_env(result.values, rotating_secret.environment)
    except Exception as e:
        logger.exception(
            "Encryption failed after mint; attempting compensating revoke",
            extra={"rotating_secret_id": rotating_secret.id},
        )
        try:
            provider_cls.revoke(
                root_creds,
                result.provider_credential_id,
                **_live_kwargs(provider_cls, rotating_secret),
            )
        except Exception:
            record_event(
                rotating_secret,
                "orphaned_credential",
                metadata={
                    "provider_credential_id": result.provider_credential_id,
                    "reason": "encryption_failed",
                },
            )
        raise ProviderConfigError(
            f"Encryption failed after mint: {e}",
            user_message="Internal error encrypting the new credential.",
        ) from e

    # Saved before it's known to work, as a killed run would lose it.
    pending = not result.finished or (
        not manual
        and (
            provider_cls.applies_slowly
            or (result.wait_until_usable is not None and _has_active(rotating_secret))
        )
    )
    if result.wait_until_usable and not pending:
        result.wait_until_usable()
    # Savepoint: outer perform_rotation catches ProviderError + returns,
    # which would commit a phantom ACTIVE cred whose key we've revoked.
    try:
        with transaction.atomic():
            cred = RotatingSecretCredential.objects.create(
                rotating_secret=rotating_secret,
                status=(
                    RotatingSecretCredential.PENDING
                    if pending
                    else RotatingSecretCredential.ACTIVE
                ),
                provider_credential_id=result.provider_credential_id,
                encrypted_values=encrypted,
                metadata=sanitize(result.metadata),
            )
            if manual or not pending or not _has_active(rotating_secret):
                _materialise_secret_rows(rotating_secret, cred)
    except Exception as e:
        logger.exception(
            "DB write failed after mint; attempting compensating revoke",
            extra={"rotating_secret_id": rotating_secret.id},
        )
        try:
            provider_cls.revoke(
                root_creds,
                result.provider_credential_id,
                **_live_kwargs(provider_cls, rotating_secret),
            )
        except Exception:
            record_event(
                rotating_secret,
                "orphaned_credential",
                metadata={
                    "provider_credential_id": result.provider_credential_id,
                    "reason": "db_write_failed",
                },
            )
        raise ProviderConfigError(
            f"DB write failed after mint: {e}",
            user_message="Internal error persisting the new credential.",
        ) from e

    return cred


def _has_active(rotating_secret) -> bool:
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    return rotating_secret.credentials.filter(status=RotatingSecretCredential.ACTIVE).exists()


def _activate(rotating_secret, pending) -> None:
    """Serve a credential the provider has applied. A first one already is."""
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    if _has_active(rotating_secret):
        _materialise_secret_rows(rotating_secret, pending)
    pending.status = RotatingSecretCredential.ACTIVE
    pending.save(update_fields=["status"])


def _retire_prior_credential(rotating_secret, new_credential, *, actor_kwargs: dict):
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    prior = (
        rotating_secret.credentials.filter(status=RotatingSecretCredential.ACTIVE)
        .exclude(id=new_credential.id)
        .order_by("-created_at")
        .first()
    )
    if prior is None:
        return

    delay = rotating_secret.revocation_delay or timedelta(0)
    if delay.total_seconds() <= 0:
        revoke_credential(prior.id, immediate=True, actor_kwargs=actor_kwargs)
        return

    prior.status = RotatingSecretCredential.EXPIRING
    prior.expire_at = timezone.now() + delay
    prior.save(update_fields=["status", "expire_at"])

    _cancel_job(prior.revoke_job_id)
    new_job = _scheduler().enqueue_at(prior.expire_at, revoke_credential, prior.id)
    prior.revoke_job_id = new_job.id
    prior.save(update_fields=["revoke_job_id"])


def _free_credential_slot(rotating_secret, *, actor_kwargs: dict) -> Optional[ProviderError]:
    """Revoke retired credentials early, oldest first, when the provider
    can't hold another live one. Returns why it couldn't."""
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    limit = get_provider(rotating_secret.provider).max_live_credentials
    if not limit:
        return None
    live = list(
        rotating_secret.credentials.filter(
            status__in=[
                RotatingSecretCredential.PENDING,
                RotatingSecretCredential.ACTIVE,
                RotatingSecretCredential.EXPIRING,
                RotatingSecretCredential.REVOKING,
                RotatingSecretCredential.REVOKE_FAILED,
                RotatingSecretCredential.EXTERNAL,
            ]
        ).order_by("created_at")
    )
    retired = [c for c in live if c.status != RotatingSecretCredential.ACTIVE]
    while len(live) >= limit and retired:
        oldest = retired.pop(0)
        _cancel_job(oldest.revoke_job_id)
        revoke_credential(
            oldest.id, immediate=True, actor_kwargs=actor_kwargs, reason="credential_limit"
        )
        oldest.refresh_from_db()
        if oldest.status != RotatingSecretCredential.REVOKED and not oldest.revoked_at:
            message = (
                f"The provider allows {limit} credentials at once, and Phase couldn't "
                f"revoke an old one to make room: {oldest.last_failure_reason}"
            )
            if oldest.status == RotatingSecretCredential.REVOKE_FAILED:
                return ProviderConfigError(message, user_message=message)
            return ProviderTransientError(message, user_message=message)
        live.remove(oldest)
    return None


def take_over(rotating_secret, revoke_now: dict[str, bool], *, actor_kwargs: dict) -> None:
    """Track credentials Phase didn't make, by provider ID, as the caller
    agreed: a rotation that needs their room revokes them. Those mapped to
    True are revoked now. IDs that aren't live on the user are ignored."""
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    for existing in untracked_credentials(
        rotating_secret.environment.app.organisation,
        rotating_secret.authentication_id,
        rotating_secret.provider,
        rotating_secret.config,
        caller_id=str(rotating_secret.id),
    ):
        if existing.id not in revoke_now:
            continue
        cred = RotatingSecretCredential.objects.create(
            rotating_secret=rotating_secret,
            status=RotatingSecretCredential.EXTERNAL,
            provider_credential_id=existing.id,
            metadata={
                **existing.metadata,
                "create_date": existing.created_at and existing.created_at.isoformat(),
            },
        )
        if not revoke_now[existing.id]:
            continue
        revoke_credential(
            cred.id, immediate=True, actor_kwargs=actor_kwargs, reason="chosen_by_user"
        )
        cred.refresh_from_db()
        if cred.status != RotatingSecretCredential.REVOKED:
            raise ProviderConfigError(
                f"Couldn't revoke {existing.id}",
                user_message=(
                    f"Phase couldn't delete {existing.name}: {cred.last_failure_reason}"
                ),
            )


def perform_initial_rotation(rotating_secret, *, actor_kwargs: dict):
    RotatingSecret = apps.get_model("api", "RotatingSecret")
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")

    with transaction.atomic():
        rotating_secret = (
            RotatingSecret.objects.select_for_update().get(id=rotating_secret.id)
        )
        try:
            cred = _mint_once(rotating_secret, actor_kwargs=actor_kwargs, manual=False)
        except Exception:
            # The rotating secret is rolled back, so nothing else would remove
            # a user this attempt created.
            args = teardown_args(rotating_secret)
            if run_teardown(**args):
                teardown_rotating_secret.delay(**args)
            raise
        if cred.status == RotatingSecretCredential.PENDING:
            _schedule_next_rotation(rotating_secret, delay=SETTLE_POLL)
            return cred
        record_event(
            rotating_secret,
            "rotated",
            credential=cred,
            metadata={
                "initial": True,
                "provider": rotating_secret.provider,
                "provider_credential_id": cred.provider_credential_id,
                "mint_response": cred.metadata,
            },
            **actor_kwargs,
        )
        _set_health(rotating_secret, RotatingSecret.HEALTHY)
        _schedule_next_rotation(rotating_secret)
    return cred


@job(QUEUE_NAME, timeout=120)
def perform_rotation(
    rotating_secret_id,
    *,
    manual: bool = False,
    actor_kwargs: Optional[dict] = None,
    if_killed: bool = False,
):
    RotatingSecret = apps.get_model("api", "RotatingSecret")
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    actor_kwargs = actor_kwargs or {}

    try:
        with _picked_up_if_killed(
            perform_rotation, rotating_secret_id, if_killed=True
        ), transaction.atomic():
            rs = RotatingSecret.objects.select_for_update().get(
                id=rotating_secret_id, deleted_at__isnull=True
            )
            if not rs.is_active:
                logger.info(
                    "Skipping rotation for paused secret %s", rotating_secret_id
                )
                return
            # Rotations pause while the org is pending deletion; restoring
            # the org re-arms the timer (see reschedule).
            if organisation_is_locked(rs.environment.app.organisation_id):
                logger.info(
                    "Skipping rotation for %s: organisation is pending deletion",
                    rs.id,
                )
                return
            # Likewise for the environment and its app.
            if environment_is_locked(rs.environment_id):
                logger.info(
                    "Skipping rotation for %s: environment is pending deletion",
                    rs.id,
                )
                return
            # Another run finished the work of the one that was killed.
            if if_killed and rs.next_rotation_at and rs.next_rotation_at > timezone.now():
                return

            try:
                if not _is_settled(rs):
                    _wait_until_settled(rs)
                    return
                cred = (
                    rs.credentials.filter(status=RotatingSecretCredential.PENDING)
                    .order_by("-created_at")
                    .first()
                )
                provider_cls = get_provider(rs.provider)
                if cred:
                    if provider_cls.applies_slowly and not provider_cls.finish_mint(
                        _service_credentials(rs), rs.config
                    ):
                        _wait_until_settled(rs)
                        return
                    _activate(rs, cred)
                else:
                    slot_error = _free_credential_slot(rs, actor_kwargs=actor_kwargs)
                    if slot_error:
                        raise slot_error
                    # Freeing a slot is a change to wait for too.
                    freeing = (
                        provider_cls.applies_slowly
                        and rs.credentials.filter(
                            status=RotatingSecretCredential.REVOKING
                        ).exists()
                    )
                    if not freeing:
                        cred = _mint_once(rs, actor_kwargs=actor_kwargs, manual=manual)
                    if freeing or cred.status == RotatingSecretCredential.PENDING:
                        _wait_until_settled(rs)
                        return
            except ProviderError as e:
                _handle_mint_failure(rs, e)
                return

            _retire_prior_credential(rs, cred, actor_kwargs=actor_kwargs)
            record_event(
                rs,
                "manual_rotate" if manual else "rotated",
                credential=cred,
                metadata={
                    "provider": rs.provider,
                    "provider_credential_id": cred.provider_credential_id,
                    "mint_response": cred.metadata,
                },
                **actor_kwargs,
            )
            rs.consecutive_failure_count = 0
            rs.save(update_fields=["consecutive_failure_count", "updated_at"])
            _set_health(rs, RotatingSecret.HEALTHY)
            _schedule_next_rotation(rs)

            try:
                env = rs.environment
                env.updated_at = timezone.now()
                env.save(update_fields=["updated_at"])
            except Exception:
                logger.debug("Failed to bump env updated_at after rotation", exc_info=True)
    except RotatingSecret.DoesNotExist:
        logger.info(
            "Rotation skipped: RotatingSecret %s not found / deleted",
            rotating_secret_id,
        )
    except Exception as e:
        # Unknown failure (e.g. Redis ConnectionError post-mint, DB integrity
        # error). Atomic has rolled back; surface as DEGRADED + retry rather
        # than letting the rotation chain silently break.
        logger.exception(
            "Unexpected error during rotation",
            extra={"rotating_secret_id": rotating_secret_id},
        )
        _record_unknown_failure(rotating_secret_id, e, actor_kwargs=actor_kwargs, manual=manual)
        raise


def _record_unknown_failure(rotating_secret_id, error, *, actor_kwargs, manual):
    RotatingSecret = apps.get_model("api", "RotatingSecret")
    try:
        rs = RotatingSecret.objects.get(id=rotating_secret_id, deleted_at__isnull=True)
    except RotatingSecret.DoesNotExist:
        return
    record_event(
        rs,
        "mint_failed",
        metadata={
            "error_class": error.__class__.__name__,
            "user_message": "Internal error during rotation",
            "raw": {"message": str(error)[:512]},
            "is_terminal": False,
            "manual": manual,
            "provider": rs.provider,
        },
        **(actor_kwargs or {}),
    )
    rs.consecutive_failure_count = rs.consecutive_failure_count + 1
    rs.save(update_fields=["consecutive_failure_count", "updated_at"])
    _set_health(rs, RotatingSecret.DEGRADED, reason=str(error)[:256])
    try:
        _schedule_next_rotation(rs, delay=timedelta(seconds=MINT_BACKOFF_SECONDS[0]))
    except Exception:
        logger.exception(
            "Failed to reschedule after unknown rotation error",
            extra={"rotating_secret_id": rotating_secret_id},
        )


def _handle_mint_failure(rotating_secret, error: ProviderError):
    RotatingSecret = apps.get_model("api", "RotatingSecret")
    rotating_secret.consecutive_failure_count = (
        rotating_secret.consecutive_failure_count + 1
    )

    if isinstance(error, ProviderTransientError):
        if rotating_secret.consecutive_failure_count >= MAX_CONSECUTIVE_TRANSIENT_FAILURES:
            rotating_secret.is_active = False
            rotating_secret.save(update_fields=["consecutive_failure_count", "is_active", "updated_at"])
            _set_health(rotating_secret, RotatingSecret.FAILED, reason=error.user_message)
            return
        attempt = min(
            rotating_secret.consecutive_failure_count - 1,
            len(MINT_BACKOFF_SECONDS) - 1,
        )
        delay = timedelta(seconds=MINT_BACKOFF_SECONDS[attempt])
        if delay > rotating_secret.rotation_interval:
            delay = rotating_secret.rotation_interval
        rotating_secret.save(update_fields=["consecutive_failure_count", "updated_at"])
        _set_health(rotating_secret, RotatingSecret.DEGRADED, reason=error.user_message)
        _schedule_next_rotation(rotating_secret, delay=delay)
        return

    rotating_secret.is_active = False
    rotating_secret.save(update_fields=["consecutive_failure_count", "is_active", "updated_at"])
    _set_health(rotating_secret, RotatingSecret.FAILED, reason=error.user_message)


def _check_revoke_later(cred) -> None:
    _cancel_job(cred.revoke_job_id)
    new_job = _scheduler().enqueue_at(timezone.now() + SETTLE_POLL, revoke_credential, cred.id)
    cred.revoke_job_id = new_job.id
    cred.save(update_fields=["revoke_job_id"])


@job(QUEUE_NAME, timeout=120)
def revoke_credential(credential_id, **kwargs):
    with _picked_up_if_killed(revoke_credential, credential_id):
        _revoke_credential(credential_id, **kwargs)


def _revoke_credential(
    credential_id,
    *,
    immediate: bool = False,
    actor_kwargs: Optional[dict] = None,
    reason: Optional[str] = None,
):
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    actor_kwargs = actor_kwargs or {}

    # Row lock serialises a manual immediate revoke racing with the scheduled revoke job.
    with transaction.atomic():
        try:
            cred = (
                RotatingSecretCredential.objects.select_for_update()
                .select_related("rotating_secret")
                .get(id=credential_id)
            )
        except RotatingSecretCredential.DoesNotExist:
            logger.info("Revoke skipped: credential %s not found", credential_id)
            return

        if cred.status == RotatingSecretCredential.REVOKED and cred.revoked_at is not None:
            return
        # Not retired after all: the run that booked this was killed and
        # rolled back.
        if not immediate and cred.status in (
            RotatingSecretCredential.ACTIVE,
            RotatingSecretCredential.PENDING,
            RotatingSecretCredential.EXTERNAL,
        ):
            return

        cred.status = RotatingSecretCredential.REVOKING
        cred.save(update_fields=["status"])

    rs = cred.rotating_secret

    try:
        provider_cls = get_provider(rs.provider)
        root_creds = (
            get_credentials(rs.authentication_id) if rs.authentication_id else {}
        )
    except Exception as e:
        logger.exception(
            "Failed to load provider/root creds for revoke",
            extra={"credential_id": credential_id},
        )
        _mark_revoke_unknown_failure(cred, e, actor_kwargs=actor_kwargs)
        raise

    # The teardown drops them. By now the user may be another one's to rotate.
    if rs.deleted_at and provider_cls.uses_live_values:
        return

    try:
        if not _is_settled(rs):
            _check_revoke_later(cred)
            return
    except ProviderError as e:
        _handle_revoke_failure(
            cred, e, transient=isinstance(e, ProviderTransientError), actor_kwargs=actor_kwargs
        )
        return
    if cred.revoked_at:
        # The provider took this revoke earlier, and has now applied it.
        cred.status = RotatingSecretCredential.REVOKED
        cred.save(update_fields=["status"])
        record_event(
            rs,
            "revoked",
            credential=cred,
            metadata={
                "provider": rs.provider,
                "provider_credential_id": cred.provider_credential_id,
            },
            **actor_kwargs,
        )
        return

    record_event(
        rs,
        "revoke_attempted",
        credential=cred,
        metadata={
            "immediate": immediate,
            "failure_count": cred.failure_count,
            "provider": rs.provider,
            "provider_credential_id": cred.provider_credential_id,
            **({"reason": reason} if reason else {}),
        },
        **actor_kwargs,
    )

    try:
        with _held(provider_cls, rs):
            provider_summary = provider_cls.revoke(
                root_creds,
                cred.provider_credential_id,
                **_live_kwargs(provider_cls, rs, exclude_id=cred.id),
            )
    except ProviderNotFound as e:
        cred.status = RotatingSecretCredential.REVOKED
        cred.revoked_at = timezone.now()
        cred.failure_count = 0
        cred.last_failure_reason = ""
        cred.save(
            update_fields=["status", "revoked_at", "failure_count", "last_failure_reason"]
        )
        record_event(
            rs,
            "revoked",
            credential=cred,
            metadata={
                "reason": "not_found_at_provider",
                "user_message": e.user_message,
                "provider": rs.provider,
                "provider_credential_id": cred.provider_credential_id,
                "raw": e.raw,
            },
            **actor_kwargs,
        )
        return
    except ProviderTransientError as e:
        _handle_revoke_failure(cred, e, transient=True, actor_kwargs=actor_kwargs)
        return
    except ProviderError as e:
        _handle_revoke_failure(cred, e, transient=False, actor_kwargs=actor_kwargs)
        return
    except Exception as e:
        # Unknown failure after we've already set REVOKING — without this,
        # the credential stays REVOKING forever.
        logger.exception(
            "Unknown error during revoke",
            extra={"credential_id": credential_id},
        )
        _mark_revoke_unknown_failure(cred, e, actor_kwargs=actor_kwargs)
        raise

    try:
        # Still REVOKING, with revoked_at set, until a slow provider applies it.
        if not provider_cls.applies_slowly:
            cred.status = RotatingSecretCredential.REVOKED
        cred.revoked_at = timezone.now()
        cred.failure_count = 0
        cred.last_failure_reason = ""
        cred.save(
            update_fields=["status", "revoked_at", "failure_count", "last_failure_reason"]
        )
        if provider_cls.applies_slowly:
            _check_revoke_later(cred)
            return
        record_event(
            rs,
            "revoked",
            credential=cred,
            metadata={
                "provider": rs.provider,
                "provider_credential_id": cred.provider_credential_id,
                "revoke_response": provider_summary,
            },
            **actor_kwargs,
        )
    except Exception as e:
        logger.exception(
            "Failed to persist revoked state after successful provider revoke",
            extra={"credential_id": credential_id},
        )
        _mark_revoke_unknown_failure(cred, e, actor_kwargs=actor_kwargs)
        raise


def _mark_revoke_unknown_failure(cred, error, *, actor_kwargs):
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    try:
        cred.failure_count = cred.failure_count + 1
        cred.last_failure_reason = str(error)[:1024]
        cred.status = RotatingSecretCredential.REVOKE_FAILED
        cred.save(update_fields=["status", "failure_count", "last_failure_reason"])
        record_event(
            cred.rotating_secret,
            "revoke_failed",
            credential=cred,
            metadata={
                "error_class": error.__class__.__name__,
                "user_message": "Internal error during revoke",
                "raw": {"message": str(error)[:512]},
                "is_terminal": True,
                "provider": cred.rotating_secret.provider,
                "provider_credential_id": cred.provider_credential_id,
            },
            **(actor_kwargs or {}),
        )
    except Exception:
        logger.exception("Failed to mark credential as REVOKE_FAILED")


def _handle_revoke_failure(cred, error: ProviderError, *, transient: bool, actor_kwargs: dict):
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    cred.failure_count = cred.failure_count + 1
    cred.last_failure_reason = error.user_message[:1024]

    if transient and cred.failure_count <= len(REVOKE_BACKOFF_SECONDS):
        delay = timedelta(seconds=REVOKE_BACKOFF_SECONDS[cred.failure_count - 1])
        cred.save(update_fields=["failure_count", "last_failure_reason"])
        _cancel_job(cred.revoke_job_id)
        new_job = _scheduler().enqueue_at(
            timezone.now() + delay, revoke_credential, cred.id
        )
        cred.revoke_job_id = new_job.id
        cred.save(update_fields=["revoke_job_id"])
        record_event(
            cred.rotating_secret,
            "revoke_failed",
            credential=cred,
            metadata={
                "attempt_number": cred.failure_count,
                "error_class": error.__class__.__name__,
                "user_message": error.user_message,
                "raw": error.raw,
                "is_terminal": False,
                "next_retry_at": (timezone.now() + delay).isoformat(),
                "provider": cred.rotating_secret.provider,
                "provider_credential_id": cred.provider_credential_id,
            },
            **actor_kwargs,
        )
        return

    cred.status = RotatingSecretCredential.REVOKE_FAILED
    cred.save(update_fields=["status", "failure_count", "last_failure_reason"])
    record_event(
        cred.rotating_secret,
        "revoke_failed",
        credential=cred,
        metadata={
            "attempt_number": cred.failure_count,
            "error_class": error.__class__.__name__,
            "user_message": error.user_message,
            "raw": error.raw,
            "is_terminal": True,
            "provider": cred.rotating_secret.provider,
            "provider_credential_id": cred.provider_credential_id,
        },
        **actor_kwargs,
    )


def manual_rotate(rotating_secret, *, actor_kwargs: Optional[dict] = None):
    """Break-glass rotation: mint a fresh credential and immediately revoke every
    other live credential (ACTIVE / EXPIRING / REVOKING / PENDING), bypassing
    the configured revocation_delay overlap window.
    """
    RotatingSecret = apps.get_model("api", "RotatingSecret")
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    actor_kwargs = actor_kwargs or {}

    live_statuses = [
        RotatingSecretCredential.PENDING,
        RotatingSecretCredential.ACTIVE,
        RotatingSecretCredential.EXPIRING,
        RotatingSecretCredential.REVOKING,
    ]

    provider_cls = get_provider(rotating_secret.provider)
    if not _is_settled(rotating_secret) or _is_minting(rotating_secret):
        message = f"{provider_cls.name} is still applying the last change. Try again in a few minutes."
        raise ProviderTransientError(message, user_message=message)

    others: list = []
    try:
        # Committed on its own: the revoke happened at the provider even if
        # the mint then fails.
        with transaction.atomic():
            rs = RotatingSecret.objects.select_for_update().get(
                id=rotating_secret.id, deleted_at__isnull=True
            )
            # With uses_live_values, the mint replaces the whole set.
            slot_error = (
                None
                if provider_cls.uses_live_values
                else _free_credential_slot(rs, actor_kwargs=actor_kwargs)
            )
        if slot_error:
            raise slot_error

        with transaction.atomic():
            rs = RotatingSecret.objects.select_for_update().get(
                id=rotating_secret.id, deleted_at__isnull=True
            )
            new_cred = _mint_once(rs, actor_kwargs=actor_kwargs, manual=True)

            others = list(
                rs.credentials.filter(status__in=live_statuses).exclude(id=new_cred.id)
            )
            for prior in others:
                _cancel_job(prior.revoke_job_id)
                if provider_cls.uses_live_values:
                    # The mint dropped it. Confirm that once it's applied.
                    prior.status = RotatingSecretCredential.REVOKING
                    prior.revoked_at = timezone.now()
                    prior.save(update_fields=["status", "revoked_at"])
                    _check_revoke_later(prior)

            record_event(
                rs,
                "manual_rotate",
                credential=new_cred,
                metadata={
                    "provider": rs.provider,
                    "provider_credential_id": new_cred.provider_credential_id,
                    "mint_response": new_cred.metadata,
                    "emergency": True,
                    "revoked_count": len(others),
                },
                **actor_kwargs,
            )
            rs.consecutive_failure_count = 0
            rs.save(update_fields=["consecutive_failure_count", "updated_at"])
            _set_health(rs, RotatingSecret.HEALTHY)
            _schedule_next_rotation(rs)

            try:
                env = rs.environment
                env.updated_at = timezone.now()
                env.save(update_fields=["updated_at"])
            except Exception:
                logger.debug(
                    "Failed to bump env updated_at after emergency rotate",
                    exc_info=True,
                )
    except RotatingSecret.DoesNotExist:
        logger.info(
            "Emergency rotate skipped: RotatingSecret %s not found / deleted",
            rotating_secret.id,
        )
        return
    except ProviderError as e:
        # Failure bookkeeping outside the atomic so Redis side-effects in
        # _handle_mint_failure aren't paired with a rolled-back DB.
        try:
            rs = RotatingSecret.objects.get(
                id=rotating_secret.id, deleted_at__isnull=True
            )
        except RotatingSecret.DoesNotExist:
            raise e
        _handle_mint_failure(rs, e)
        raise

    # Revoke outside the row lock so each revoke takes its own per-credential
    # lock and a slow provider call doesn't stall the rotating_secret row.
    for prior in [] if provider_cls.uses_live_values else others:
        try:
            revoke_credential(prior.id, immediate=True, actor_kwargs=actor_kwargs)
        except Exception:
            logger.exception(
                "Emergency revoke failed for credential %s; status will reflect REVOKE_FAILED",
                prior.id,
            )


def pause(rotating_secret, *, actor_kwargs: Optional[dict] = None):
    remaining: Optional[timedelta] = None
    if rotating_secret.next_rotation_at:
        remaining = rotating_secret.next_rotation_at - timezone.now()
        if remaining.total_seconds() < 0:
            remaining = timedelta(0)

    rotating_secret.is_active = False
    rotating_secret.paused_remaining = remaining
    rotating_secret.next_rotation_at = None
    rotating_secret.save(
        update_fields=[
            "is_active",
            "paused_remaining",
            "next_rotation_at",
            "updated_at",
        ]
    )
    _cancel_job(rotating_secret.rotation_job_id)
    record_event(rotating_secret, "paused", **(actor_kwargs or {}))


def resume(rotating_secret, *, actor_kwargs: Optional[dict] = None):
    # Resume the timer where pause froze it; fall back to a full interval if
    # the secret was paused before next_rotation_at was ever scheduled.
    delay = rotating_secret.paused_remaining
    rotating_secret.is_active = True
    # Reset the backoff counter so the next mint runs immediately, but
    # leave `health` alone — only a successful mint should emit a
    # `health_recovered` event and flip back to HEALTHY.
    rotating_secret.consecutive_failure_count = 0
    rotating_secret.paused_remaining = None
    rotating_secret.save(
        update_fields=[
            "is_active",
            "consecutive_failure_count",
            "paused_remaining",
            "updated_at",
        ]
    )
    _schedule_next_rotation(rotating_secret, delay=delay)
    record_event(rotating_secret, "resumed", **(actor_kwargs or {}))


def rotate_soon(rotating_secret) -> None:
    """Rotate as soon as a worker is free, even if a failure paused rotation."""
    rotating_secret.is_active = True
    rotating_secret.consecutive_failure_count = 0
    rotating_secret.paused_remaining = None
    rotating_secret.save(
        update_fields=[
            "is_active",
            "consecutive_failure_count",
            "paused_remaining",
            "updated_at",
        ]
    )
    _schedule_next_rotation(rotating_secret, delay=timedelta(0))


def reschedule(rotating_secret, *, trigger_syncs: bool = True):
    """Re-arm the timer at the stored next rotation, or now if that has
    passed (e.g. rotations skipped while the org was pending deletion) or
    the secret has no active credential (a blocked org purge revoked it).
    `trigger_syncs=False` leaves the environment's syncs alone: for a caller
    that re-arms many secrets and runs the syncs once itself."""
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")

    delay = None
    if rotating_secret.next_rotation_at:
        delay = max(rotating_secret.next_rotation_at - timezone.now(), timedelta(0))
    if not rotating_secret.credentials.filter(
        status=RotatingSecretCredential.ACTIVE
    ).exists():
        delay = timedelta(0)
    _schedule_next_rotation(rotating_secret, delay=delay, trigger_syncs=trigger_syncs)


# Every minute while a slow provider applies an earlier change, then as long as
# a revoke is retried.
TEARDOWN_BACKOFF_SECONDS = (60,) * 10 + REVOKE_BACKOFF_SECONDS[1:]


def drops_all_at_once(rotating_secret) -> bool:
    """Whether a rotating secret's teardown drops its credentials, all in one
    change, so that they aren't revoked one by one."""
    try:
        return get_provider(rotating_secret.provider).uses_live_values
    except ProviderError:
        return False


def _unrevoked(rotating_secret_id):
    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    return RotatingSecretCredential.objects.filter(
        rotating_secret_id=rotating_secret_id,
        status__in=[
            RotatingSecretCredential.PENDING,
            RotatingSecretCredential.ACTIVE,
            RotatingSecretCredential.EXPIRING,
            RotatingSecretCredential.REVOKING,
            RotatingSecretCredential.REVOKE_FAILED,
        ],
        revoked_at__isnull=True,
    ).select_related("rotating_secret")


def teardown_args(rotating_secret) -> dict:
    """What a teardown works with. Its rows, and the service credentials, may
    be gone by the time it runs."""
    authentication = rotating_secret.authentication
    live = (
        _unrevoked(rotating_secret.id).first()
        if drops_all_at_once(rotating_secret)
        else None
    )
    return {
        "provider_id": rotating_secret.provider,
        "authentication": (
            (authentication.provider, authentication.credentials)
            if authentication
            else None
        ),
        "config": rotating_secret.config or {},
        "caller_id": str(rotating_secret.id),
        "organisation_id": str(rotating_secret.environment.app.organisation_id),
        "live_credential_id": live.provider_credential_id if live else None,
    }


def run_teardown(
    *,
    provider_id,
    authentication,
    config,
    caller_id,
    organisation_id,
    live_credential_id,
) -> Optional[ProviderError]:
    """Remove what the provider set up for a rotating secret, such as a user
    Phase created. Otherwise, with one of its live credentials, drop all of
    them. Returns the error when it may work on a retry."""
    try:
        provider_cls = get_provider(provider_id)
    except ProviderError:
        return None
    if not provider_cls.has_teardown() and not live_credential_id:
        return None
    root_creds, summary = {}, None
    try:
        if authentication:
            root_creds = decrypt_credentials(*authentication)
        summary = provider_cls.teardown(root_creds, config, caller_id=caller_id)
    except ProviderError as e:
        logger.warning(
            "Teardown failed for rotating secret %s: %s", caller_id, e.user_message
        )
        if e.retryable:
            return e
    except Exception:
        logger.exception("Teardown failed for rotating secret %s", caller_id)
    if summary:
        logger.info("Teardown for rotating secret %s: %s", caller_id, summary)
    if not live_credential_id:
        return None

    try:
        # The first rotation of another one on this user already dropped them.
        if not (summary or {}).get("deleted") and not target_in_use(
            organisation_id, root_creds, provider_id, config, exclude_id=caller_id
        ):
            provider_cls.revoke(root_creds, live_credential_id, live_values=[])
    except ProviderNotFound:
        pass
    except ProviderError as e:
        logger.warning(
            "Couldn't drop the credentials of rotating secret %s: %s",
            caller_id,
            e.user_message,
        )
        if e.retryable:
            return e
        _give_up_dropping(caller_id, e)
        return None
    except Exception:
        logger.exception(
            "Couldn't drop the credentials of rotating secret %s", caller_id
        )
        return None

    RotatingSecretCredential = apps.get_model("api", "RotatingSecretCredential")
    for cred in _unrevoked(caller_id):
        cred.status = RotatingSecretCredential.REVOKED
        cred.revoked_at = timezone.now()
        cred.save(update_fields=["status", "revoked_at"])
        record_event(
            cred.rotating_secret,
            "revoked",
            credential=cred,
            metadata={
                "provider": provider_id,
                "provider_credential_id": cred.provider_credential_id,
            },
        )
    return None


def _give_up_dropping(rotating_secret_id, error: ProviderError) -> None:
    for cred in _unrevoked(rotating_secret_id):
        _handle_revoke_failure(cred, error, transient=False, actor_kwargs={})


@job(QUEUE_NAME, timeout=120)
def teardown_rotating_secret(attempt: int = 1, **args):
    """Runs once a rotating secret is deleted."""
    with _picked_up_if_killed(teardown_rotating_secret, attempt=attempt, **args):
        error = run_teardown(**args)
        if not error:
            return
        if attempt <= len(TEARDOWN_BACKOFF_SECONDS):
            _scheduler().enqueue_at(
                timezone.now() + timedelta(seconds=TEARDOWN_BACKOFF_SECONDS[attempt - 1]),
                teardown_rotating_secret,
                attempt=attempt + 1,
                **args,
            )
        elif args["live_credential_id"]:
            _give_up_dropping(args["caller_id"], error)


def queue_teardown(rotating_secret) -> None:
    try:
        provider_cls = get_provider(rotating_secret.provider)
        if not provider_cls.has_teardown() and not provider_cls.uses_live_values:
            return
        args = teardown_args(rotating_secret)
    except Exception:
        logger.exception("Failed to queue teardown for rotating secret %s", rotating_secret.id)
        return
    # Not before the deletion is certain.
    transaction.on_commit(lambda: teardown_rotating_secret.delay(**args), robust=True)
