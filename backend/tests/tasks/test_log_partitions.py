"""The recurring job that creates upcoming log partitions."""

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from api.tasks import log_partitions as jobs
from api.tasks import recurring


def test_it_is_scheduled_every_six_hours_on_the_maintenance_queue():
    scheduler = MagicMock()
    scheduler.__contains__.return_value = False
    with patch.object(recurring.django_rq, "get_scheduler", return_value=scheduler):
        jobs.init_log_partition_maintenance()

    kwargs = scheduler.schedule.call_args.kwargs
    assert kwargs["id"] == jobs.MAINTENANCE_JOB_ID
    assert kwargs["func"] == jobs.create_upcoming_partitions
    assert kwargs["interval"] == 6 * 60 * 60
    assert kwargs["queue_name"] == "maintenance"
    assert ":" not in jobs.MAINTENANCE_JOB_ID


def test_with_partitioning_off_it_creates_nothing():
    with patch.object(jobs.settings, "SECRET_READ_LOG_PARTITIONING", False), patch.object(
        jobs, "ensure_partitions"
    ) as ensure:
        jobs.create_upcoming_partitions()

    ensure.assert_not_called()


def _run(groups, plans=("FR", "EN"), ensure=None, missing=()):
    organisations = MagicMock()
    organisations.objects.values_list.return_value.distinct.return_value = list(plans)
    with patch.object(jobs, "PARTITIONED_GROUPS", groups), patch.object(
        jobs.apps, "get_model", return_value=organisations
    ), patch.object(
        jobs, "ensure_partitions", **(ensure or {"return_value": []})
    ) as ensured, patch.object(
        jobs, "classes_without_leaf", return_value=list(missing)
    ) as checked:
        try:
            jobs.create_upcoming_partitions()
        finally:
            _run.ensured, _run.checked = ensured, checked


def test_it_creates_partitions_for_every_group():
    groups = (
        (SimpleNamespace(name="events"), SimpleNamespace(name="sets")),
        (SimpleNamespace(name="audit"),),
    )
    _run(groups)

    assert [call.args[0] for call in _run.ensured.call_args_list] == list(groups)


def test_only_for_the_plans_organisations_are_on():
    # A plan nobody is on gets its partitions when the first read needs one
    _run(((SimpleNamespace(name="events"),),), plans=["EN", "FR", "FR", "XX"])

    assert _run.ensured.call_args.kwargs == {"classes": ["FR", "EN"]}
    assert _run.checked.call_args.args[1] == ["FR", "EN"]


def test_one_group_failing_does_not_stop_the_others_and_fails_the_job():
    first = (SimpleNamespace(name="api_secretreadevent"),)
    second = (SimpleNamespace(name="api_auditevent"),)
    failing = {"side_effect": [RuntimeError("lock timeout"), ["leaf"]]}
    with pytest.raises(RuntimeError, match="api_secretreadevent"):
        _run((first, second), ensure=failing)

    assert _run.ensured.call_count == 2


def test_a_plan_left_with_no_partition_for_today_fails_the_job():
    # Nothing raised, yet its reads have nowhere to go
    groups = ((SimpleNamespace(name="api_secretreadevent"),),)
    with pytest.raises(RuntimeError, match="api_secretreadevent_fr"):
        _run(groups, missing=["api_secretreadevent_fr"])
