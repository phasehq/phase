#!/usr/bin/env python3
"""
Cloud-only operational script: cull secret read logs per plan tier.

  Free orgs   →  retain 24 hours (1 day)
  Pro orgs    →  retain 90 days
  Enterprise  →  skipped, unless --enterprise-retain-days is given

One run culls both stores of reads with the same retention. First the read
log's expired partitions are dropped, which takes seconds; before a partition
is dropped, the reads of organisations now on a plan with longer retention
are moved to that plan's. Then SecretEvent READ rows are deleted per
organisation, in batches. With --org-id, or with SECRET_READ_LOG_PARTITIONING
off, no partition is dropped and the read log's rows are deleted per
organisation too.

A read in the read log is kept for the longer of two retentions: that of the
plan it was logged under, and that of the plan its organisation is on now.
SecretEvent rows record no plan, and go by the organisation's plan now.

The read log always keeps its current and previous windows, whatever the
retention.

One --apply run deletes rows at a time. A second one still drops expired
partitions, leaves the rows to the first, and exits with code 3.

The locks that keep runs apart, and the lock timeout of a drop, belong to the
database session: connect directly, or through a pooler in session mode.

Usage (run from /app inside the container):
    python ee/scripts/cull_log_retention.py                  # discover only
    python ee/scripts/cull_log_retention.py --count          # discover + count rows
    python ee/scripts/cull_log_retention.py --apply          # execute the purge
    python ee/scripts/cull_log_retention.py --plan free --apply
    python ee/scripts/cull_log_retention.py --org-id <uuid> --apply

Refuses to run when APP_HOST != "cloud" unless --force is given.
"""
import argparse
import io
import json
import os
import re
import sys
import time

# Bootstrap Django when invoked as a plain script.
_HERE = os.path.dirname(os.path.abspath(__file__))
_BACKEND = os.path.dirname(os.path.dirname(_HERE))
sys.path.insert(0, _BACKEND)
os.environ.setdefault("DJANGO_SETTINGS_MODULE", "backend.settings")

import django  # noqa: E402

django.setup()

from django.conf import settings  # noqa: E402
from django.core.management import call_command  # noqa: E402
from django.db import connection  # noqa: E402
from django.utils import timezone  # noqa: E402
from datetime import datetime, timedelta  # noqa: E402

from api.models import Environment, Organisation, SecretEvent  # noqa: E402
from api.utils.partitions import (  # noqa: E402
    RETENTION_CLASSES,
    SECRET_READ_EVENTS,
    SECRET_READ_SETS,
    Leaf,
    detached_leaves,
    reattach_leaf,
    window,
    window_kind,
    drop_detached_leaf,
    drop_leaf,
    LEAF_DROP_LOCK_ID,
    ROW_PURGE_LOCK_ID,
    is_expired,
    leaves,
    release_run_lock,
    try_run_lock,
)
from api.utils.secret_read_log import (  # noqa: E402
    delete_environment_read_logs,
    kept_days,
    rescue_upgraded_reads,
    upgraded_reads,
)


PLAN_LABEL = {
    Organisation.FREE_PLAN: "Free",
    Organisation.PRO_PLAN: "Pro",
    Organisation.ENTERPRISE_PLAN: "Enterprise",
}

# For the scheduler's wrapper: not a failure, a run that left the rows to
# one already deleting them
EXIT_ALREADY_RUNNING = 3

PLANS = {
    "free": [Organisation.FREE_PLAN],
    "pro": [Organisation.PRO_PLAN],
    "enterprise": [Organisation.ENTERPRISE_PLAN],
    "both": [Organisation.FREE_PLAN, Organisation.PRO_PLAN],
    "all": [
        Organisation.FREE_PLAN,
        Organisation.PRO_PLAN,
        Organisation.ENTERPRISE_PLAN,
    ],
}


def _days(value):
    days = int(value)
    if days < 0:
        raise argparse.ArgumentTypeError("can't be negative")
    return days


