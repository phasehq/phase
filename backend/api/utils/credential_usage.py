"""What uses an organisation's integration credentials, for a viewer."""

from collections import Counter, defaultdict

from django.db.models import Count

from api.services import ServiceConfig
from api.utils.access.permissions import user_has_global_access, user_has_permission

SYNC = "sync"
DYNAMIC_SECRET = "dynamic_secret"
ROTATING_SECRET = "rotating_secret"
LOG_STREAM = "log_stream"

# Each kind that lives in an environment, and what reading one takes
_ENVIRONMENT_KINDS = (
    (SYNC, "EnvironmentSync", "Integrations"),
    (DYNAMIC_SECRET, "DynamicSecret", "Secrets"),
    (ROTATING_SECRET, "RotatingSecret", "RotatingSecrets"),
)


def _item(kind, used_by):
    environment = getattr(used_by, "environment", None)
    item = {
        "id": str(used_by.id),
        "kind": kind,
        "environment": environment,
        "path": used_by.path if environment else None,
    }
    if kind == SYNC:
        # Named by where it sends, which the client works out from its options
        service = ServiceConfig.get_service_config(used_by.service)
        return {
            **item,
            "name": service["name"],
            "service": used_by.service,
            "options": used_by.options,
        }
    return {**item, "name": used_by.name, "service": used_by.provider}


def _sort_key(item):
    environment = item["environment"]
    if environment is None:
        return ("", 0, item["name"].lower(), item["id"])
    return (
        environment.app.name.lower(),
        environment.index,
        item["name"].lower(),
        item["id"],
    )


def organisation_credential_usage(organisation, user):
    """By credential id: the syncs, dynamic secrets, rotating secrets and log
    streams that use it and that the viewer may open, and how many more do.
    """
    from api import models

    env_ids = set(
        models.EnvironmentKey.objects.filter(
            user__user_id=user.userId,
            user__organisation=organisation,
            user__deleted_at=None,
            deleted_at=None,
        ).values_list("environment_id", flat=True)
    )
    app_access = {}

    def may_open(environment, resource):
        app = environment.app
        # Still in use when a deletion is undone, but there's nothing to open until then
        if environment.deleted_at or app.deleted_at or environment.id not in env_ids:
            return False
        key = (resource, app.id)
        if key not in app_access:
            app_access[key] = user_has_permission(
                user, "read", resource, organisation, True, app=app
            )
        return app_access[key]

    usage = defaultdict(lambda: {"items": [], "hidden_count": 0})

    for kind, model, resource in _ENVIRONMENT_KINDS:
        for used_by in (
            getattr(models, model)
            .objects.filter(
                authentication__organisation=organisation, deleted_at=None
            )
            .select_related("environment__app")
        ):
            entry = usage[used_by.authentication_id]
            if may_open(used_by.environment, resource):
                entry["items"].append(_item(kind, used_by))
            else:
                entry["hidden_count"] += 1

    log_streams = list(
        models.LogStream.objects.filter(
            authentication__organisation=organisation, deleted_at=None
        )
    )
    if log_streams:
        may_read_streams = user_has_permission(
            user, "read", "LogStreams", organisation
        ) and user_has_global_access(user, organisation)
        for stream in log_streams:
            entry = usage[stream.authentication_id]
            if may_read_streams:
                entry["items"].append(_item(LOG_STREAM, stream))
            else:
                entry["hidden_count"] += 1

    for entry in usage.values():
        entry["items"].sort(key=_sort_key)
    return usage


def organisation_credential_use_counts(organisation_id):
    """By credential id: how many of them stop working if it is deleted."""
    from api import models

    counts = Counter()
    for model in (
        models.EnvironmentSync,
        models.DynamicSecret,
        models.RotatingSecret,
        models.LogStream,
    ):
        counts.update(
            dict(
                model.objects.filter(
                    authentication__organisation_id=organisation_id, deleted_at=None
                )
                .order_by()
                .values_list("authentication_id")
                .annotate(Count("id"))
            )
        )
    return counts
