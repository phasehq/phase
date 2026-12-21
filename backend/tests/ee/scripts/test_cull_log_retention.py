"""The retention script drops the read log's expired partitions."""

from datetime import date, datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, call, patch

import pytest

from api.utils.partitions import (
    LEAF_DROP_LOCK_ID,
    ROW_PURGE_LOCK_ID,
    SECRET_READ_EVENTS,
    SECRET_READ_SETS,
    Leaf,
)
from ee.scripts import cull_log_retention as cull

_NOW = datetime(2026, 12, 11, 12, tzinfo=timezone.utc)


def _args(*argv):
    return cull.build_arg_parser().parse_args(list(argv))


def _leaf(table, retention_class, start, end, detach_pending=False):
    return Leaf(
        table,
        retention_class,
        table.leaf_name(retention_class, start),
        start,
        end,
        detach_pending,
    )


def _pair(retention_class, start, end):
    return (
        _leaf(SECRET_READ_EVENTS, retention_class, start, end),
        _leaf(SECRET_READ_SETS, retention_class, start, end),
    )


FREE_OLD = _pair("FR", date(2026, 12, 8), date(2026, 12, 9))
FREE_NOW = _pair("FR", date(2026, 12, 11), date(2026, 12, 12))
PRO_OLD = _pair("PR", date(2026, 8, 3), date(2026, 8, 10))
ENT_OLD = _pair("EN", date(2026, 6, 1), date(2026, 7, 1))


class TestRetention:
    def test_the_defaults_are_unchanged_and_enterprise_is_skipped(self):
        args = _args()

        assert cull.retain_days(args) == {"FR": 1, "PR": 90, "EN": None}
        assert cull.selected_plans(args) == ["FR", "PR"]

    def test_enterprise_is_culled_only_when_given_days(self):
        args = _args("--enterprise-retain-days", "90", "--pro-retain-days", "30")

        assert cull.retain_days(args) == {"FR": 1, "PR": 30, "EN": 90}
        assert cull.selected_plans(args) == ["FR", "PR", "EN"]

    def test_plan_narrows_it(self):
        assert cull.selected_plans(_args("--plan", "free")) == ["FR"]
        assert cull.selected_plans(_args("--plan", "both")) == ["FR", "PR"]
        assert cull.selected_plans(_args("--plan", "enterprise")) == []

    def test_organisations_of_a_plan_with_no_retention_are_not_selected(self):
        with patch.object(cull, "Organisation") as organisation:
            organisation.FREE_PLAN, organisation.PRO_PLAN = "FR", "PR"
            organisation.ENTERPRISE_PLAN = "EN"
            cull.select_orgs(_args())

        organisation.objects.filter.assert_called_once_with(plan__in=["FR", "PR"])


def _expired(args, events, sets):
    by_table = {SECRET_READ_EVENTS: events, SECRET_READ_SETS: sets}
    with patch.object(cull, "leaves", side_effect=lambda table: by_table[table]), patch(
        "api.utils.partitions.settings.APP_HOST", "cloud"
    ):
        return cull.expired_partitions(args, _NOW)


class TestExpiredPartitions:
    everything = [FREE_OLD, FREE_NOW, PRO_OLD, ENT_OLD]
    events = [pair[0] for pair in everything]
    sets = [pair[1] for pair in everything]

    def test_pairs_each_expired_event_partition_with_its_sets(self):
        assert _expired(_args(), self.events, self.sets) == [FREE_OLD, PRO_OLD]

    def test_enterprise_partitions_go_only_with_enterprise_days(self):
        args = _args("--enterprise-retain-days", "90")

        assert ENT_OLD in _expired(args, self.events, self.sets)

    def test_plan_limits_which_partitions_are_looked_at(self):
        assert _expired(_args("--plan", "pro"), self.events, self.sets) == [PRO_OLD]

    def test_a_half_dropped_window_is_finished(self):
        pairs = _expired(_args(), [], [FREE_OLD[1]])

        assert pairs == [(None, FREE_OLD[1])]

    def test_a_pending_detach_is_always_picked_up(self):
        pending = _leaf(
            SECRET_READ_EVENTS, "EN", date(2026, 6, 1), date(2026, 7, 1), True
        )

        assert _expired(_args(), [pending], []) == [(pending, None)]