def build_arg_parser():
    p = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    p.add_argument(
        "--apply",
        action="store_true",
        help="Actually run the purge. Without this, the script only reports.",
    )
    sizing = p.add_mutually_exclusive_group()
    sizing.add_argument(
        "--count",
        action="store_true",
        help="Show exact READ-event row count per org (COUNT(*) via index — "
        "accurate, can take minutes on prod-scale data).",
    )
    sizing.add_argument(
        "--estimate",
        action="store_true",
        help="Show planner-estimated row count per org (EXPLAIN-based — "
        "instant, accuracy depends on how recent ANALYZE was).",
    )
    p.add_argument(
        "--plan",
        choices=list(PLANS),
        default="all",
        help="Limit to one plan tier, or to free and pro with 'both' "
        "(default: all). Enterprise is only ever culled when "
        "--enterprise-retain-days is given.",
    )
    p.add_argument(
        "--org-id",
        help="Limit to a single org id (useful for spot runs).",
    )
    p.add_argument(
        "--free-retain-days",
        type=_days,
        default=1,
        help="Retention for Free orgs in days (default: 1).",
    )
    p.add_argument(
        "--pro-retain-days",
        type=_days,
        default=90,
        help="Retention for Pro orgs in days (default: 90).",
    )
    p.add_argument(
        "--enterprise-retain-days",
        type=_days,
        default=None,
        help="Retention for Enterprise orgs in days. Without it, Enterprise "
        "orgs and partitions are skipped.",
    )
    p.add_argument(
        "--batch-size",
        type=int,
        default=10_000,
        help="Forwarded to purge_app_logs --batch-size (default: 10000).",
    )
    p.add_argument(
        "--sleep-ms",
        type=int,
        default=500,
        help="Forwarded to purge_app_logs --sleep-ms (default: 500).",
    )
    p.add_argument(
        "--force",
        action="store_true",
        help="Allow running when APP_HOST != 'cloud'.",
    )
    return p


def retain_days(args):
    """Days kept per plan. None is forever."""
    return {
        Organisation.FREE_PLAN: args.free_retain_days,
        Organisation.PRO_PLAN: args.pro_retain_days,
        Organisation.ENTERPRISE_PLAN: args.enterprise_retain_days,
    }


def selected_plans(args):
    """The plans --plan names that have a retention."""
    retain = retain_days(args)
    return [plan for plan in PLANS[args.plan] if retain[plan] is not None]


def drops_partitions(args):
    """Whether this run culls the read log by dropping partitions. If not,
    its rows are deleted per organisation, as SecretEvent's are."""
    return not args.org_id and settings.SECRET_READ_LOG_PARTITIONING


def select_orgs(args):
    qs = Organisation.objects.filter(plan__in=selected_plans(args))
    if args.org_id:
        qs = qs.filter(id=args.org_id)
    return list(qs.order_by("plan", "created_at"))


def retention_for(org, args):
    return retain_days(args).get(org.plan)


def _rows_for_org(org, cutoff):
    return SecretEvent.objects.filter(
        environment__app__organisation=org,
        event_type=SecretEvent.READ,
        timestamp__lte=cutoff,
    )


def count_rows(org, cutoff):
    """Exact COUNT(*) — uses (environment_id, -timestamp) index; slow on big orgs."""
    return _rows_for_org(org, cutoff).count()


def estimate_rows(org, cutoff):
    """Planner row estimate via EXPLAIN — instant, accuracy depends on ANALYZE freshness."""
    plan = json.loads(_rows_for_org(org, cutoff).explain(format="json"))
    return int(plan[0]["Plan"]["Plan Rows"])


