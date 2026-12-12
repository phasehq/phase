"""A recurring job that creates the upcoming partitions of the partitioned
log tables."""

import logging

from django.apps import apps
from django.conf import settings

from api.tasks.recurring import ensure_recurring_job
from api.utils.partitions import (
    PARTITIONED_GROUPS,
    RETENTION_CLASSES,
    classes_without_leaf,
    ensure_partitions,
)

logger = logging.getLogger(__name__)

MAINTENANCE_JOB_ID = "log-partition-maintenance"
MAINTENANCE_INTERVAL_SECONDS = 6 * 60 * 60


def init_log_partition_maintenance():
    ensure_recurring_job(
        MAINTENANCE_JOB_ID,
        create_upcoming_partitions,
        MAINTENANCE_INTERVAL_SECONDS,
        queue_name="maintenance",
    )


def create_upcoming_partitions():
    if not settings.SECRET_READ_LOG_PARTITIONING:
        logger.info("SECRET_READ_LOG_PARTITIONING is off: no partitions created")
        return
    # A plan no organisation is on gets its leaves when the first read
    # needs one
    Organisation = apps.get_model("api", "Organisation")
    plans = set(Organisation.objects.values_list("plan", flat=True).distinct())
    classes = [plan for plan in RETENTION_CLASSES if plan in plans]

    failed = []
    for tables in PARTITIONED_GROUPS:
        names = ", ".join(table.name for table in tables)
        try:
            created = ensure_partitions(tables, classes=classes)
            missing = classes_without_leaf(tables, classes)
        except Exception:
            logger.exception("Could not create partitions for %s", names)
            failed.append(names)
            continue
        if created:
            logger.info("Created partitions: %s", ", ".join(created))
        if missing:
            logger.error("No partition holds today's rows of %s", ", ".join(missing))
            failed.append(", ".join(missing))
    if failed:
        # So the job is recorded as failed
        raise RuntimeError(f"Could not create partitions for {'; '.join(failed)}")