class _Drop:
    def __init__(self, upgraded=None, drop_effect=None):
        self.order = MagicMock()
        self.order.upgraded.return_value = upgraded or {}
        self.order.rescue.return_value = 3
        self.order.drop.side_effect = drop_effect

    def __call__(self, pairs, leftovers=(), args=None):
        with patch.object(cull, "upgraded_reads", self.order.upgraded), patch.object(
            cull, "rescue_upgraded_reads", self.order.rescue
        ), patch.object(
            cull, "drop_leaf", self.order.drop
        ), patch.object(
            cull, "reattach_leaf", self.order.reattach
        ), patch.object(
            cull.timezone, "now", return_value=_NOW
        ), patch(
            "api.utils.partitions.settings.APP_HOST", "cloud"
        ), patch.object(
            cull, "drop_detached_leaf", self.order.drop_detached
        ):
            self.ok = cull.drop_partitions(pairs, list(leftovers), args or _args())
        return self

    def dropped(self):
        return [c.args[0] for c in self.order.drop.call_args_list]


class TestDropPartitions:
    def test_events_are_dropped_before_their_sets(self):
        run = _Drop()([FREE_OLD, PRO_OLD])

        assert run.dropped() == [*FREE_OLD, *PRO_OLD]
        assert run.ok is True

    def test_a_table_an_interrupted_run_detached_is_dropped_first(self):
        run = _Drop()([FREE_OLD], leftovers=["api_secretreadevent_fr_20261201"])

        assert run.order.mock_calls[0] == call.drop_detached(
            "api_secretreadevent_fr_20261201"
        )
        assert run.dropped() == [*FREE_OLD]

    def test_upgraded_organisations_reads_are_moved_out_first(self):
        upgraded = {"PR": {"env-1": 3}}
        run = _Drop(upgraded=upgraded)([FREE_OLD])

        retain = {"FR": 1, "PR": 90, "EN": None}
        assert run.order.mock_calls == [
            call.upgraded(FREE_OLD[0], retain),
            call.rescue(FREE_OLD[0], upgraded, retain),
            call.drop(FREE_OLD[0]),
            call.drop(FREE_OLD[1]),
        ]

    def test_nothing_to_move_moves_nothing(self):
        run = _Drop()([FREE_OLD])

        run.order.rescue.assert_not_called()

    def test_a_partition_already_being_detached_has_its_reads_moved_out_too(self):
        # An organisation may have upgraded since the detach began
        pending = _leaf(
            SECRET_READ_EVENTS, "FR", date(2026, 12, 8), date(2026, 12, 9), True
        )
        upgraded = {"PR": {"env-1": 3}}
        run = _Drop(upgraded=upgraded)([(pending, None)])

        assert [c[0] for c in run.order.mock_calls] == ["upgraded", "rescue", "drop"]
        assert run.dropped() == [pending]

    def test_a_detach_begun_under_a_shorter_retention_is_undone(self):
        # One run was given 30 days for Enterprise and timed out on a detach.
        # This one is given none: the leaf goes back, with its reads.
        pending = _leaf(
            SECRET_READ_EVENTS, "EN", date(2026, 10, 1), date(2026, 10, 2), True
        )
        run = _Drop(upgraded={"PR": {"env-1": 3}})([(pending, None)])

        run.order.reattach.assert_called_once_with(pending)
        assert run.dropped() == []
        run.order.upgraded.assert_not_called()
        assert run.ok is True

    def test_one_begun_under_these_flags_is_finished_and_dropped(self):
        pending = _leaf(
            SECRET_READ_EVENTS, "EN", date(2026, 6, 1), date(2026, 6, 2), True
        )
        run = _Drop()([(pending, None)], args=_args("--enterprise-retain-days", "90"))

        run.order.reattach.assert_not_called()
        assert run.dropped() == [pending]

    def test_a_pending_detach_is_finished_before_any_other(self):
        pending = _leaf(
            SECRET_READ_EVENTS, "FR", date(2026, 12, 9), date(2026, 12, 10), True
        )
        run = _Drop()([FREE_OLD, PRO_OLD, (pending, None)])

        assert run.dropped() == [pending, *FREE_OLD, *PRO_OLD]

    def test_a_detach_that_fails_stops_its_class_for_the_run(self, capsys):
        # A class takes one pending detach at a time: its other leaves
        # would each fail on the first
        later = _pair("FR", date(2026, 12, 9), date(2026, 12, 10))

        def drop(leaf):
            if leaf is FREE_OLD[0]:
                raise RuntimeError("canceling statement due to lock timeout")

        run = _Drop(drop_effect=drop)([FREE_OLD, later, PRO_OLD])

        assert run.dropped() == [FREE_OLD[0], *PRO_OLD]
        err = capsys.readouterr().err
        assert err.count("FAILED on") == 1
        assert "Left 1 more partition(s) of api_secretreadevent_fr" in err
        assert run.ok is False

    def test_a_set_partition_waits_for_its_class_too(self):
        earlier = _pair("FR", date(2026, 12, 7), date(2026, 12, 8))

        def drop(leaf):
            if leaf is earlier[1]:
                raise RuntimeError("canceling statement due to lock timeout")

        run = _Drop(drop_effect=drop)([earlier, FREE_OLD])

        # The events of the later day still go; its sets wait
        assert run.dropped() == [*earlier, FREE_OLD[0]]
        assert run.ok is False

    def test_a_failure_leaves_that_window_and_carries_on(self, capsys):
        def drop(leaf):
            if leaf is FREE_OLD[0]:
                raise RuntimeError("canceling statement due to lock timeout")

        run = _Drop(drop_effect=drop)([FREE_OLD, PRO_OLD])

        assert run.dropped() == [FREE_OLD[0], *PRO_OLD]
        assert "FAILED on api_secretreadevent_fr_20261208" in capsys.readouterr().err
        assert run.ok is False

    def test_a_failed_move_drops_nothing_of_that_window(self):
        run = _Drop(upgraded={"PR": {"env-1": 3}})
        run.order.rescue.side_effect = RuntimeError("no partition")
        run([FREE_OLD])

        assert run.dropped() == []
        assert run.ok is False