def report(orgs, args):
    print(f"Discovery — {len(orgs)} org(s) match (plan={args.plan})")
    header = f"  {'plan':<5}  {'org_id':<36}  {'name':<30}  {'apps':>4}  retain"
    if args.count:
        header += f"  {'rows_to_purge':>14}"
    elif args.estimate:
        header += f"  {'rows_estimated':>14}"
    print(header)
    print("  " + "-" * (len(header) - 2))
    total_apps = 0
    total_rows = 0
    for org in orgs:
        retain = retention_for(org, args)
        if retain is None:
            continue
        apps = list(org.apps.all())
        total_apps += len(apps)
        line = (
            f"  {PLAN_LABEL[org.plan]:<5}  {org.id:<36}  "
            f"{org.name[:30]:<30}  {len(apps):>4}  {retain}d"
        )
        if args.count or args.estimate:
            cutoff = timezone.now() - timedelta(days=retain)
            n = count_rows(org, cutoff) if args.count else estimate_rows(org, cutoff)
            total_rows += n
            line += f"  {n:>14,}"
        print(line)
    print(f"\n  Total apps: {total_apps}")
    if args.count:
        print(f"  Total rows that would be purged: {total_rows:,}")
    elif args.estimate:
        print(
            f"  Total rows estimated: ~{total_rows:,} (planner estimate, ±20% typical)"
        )


def apply_purge(orgs, args):
    grand_start = time.monotonic()
    failures = []
    grand_total_rows = 0
    for i, org in enumerate(orgs, 1):
        retain = retention_for(org, args)
        if retain is None:
            continue
        label = PLAN_LABEL[org.plan]
        print(
            f"\n=== [{i}/{len(orgs)}] {label} org '{org.name}' "
            f"(id={org.id}, retain={retain}d) ===",
            flush=True,
        )
        captured = io.StringIO()
        try:
            call_command(
                "purge_app_logs",
                org.name,
                retain=retain,
                batch_size=args.batch_size,
                sleep_ms=args.sleep_ms,
                # Trimmed below, by the plan each read was logged under too
                skip_read_log=True,
                stdout=captured,
            )
            output = captured.getvalue()
            sys.stdout.write(output)
            sys.stdout.flush()
            m = re.search(r"Log deletion completed:\s+(\d+)\s+rows", output)
            if m:
                grand_total_rows += int(m.group(1))
            if not drops_partitions(args):
                print(f"  Read log: deleted {trim_read_log(org, args):,} fetches")
        except Exception as e:
            sys.stdout.write(captured.getvalue())
            sys.stdout.flush()
            print(f"  FAILED: {type(e).__name__}: {e}", file=sys.stderr, flush=True)
            failures.append((org.id, org.name, repr(e)))
            continue

    elapsed = time.monotonic() - grand_start
    print(
        f"\nCompleted {len(orgs) - len(failures)}/{len(orgs)} orgs "
        f"in {elapsed:.1f}s ({elapsed/60:.1f} min)"
    )
    print(f"Total rows deleted: {grand_total_rows:,}")
    if failures:
        print(f"Failures ({len(failures)}):")
        for org_id, name, err in failures:
            print(f"  - {org_id}  {name!r}: {err}")


def trim_read_log(org, args):
    """Delete the organisation's read-log rows that neither the plan they
    were logged under nor its plan now still keeps. For runs that drop no
    partitions. Returns the number of fetches deleted."""
    now = timezone.now()
    deleted = 0
    environments = Environment.objects.filter(app__organisation=org)
    for environment_id in environments.values_list("id", flat=True):
        for retention_class in RETENTION_CLASSES:
            days = kept_days(retention_class, org.plan, retain_days(args))
            if days is None:
                continue
            fetches, _ = delete_environment_read_logs(
                str(environment_id),
                before=now - timedelta(days=days),
                retention_class=retention_class,
                batch_size=args.batch_size,
                sleep_ms=args.sleep_ms,
            )
            deleted += fetches
    return deleted


def expired_partitions(args, now):
    """The read log's expired partitions as (event leaf, set leaf) pairs per
    window. Either may be None, after an interrupted run."""
    retain = {plan: retain_days(args)[plan] for plan in selected_plans(args)}

    def expired(table):
        return {
            leaf.window: leaf
            for leaf in leaves(table)
            if leaf.detach_pending or is_expired(leaf, now, retain)
        }

    events, sets = expired(SECRET_READ_EVENTS), expired(SECRET_READ_SETS)
    return [
        (events.get(window), sets.get(window))
        for window in sorted(set(events) | set(sets))
    ]


