"""An hourly job ends the grants whose expiry passed and removes the Agent
copies of environment keys that no grant in force covers."""

import logging
from unittest.mock import MagicMock, patch

import pytest

from api.models import AgentEnvironmentKey, AgentWorkflowGrant
from api.tasks import agent_key_copies as jobs
from api.tasks import recurring

from .agent_keys import environment_key
from .test_e2e_environment_keys import (  # noqa: F401
    _connection,
    _expire,
    _grant,
    _held,
    _keys,
    lab,
)


def test_the_sweep_is_scheduled_hourly_on_the_scheduled_jobs_queue():
    scheduler = MagicMock()
    scheduler.__contains__.return_value = False
    with patch.object(recurring.django_rq, "get_scheduler", return_value=scheduler):
        jobs.init_agent_key_copy_sweep()

    kwargs = scheduler.schedule.call_args.kwargs
    assert kwargs["id"] == jobs.SWEEP_JOB_ID
    assert kwargs["func"] == jobs.sweep_agent_key_copies
    assert kwargs["interval"] == jobs.SWEEP_INTERVAL_SECONDS == 60 * 60
    assert kwargs["queue_name"] == "scheduled-jobs"


def _stray(environment, agent):
    """A copy no grant covers, as one written while its grant was ending."""

    key = environment_key(environment, agent)
    return AgentEnvironmentKey.objects.create(
        agent=agent,
        environment=environment,
        identity_key=key["identity_key"],
        wrapped_seed=key["wrapped_seed"],
        wrapped_salt=key["wrapped_salt"],
    )


@pytest.fixture
def swept(lab):
    """The Agent holds Development under a grant in force and Staging under a
    grant whose expiry passed. The other Agent holds Development under its own
    grant, and Production under none."""

    lab.live = _grant(
        lab, _connection(lab, [lab.dev]), environment_keys=_keys(lab, [lab.dev])
    )
    lab.lapsed = _grant(
        lab,
        _connection(lab, [lab.staging]),
        workflow=lab.second,
        environment_keys=_keys(lab, [lab.staging]),
    )
    _expire(lab.lapsed)
    _grant(
        lab,
        _connection(lab, [lab.dev]),
        workflow=lab.other_workflow,
        environment_keys=_keys(lab, [lab.dev], agent=lab.other_agent),
    )
    _stray(lab.prod, lab.other_agent)
    return lab


def test_the_sweep_ends_lapsed_grants_and_removes_copies_no_grant_covers(swept, caplog):
    assert _held(swept.agent) == ["Development", "Staging"]
    assert _held(swept.other_agent) == ["Development", "Production"]

    with caplog.at_level(logging.INFO, logger=jobs.__name__):
        counts = jobs.sweep_agent_key_copies()

    # Staging's copy goes with its grant; Production's is the one removed after.
    assert counts == {"ended_grants": 1, "removed_copies": 1}
    assert AgentWorkflowGrant.objects.get(id=swept.lapsed.id).deleted_at is not None
    assert AgentWorkflowGrant.objects.get(id=swept.live.id).is_active
    assert _held(swept.agent) == ["Development"]
    assert _held(swept.other_agent) == ["Development"]
    assert "ended 1 lapsed grants and removed 1 key copies" in caplog.text


def test_a_second_sweep_changes_nothing(swept):
    jobs.sweep_agent_key_copies()

    assert jobs.sweep_agent_key_copies() == {"ended_grants": 0, "removed_copies": 0}
    assert _held(swept.agent) == ["Development"]
    assert _held(swept.other_agent) == ["Development"]


def test_a_sweep_takes_a_batch_at_most_and_the_next_one_goes_on(lab, monkeypatch):
    monkeypatch.setattr(jobs, "BATCH_SIZE", 1)
    grants = [
        _grant(
            lab,
            _connection(lab, [lab.dev]),
            workflow=workflow,
            environment_keys=_keys(lab, [lab.dev]),
        )
        for workflow in (lab.workflow, lab.second)
    ]
    for grant in grants:
        _expire(grant)
    for environment in (lab.staging, lab.prod):
        _stray(environment, lab.other_agent)

    runs = [jobs.sweep_agent_key_copies() for _ in range(3)]

    assert runs == [
        {"ended_grants": 1, "removed_copies": 1},
        {"ended_grants": 1, "removed_copies": 1},
        {"ended_grants": 0, "removed_copies": 0},
    ]
    assert not AgentWorkflowGrant.objects.not_ended().exists()
    assert not AgentEnvironmentKey.objects.exists()