class TestCullPartitions:
    def _cull(self, *argv, pairs=(FREE_OLD,), leftovers=(), lock=True, drop_effect=None):
        with patch.object(
            cull, "expired_partitions", return_value=list(pairs)
        ) as expired, patch.object(
            cull, "leftover_leaves", return_value=(list(leftovers), ["kept"])
        ), patch.object(cull, "report_partitions") as report, patch.object(
            cull, "drop_partitions", side_effect=drop_effect
        ) as drop, patch.object(
            cull, "try_run_lock", return_value=lock
        ) as self.take, patch.object(
            cull, "release_run_lock"
        ) as self.release:
            self.ok = cull.cull_partitions(_args(*argv))
        return expired, report, drop

    def test_without_apply_it_only_reports_and_takes_no_lock(self):
        _, report, drop = self._cull()

        report.assert_called_once()
        drop.assert_not_called()
        self.take.assert_not_called()
        self.release.assert_not_called()

    def test_with_apply_it_drops_what_it_reported_under_the_drop_lock(self):
        _, report, drop = self._cull("--apply")

        assert drop.call_args.args[0] == report.call_args.args[0] == [FREE_OLD]
        self.take.assert_called_once_with(LEAF_DROP_LOCK_ID)
        self.release.assert_called_once_with(LEAF_DROP_LOCK_ID)

    def test_while_another_run_drops_partitions_this_one_does_not(self):
        expired, _, drop = self._cull("--apply", lock=False)

        expired.assert_not_called()
        drop.assert_not_called()
        # Not its lock to release, and not a failure
        self.release.assert_not_called()
        assert self.ok is True

    def test_the_lock_is_released_when_a_drop_raises(self):
        with pytest.raises(RuntimeError):
            self._cull("--apply", drop_effect=RuntimeError("database gone"))

        self.release.assert_called_once_with(LEAF_DROP_LOCK_ID)

    def test_one_organisation_is_not_a_reason_to_drop_a_partition(self):
        expired, _, drop = self._cull("--apply", "--org-id", "org-1")

        expired.assert_not_called()
        drop.assert_not_called()

    def test_with_partitioning_off_nothing_is_dropped_or_looked_up(self):
        with patch.object(cull.settings, "SECRET_READ_LOG_PARTITIONING", False):
            expired, report, drop = self._cull("--apply")

        expired.assert_not_called()
        report.assert_not_called()
        drop.assert_not_called()
        assert self.ok is True

    def test_nothing_expired_drops_nothing(self):
        _, _, drop = self._cull("--apply", pairs=())

        drop.assert_not_called()
        assert self.ok is True

    def test_leftovers_alone_are_still_dropped(self):
        _, _, drop = self._cull("--apply", pairs=(), leftovers=["leftover"])

        assert drop.call_args.args[:2] == ([], ["leftover"])

    def test_it_reports_whether_every_drop_succeeded(self):
        _, _, drop = self._cull("--apply")

        assert self.ok is drop.return_value


