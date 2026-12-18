"""An Agent keeps a copy of an environment's key only while a grant in force
covers that environment. Grants that lapse are ended when they are next read,
and a recurring job also ends them and removes any copy no grant covers."""

import logging

from django.db import transaction
from django.utils import timezone

from api.models import AgentWorkflowGrant
from api.tasks.recurring import ensure_recurring_job
from api.utils.agent_access import end_lapsed_access
from api.utils.agent_app_access import prune_agent_environment_keys

logger = logging.getLogger(__name__)

SWEEP_JOB_ID = "agent-key-copy-sweep"
SWEEP_INTERVAL_SECONDS = 60 * 60
# The most grants ended, and copies removed, in one run; the next run goes on.
BATCH_SIZE = 500


def init_agent_key_copy_sweep():
    ensure_recurring_job(SWEEP_JOB_ID, sweep_agent_key_copies, SWEEP_INTERVAL_SECONDS)


def sweep_agent_key_copies():
    """End lapsed grants, which removes their copies, then remove any other
    copy no grant in force covers. Returns the counts it logs."""

    now = timezone.now()
    lapsed = list(
        AgentWorkflowGrant.objects.lapsed(now)
        .order_by("expires_at", "id")
        .values_list("id", flat=True)[:BATCH_SIZE]
    )
    ended = (
        end_lapsed_access(AgentWorkflowGrant.objects.filter(id__in=lapsed), now=now)
        if lapsed
        else []
    )
    with transaction.atomic():
        removed = prune_agent_environment_keys(limit=BATCH_SIZE)
    counts = {"ended_grants": len(ended), "removed_copies": removed}
    logger.info(
        "Agent key copy sweep ended %(ended_grants)s lapsed grants and removed "
        "%(removed_copies)s key copies no grant covers",
        counts,
    )
    return counts