def _size(leaf):
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT greatest(reltuples, 0)::bigint, pg_total_relation_size(oid) "
            "FROM pg_class WHERE relname = %s AND pg_table_is_visible(oid)",
            [leaf.name],
        )
        return cursor.fetchone() or (0, 0)


def _upgraded(event_leaf, args):
    if event_leaf is None:
        return {}
    return upgraded_reads(event_leaf, retain_days(args))


def leftover_leaves(args, now):
    """Detached partitions of the selected plans, as (expired, kept). An
    interrupted run leaves one it detached and did not drop, which is past
    its retention. One that is not was detached by hand, and is kept."""
    retain = {plan: retain_days(args)[plan] for plan in PLANS[args.plan]}
    expired, kept = [], []
    for table in (SECRET_READ_EVENTS, SECRET_READ_SETS):
        for name in detached_leaves(table):
            plan = name[len(table.name) + 1 :][:2].upper()
            if plan not in retain:
                continue
            # Its bounds went with the detach: those of its plan's window
            day = datetime.strptime(name[-8:], "%Y%m%d").date()
            leaf = Leaf(table, plan, name, *window(window_kind(plan), day))
            (expired if is_expired(leaf, now, retain) else kept).append(name)
    return expired, kept


def report_partitions(pairs, leftovers, args, kept=()):
    print(f"\nRead log — {len(pairs)} expired partition window(s)")
    for name in leftovers:
        print(f"  {name}  (detached by an earlier run, not dropped)")
    for name in kept:
        print(f"  {name}  (detached, not past its retention: left alone)")
    for event_leaf, set_leaf in pairs:
        for leaf in (event_leaf, set_leaf):
            if leaf is None:
                continue
            rows, size = _size(leaf)
            print(
                f"  {PLAN_LABEL[leaf.retention_class]:<10}  {leaf.name:<40}  "
                f"{leaf.start} to {leaf.end}  ~{rows:,} rows  "
                f"{size / 1024**2:,.1f} MB"
                + ("  (detach pending)" if leaf.detach_pending else "")
            )
        try:
            upgraded = _upgraded(event_leaf, args)
        except Exception as e:
            print(f"    Could not read {event_leaf.name}: {type(e).__name__}: {e}")
            continue
        for plan, environments in upgraded.items():
            print(
                f"    {sum(environments.values()):,} read(s) of "
                f"{len(environments)} environment(s) now on {PLAN_LABEL[plan]} "
                "would be moved there first"
            )


def drop_partitions(pairs, leftovers, args):
    """Returns False if any partition could not be dropped."""
    dropped, failures = 0, []
    # Class tables with a detach that did not finish. One takes a single
    # pending detach at a time, so its other leaves wait for the next run.
    blocked = {}
    now = timezone.now()
    retain = {plan: retain_days(args)[plan] for plan in selected_plans(args)}

    def begun_under_other_flags(leaf):
        """A detach an earlier run began, of a leaf this run would keep."""
        return leaf.detach_pending and not is_expired(leaf, now, retain)

    def failed(name, error):
        print(
            f"  FAILED on {name}: {type(error).__name__}: {error}",
            file=sys.stderr,
            flush=True,
        )
        failures.append(name)

    for name in leftovers:
        try:
            drop_detached_leaf(name)
            dropped += 1
            print(f"  Dropped {name}", flush=True)
        except Exception as e:
            failed(name, e)
    # A detach an earlier run left pending is finished before any other
    pending_first = sorted(
        pairs,
        key=lambda pair: not any(leaf and leaf.detach_pending for leaf in pair),
    )
    for event_leaf, set_leaf in pending_first:
        first = event_leaf or set_leaf
        if first.parent in blocked:
            blocked[first.parent] += 1
            failures.append(first.name)
            continue
        try:
            staying = event_leaf is None or begun_under_other_flags(event_leaf)
            upgraded = {} if staying else _upgraded(event_leaf, args)
            if upgraded:
                moved = rescue_upgraded_reads(event_leaf, upgraded, retain_days(args))
                print(
                    f"  Moved {moved:,} read(s) out of {event_leaf.name} to "
                    f"{', '.join(PLAN_LABEL[plan] for plan in upgraded)}",
                    flush=True,
                )
            # Events before the sets they point at
            for leaf in (event_leaf, set_leaf):
                if leaf is None:
                    continue
                if leaf.parent in blocked:
                    blocked[leaf.parent] += 1
                    failures.append(leaf.name)
                    break
                try:
                    if begun_under_other_flags(leaf):
                        reattach_leaf(leaf)
                        print(
                            f"  Attached {leaf.name} again: its detach was "
                            "begun under a shorter retention",
                            flush=True,
                        )
                        continue
                    drop_leaf(leaf)
                except Exception:
                    blocked[leaf.parent] = 0
                    raise
                dropped += 1
                print(f"  Dropped {leaf.name}", flush=True)
        except Exception as e:
            failed((event_leaf or set_leaf).name, e)
    for parent, skipped in blocked.items():
        if skipped:
            print(
                f"  Left {skipped} more partition(s) of {parent} for the next "
                "run: its detach above has to finish first",
                file=sys.stderr,
                flush=True,
            )
    print(f"\nDropped {dropped} read log partition(s)")
    if failures:
        print(f"Failures ({len(failures)}): {', '.join(failures)}")
    return not failures