def _leftovers(*argv):
    detached = {
        SECRET_READ_EVENTS: [
            "api_secretreadevent_fr_20261201",
            "api_secretreadevent_fr_20261210",
            "api_secretreadevent_pr_20260801",
        ],
        SECRET_READ_SETS: ["api_secretreadset_en_20260601"],
    }
    with patch.object(
        cull, "detached_leaves", side_effect=lambda table: detached[table]
    ), patch("api.utils.partitions.settings.APP_HOST", "cloud"):
        return cull.leftover_leaves(_args(*argv), _NOW)


def test_a_detached_partition_past_its_retention_is_a_leftover_to_drop():
    expired, kept = _leftovers()

    assert expired == ["api_secretreadevent_fr_20261201", "api_secretreadevent_pr_20260801"]
    # Yesterday's: no run detaches the window before the current one
    assert "api_secretreadevent_fr_20261210" in kept


def test_one_whose_plan_has_no_retention_is_kept():
    # Detached by hand: no run drops Enterprise without its days
    _, kept = _leftovers()

    assert "api_secretreadset_en_20260601" in kept
    expired, _ = _leftovers("--enterprise-retain-days", "90")
    assert "api_secretreadset_en_20260601" in expired


def test_leftovers_are_those_of_the_plans_selected():
    expired, kept = _leftovers("--plan", "free")

    assert expired + kept == [
        "api_secretreadevent_fr_20261201",
        "api_secretreadevent_fr_20261210",
    ]


def test_the_report_names_what_is_left_alone(capsys):
    cull.report_partitions([], [], _args(), kept=["api_secretreadevent_fr_20261209"])

    assert "api_secretreadevent_fr_20261209  (detached, not past its retention" in (
        capsys.readouterr().out
    )


@pytest.mark.parametrize(
    "flag", ["--free-retain-days", "--pro-retain-days", "--enterprise-retain-days"]
)
def test_negative_days_are_refused(flag, capsys):
    # They would count every partition as expired
    with pytest.raises(SystemExit):
        _args(flag, "-1")

    assert "can't be negative" in capsys.readouterr().err


def test_the_report_says_what_would_be_moved(capsys):
    upgraded = {"PR": {"env-1": 3, "env-2": 4}}
    with patch.object(cull, "_size", return_value=(1200, 5 * 1024**2)), patch.object(
        cull, "upgraded_reads", return_value=upgraded
    ):
        cull.report_partitions([FREE_OLD], ["api_secretreadset_fr_20261201"], _args())

    out = capsys.readouterr().out
    assert "api_secretreadset_fr_20261201  (detached by an earlier run" in out
    assert "api_secretreadevent_fr_20261208" in out
    assert "~1,200 rows" in out
    assert "7 read(s) of 2 environment(s) now on Pro would be moved there first" in out


def test_one_partition_that_cant_be_read_does_not_stop_the_report(capsys):
    with patch.object(cull, "_size", return_value=(0, 0)), patch.object(
        cull, "upgraded_reads", side_effect=[RuntimeError("gone"), {}]
    ):
        cull.report_partitions([FREE_OLD, PRO_OLD], [], _args())

    out = capsys.readouterr().out
    assert "Could not read api_secretreadevent_fr_20261208" in out
    assert "api_secretreadevent_pr_20260803" in out


def _apply_purge(*argv, plan="FR", environments=("env-1",)):
    org = SimpleNamespace(id="org-1", name="acme", plan=plan)
    with patch.object(cull, "call_command") as command, patch.object(
        cull, "Environment"
    ) as environment, patch.object(
        cull, "delete_environment_read_logs", return_value=(2, True)
    ) as delete, patch.object(cull.timezone, "now", return_value=_NOW):
        environment.objects.filter.return_value.values_list.return_value = list(
            environments
        )
        cull.apply_purge([org], _args("--apply", *argv))
    return command, delete


def test_purge_app_logs_is_left_the_old_table_only():
    command, delete = _apply_purge()

    assert command.call_args.kwargs["skip_read_log"] is True
    # The read log's partitions are dropped instead
    delete.assert_not_called()


class TestRowsOfTheReadLog:
    """A run that drops no partitions deletes the read log's rows, each
    kept for the longer of the plan it was logged under and the plan now."""

    def _cutoffs(self, *argv, **options):
        _, delete = _apply_purge(*argv, **options)
        return {
            c.kwargs["retention_class"]: (_NOW - c.kwargs["before"]).days
            for c in delete.call_args_list
        }

    def test_one_organisations_run_deletes_them(self):
        assert self._cutoffs("--org-id", "org-1") == {"FR": 1, "PR": 90}

    def test_so_does_any_run_with_partitioning_off(self):
        with patch.object(cull.settings, "SECRET_READ_LOG_PARTITIONING", False):
            assert self._cutoffs() == {"FR": 1, "PR": 90}

    def test_reads_logged_under_a_longer_plan_keep_its_retention(self):
        # Downgraded from Enterprise: a lapse of a day must not cost 90 days
        days = self._cutoffs(
            "--org-id", "org-1", "--pro-retain-days", "30",
            "--enterprise-retain-days", "90",
        )

        assert days == {"FR": 1, "PR": 30, "EN": 90}

    def test_reads_logged_under_a_shorter_plan_get_the_plan_now(self):
        days = self._cutoffs(
            "--org-id", "org-1", "--plan", "pro", "--pro-retain-days", "30", plan="PR"
        )

        assert days == {"FR": 30, "PR": 30}

    def test_a_plan_with_no_retention_is_never_deleted_from(self):
        assert "EN" not in self._cutoffs("--org-id", "org-1")
        assert self._cutoffs(
            "--org-id", "org-1", "--plan", "enterprise", plan="EN"
        ) == {}

    def test_every_environment_is_trimmed_in_batches_as_the_old_table_is(self):
        _, delete = _apply_purge(
            "--org-id", "org-1", "--batch-size", "500", "--sleep-ms", "7",
            environments=("env-1", "env-2"),
        )

        assert {c.args[0] for c in delete.call_args_list} == {"env-1", "env-2"}
        assert delete.call_args.kwargs["batch_size"] == 500
        assert delete.call_args.kwargs["sleep_ms"] == 7