def cull_partitions(args):
    """Returns False if any partition could not be dropped."""
    if args.org_id:
        print("\nRead log partitions are not culled with --org-id.")
        return True
    if not settings.SECRET_READ_LOG_PARTITIONING:
        print("\nSECRET_READ_LOG_PARTITIONING is off: no partitions are dropped.")
        return True
    if args.apply and not try_run_lock(LEAF_DROP_LOCK_ID):
        print("\nAnother run is dropping read log partitions; this one doesn't.")
        return True
    try:
        now = timezone.now()
        pairs = expired_partitions(args, now)
        leftovers, kept = leftover_leaves(args, now)
        report_partitions(pairs, leftovers, args, kept)
        if args.apply and (pairs or leftovers):
            print()
            return drop_partitions(pairs, leftovers, args)
        return True
    finally:
        if args.apply:
            release_run_lock(LEAF_DROP_LOCK_ID)


def purge_rows(orgs, args):
    """Returns False if another run is deleting rows, leaving them to it."""
    if not try_run_lock(ROW_PURGE_LOCK_ID):
        print(
            "\nAnother purge run is still deleting rows; this one leaves them to it.",
            file=sys.stderr,
        )
        return False
    try:
        apply_purge(orgs, args)
        return True
    finally:
        release_run_lock(ROW_PURGE_LOCK_ID)


def cull(args):
    """The run's exit code."""
    # Partitions first: dropping them is quick, and must not wait for the
    # row deletes, which are throttled and can run for hours
    try:
        dropped_all = cull_partitions(args)
    except Exception as e:
        # The row deletes below don't depend on it
        print(
            f"\nFAILED to cull read log partitions: {type(e).__name__}: {e}",
            file=sys.stderr,
            flush=True,
        )
        dropped_all = False

    purged = True
    orgs = select_orgs(args)
    if not orgs:
        print("\nNo orgs match the filter.")
    else:
        print()
        report(orgs, args)
        if args.apply:
            print()
            purged = purge_rows(orgs, args)
    if not dropped_all:
        return 1
    return 0 if purged else EXIT_ALREADY_RUNNING


def main():
    args = build_arg_parser().parse_args()

    if settings.APP_HOST != "cloud" and not args.force:
        print(
            f"Refusing to run: APP_HOST={settings.APP_HOST!r}, expected 'cloud'. "
            f"Use --force to override (intentionally inconvenient — this script "
            f"is for cloud SaaS only).",
            file=sys.stderr,
        )
        return 2

    code = cull(args)
    if not args.apply:
        print("\nReport-only run. Pass --apply to execute the purge.")
    return code


if __name__ == "__main__":
    sys.exit(main())