class _Main:
    """Runs main() on cloud, recording the order of its two phases. `lock`
    is whether the row purge's lock is free."""

    def __init__(self, lock=True, dropped_all=True, orgs=("org",)):
        self.lock, self.dropped_all, self.orgs = lock, dropped_all, list(orgs)
        self.order = MagicMock()
        self.order.partitions.return_value = dropped_all

    def __call__(self, *argv):
        with patch.object(cull.sys, "argv", ["cull_log_retention.py", *argv]), patch.object(
            cull.settings, "APP_HOST", "cloud"
        ), patch.object(
            cull, "try_run_lock", return_value=self.lock
        ) as self.take, patch.object(
            cull, "release_run_lock"
        ) as self.release, patch.object(
            cull, "select_orgs", return_value=self.orgs
        ), patch.object(
            cull, "report"
        ), patch.object(
            cull, "cull_partitions", self.order.partitions
        ), patch.object(
            cull, "apply_purge", self.order.rows
        ):
            return cull.main()


class TestRuns:
    def test_partitions_are_dropped_before_rows_are_purged(self):
        # Drops take seconds; the row purge is throttled and can run for hours
        run = _Main()

        assert run("--apply") == 0
        assert [c[0] for c in run.order.mock_calls] == ["partitions", "rows"]
        run.take.assert_called_once_with(ROW_PURGE_LOCK_ID)
        run.release.assert_called_once_with(ROW_PURGE_LOCK_ID)

    def test_a_run_while_another_deletes_rows_still_drops_partitions(self, capsys):
        run = _Main(lock=False)

        assert run("--apply") == cull.EXIT_ALREADY_RUNNING == 3
        assert [c[0] for c in run.order.mock_calls] == ["partitions"]
        assert "leaves them to it" in capsys.readouterr().err
        # Not its lock to release
        run.release.assert_not_called()

    def test_the_lock_is_released_when_the_run_fails(self):
        run = _Main()
        run.order.rows.side_effect = RuntimeError("database gone")

        with pytest.raises(RuntimeError):
            run("--apply")

        run.release.assert_called_once_with(ROW_PURGE_LOCK_ID)

    def test_a_partition_that_could_not_be_dropped_fails_the_run(self):
        run = _Main(dropped_all=False)

        assert run("--apply") == 1
        # The rows are still purged
        assert [c[0] for c in run.order.mock_calls] == ["partitions", "rows"]

    def test_which_it_does_even_when_the_rows_were_left_to_another_run(self):
        assert _Main(dropped_all=False, lock=False)("--apply") == 1

    def test_an_error_culling_partitions_does_not_stop_the_row_purge(self, capsys):
        run = _Main()
        run.order.partitions.side_effect = RuntimeError("catalog unreadable")

        assert run("--apply") == 1
        run.order.rows.assert_called_once()
        assert "FAILED to cull read log partitions" in capsys.readouterr().err

    def test_a_report_takes_no_lock_and_changes_nothing(self):
        run = _Main(lock=False)

        assert run() == 0
        run.take.assert_not_called()
        run.order.rows.assert_not_called()
        assert run.order.partitions.call_args.args[0].apply is False

    def test_partitions_are_culled_even_when_no_organisation_matches(self):
        run = _Main(orgs=())

        assert run("--apply") == 0
        run.order.partitions.assert_called_once()
        run.order.rows.assert_not_called()


def test_it_still_refuses_to_run_off_cloud():
    with patch.object(cull.sys, "argv", ["cull_log_retention.py", "--apply"]), patch.object(
        cull.settings, "APP_HOST", "self"
    ), patch.object(cull, "cull_partitions") as partitions:
        assert cull.main() == 2

    partitions.assert_not_called()
