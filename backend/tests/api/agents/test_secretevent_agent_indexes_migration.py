"""Migration 0156 indexes each Agent column of the secret log where it is set.
On a large secret log the three builds take hours, so a run that stopped can be
run again: it keeps each index already built and rebuilds one left unfinished.
It builds nothing while another session is building an index on the table."""

import importlib
import re
import threading
import time
from unittest.mock import MagicMock

import pytest
from django.db import connection, migrations
from django.db.migrations.executor import MigrationExecutor

from api.models import (
    Agent,
    App,
    CustomUser,
    Environment,
    Organisation,
    OrganisationMember,
    Role,
    Secret,
    SecretEvent,
)
from api.utils.agents import create_agent_with_default_workflow, mint_agent_token

migration = importlib.import_module("api.migrations.0156_secretevent_agent_indexes")

# Model field and index name of each Agent column's index.
AGENT_INDEXES = [
    ("agent", "secret_event_agent_idx"),
    ("agent_token", "secret_event_agent_token_idx"),
    ("agent_workflow", "secret_event_workflow_idx"),
]
NAMES = [name for _, name in AGENT_INDEXES]

MISSING = None


def _valid(field):
    """What a lookup finds for a built index: on the secret log, valid, its
    column and its condition."""
    return (True, True, f"{field}_id", f"({field}_id IS NOT NULL)")


def _unfinished(field):
    return (True, False, f"{field}_id", f"({field}_id IS NOT NULL)")


def _schema_editor(found, building=False):
    """`found` maps an index name to what each lookup of it finds, in order."""
    schema_editor = MagicMock()
    cursor = schema_editor.connection.cursor.return_value.__enter__.return_value
    asked = []
    cursor.execute.side_effect = lambda sql, params=None: asked.append((sql, params))

    def fetchone():
        sql, params = asked[-1]
        if sql == migration.SCHEMA:
            return ("public",)
        if sql == migration.BUILDING:
            return (building,)
        return found[params[1]].pop(0)

    cursor.fetchone.side_effect = fetchone
    schema_editor.quote_name.side_effect = lambda name: f'"{name}"'
    return schema_editor


def _executed(schema_editor):
    return [call.args[0] for call in schema_editor.execute.call_args_list]


def _create(field, name):
    return (
        f'CREATE INDEX CONCURRENTLY IF NOT EXISTS "{name}" '
        f'ON "api_secretevent" ("{field}_id") WHERE "{field}_id" IS NOT NULL'
    )


def _built():
    return {name: [_valid(field)] for field, name in AGENT_INDEXES}


def test_builds_each_index_concurrently_over_the_rows_where_its_column_is_set():
    schema_editor = _schema_editor(
        {name: [MISSING, _valid(field)] for field, name in AGENT_INDEXES}
    )

    migration.build_agent_indexes(None, schema_editor)

    assert _executed(schema_editor) == [_create(*index) for index in AGENT_INDEXES]


def test_a_second_run_builds_nothing():
    schema_editor = _schema_editor(_built())

    migration.build_agent_indexes(None, schema_editor)

    assert _executed(schema_editor) == []


def test_a_run_that_stopped_is_picked_up_where_it_stopped():
    agent, token, workflow = NAMES
    schema_editor = _schema_editor(
        {
            agent: [_valid("agent")],
            token: [_unfinished("agent_token"), _valid("agent_token")],
            workflow: [MISSING, _valid("agent_workflow")],
        }
    )

    migration.build_agent_indexes(None, schema_editor)

    assert _executed(schema_editor) == [
        f'DROP INDEX CONCURRENTLY IF EXISTS "public"."{token}"',
        _create("agent_token", token),
        _create("agent_workflow", workflow),
    ]


@pytest.mark.parametrize("left", [MISSING, _unfinished("agent_token")])
def test_builds_and_drops_nothing_while_another_session_builds_on_the_table(left):
    found = _built()
    found["secret_event_agent_token_idx"] = [left]
    schema_editor = _schema_editor(found, building=True)

    with pytest.raises(RuntimeError, match="Another session is building"):
        migration.build_agent_indexes(None, schema_editor)

    assert _executed(schema_editor) == []


def test_a_built_index_that_is_not_the_one_this_migration_builds_stops_the_run():
    found = _built()
    # On the right column, over every row: no condition.
    found["secret_event_agent_idx"] = [(True, True, "agent_id", None)]
    schema_editor = _schema_editor(found)

    with pytest.raises(RuntimeError, match="is not the index this migration builds"):
        migration.build_agent_indexes(None, schema_editor)

    assert _executed(schema_editor) == []


@pytest.mark.parametrize("other", [(False, True, "x", None), (None, None, None, None)])
def test_a_name_held_by_something_else_stops_the_run(other):
    found = _built()
    found["secret_event_agent_idx"] = [other]
    schema_editor = _schema_editor(found)

    with pytest.raises(RuntimeError, match="is the name of something else"):
        migration.build_agent_indexes(None, schema_editor)

    assert _executed(schema_editor) == []


def test_a_build_that_leaves_no_valid_index_fails_the_run():
    schema_editor = _schema_editor({NAMES[0]: [MISSING, _unfinished("agent")]})

    with pytest.raises(RuntimeError, match="was not built"):
        migration.build_agent_indexes(None, schema_editor)


def test_the_migration_runs_outside_a_transaction_and_declares_the_models_indexes():
    assert migration.Migration.atomic is False
    state, build = migration.Migration.operations
    assert isinstance(state, migrations.SeparateDatabaseAndState)
    assert state.database_operations == []
    assert isinstance(build, migrations.RunPython)
    assert build.code is migration.build_agent_indexes
    assert build.reverse_code is migration.drop_agent_indexes
    declared = {index.name: index for index in SecretEvent._meta.indexes}
    assert [op.index for op in state.state_operations] == [
        declared[name] for name in NAMES
    ]
    assert list(migration.AGENT_INDEXES.items()) == [
        (name, f"{field}_id") for field, name in AGENT_INDEXES
    ]


def _index_definitions():
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT indexname, indexdef FROM pg_indexes "
            "WHERE tablename = 'api_secretevent'"
        )
        return dict(cursor.fetchall())


@pytest.mark.django_db
def test_the_agent_indexes_hold_only_rows_where_the_column_is_set():
    definitions = _index_definitions()

    for field, index_name in AGENT_INDEXES:
        assert definitions[index_name].endswith(
            f"USING btree ({field}_id) WHERE ({field}_id IS NOT NULL)"
        )


def _agent_secret_log(rows):
    """A secret log of ``rows`` events with no Agent and a few from one Agent
    token, with fresh planner statistics."""

    organisation = Organisation.objects.create(
        name="Secret log indexes", identity_key="00" * 32
    )
    actions = ["create", "read", "update", "delete"]
    role = Role.objects.create(
        organisation=organisation,
        name="Secret log indexes",
        permissions={
            "permissions": {"Agents": actions},
            "agent_permissions": {
                "AgentWorkflows": actions,
                "AgentSessions": actions,
                "AgentTokens": actions,
            },
        },
    )
    user = CustomUser.objects.create_user(
        username="secret-log-indexes", email="secret-log-indexes@example.com"
    )
    member = OrganisationMember.objects.create(
        organisation=organisation, user=user, role=role
    )
    agent, workflow = create_agent_with_default_workflow(
        organisation=organisation,
        name="Indexed agent",
        harness_type=Agent.CODEX,
        created_by=member,
    )
    token, _, _ = mint_agent_token(
        agent=agent, workflow=workflow, name="laptop", created_by=member
    )
    app = App.objects.create(
        organisation=organisation,
        name="Indexed app",
        identity_key="00" * 32,
        app_token="00" * 32,
        app_seed="00",
        wrapped_key_share="00",
    )
    environment = Environment.objects.create(
        app=app,
        name="Development",
        env_type="dev",
        identity_key="00" * 32,
        wrapped_seed="00",
        wrapped_salt="00",
    )
    secret = Secret.objects.create(
        environment=environment, key="K", key_digest="d", value="v", comment=""
    )
    event = {
        "secret": secret,
        "environment": environment,
        "key": "",
        "key_digest": "",
        "value": "",
        "comment": "",
    }
    by_agent = {"agent": agent, "agent_token": token, "agent_workflow": workflow}
    SecretEvent.objects.bulk_create(
        [SecretEvent(**event) for _ in range(rows)]
        + [SecretEvent(**event, **by_agent) for _ in range(3)],
        batch_size=5000,
    )
    with connection.cursor() as cursor:
        cursor.execute("ANALYZE api_secretevent")
    return by_agent


@pytest.mark.django_db
def test_the_check_made_when_a_row_they_name_is_deleted_uses_the_index():
    by_agent = _agent_secret_log(20000)

    for field, index_name in AGENT_INDEXES:
        with connection.cursor() as cursor:
            cursor.execute("SET LOCAL plan_cache_mode = force_generic_plan")
            # The foreign key's check, as PostgreSQL runs it at the delete's commit.
            cursor.execute(
                f"PREPARE named_{field} (text) AS SELECT 1 FROM ONLY api_secretevent x "
                f"WHERE $1 = {field}_id FOR KEY SHARE OF x"
            )
            cursor.execute(
                f"EXPLAIN EXECUTE named_{field} (%s)", [str(by_agent[field].pk)]
            )
            plan = "\n".join(row[0] for row in cursor.fetchall())
            cursor.execute(f"DEALLOCATE named_{field}")
        assert re.search(rf"Index Scan using {index_name}\b", plan), plan
        assert "Seq Scan" not in plan, plan


def _migrate(target):
    executor = MigrationExecutor(connection)
    if target is None:
        target = executor.loader.graph.leaf_nodes("api")[0]
    executor.migrate([target])


@pytest.mark.django_db(transaction=True)
def test_the_migration_reverses():
    try:
        _migrate(("api", "0155_secretevent_agent_columns"))
        assert not set(NAMES) & set(_index_definitions())

        _migrate(None)
        assert set(NAMES) <= set(_index_definitions())
    finally:
        _migrate(None)


def _indexes():
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT i.relname, x.indexrelid, x.indisvalid FROM pg_index x "
            "JOIN pg_class i ON i.oid = x.indexrelid "
            "WHERE x.indrelid = 'api_secretevent'::regclass AND i.relname = ANY(%s)",
            [NAMES],
        )
        return {name: (oid, valid) for name, oid, valid in cursor.fetchall()}


@pytest.mark.django_db(transaction=True)
def test_an_unfinished_index_is_rebuilt_and_the_built_ones_are_kept():
    unfinished = "secret_event_agent_token_idx"
    before = _indexes()
    with connection.cursor() as cursor:
        cursor.execute("SELECT rolsuper FROM pg_roles WHERE rolname = current_user")
        if not cursor.fetchone()[0]:
            pytest.skip("marking an index invalid takes a superuser")
        # As a concurrent build that stopped leaves it.
        cursor.execute(
            "UPDATE pg_index SET indisvalid = false WHERE indexrelid = %s",
            [before[unfinished][0]],
        )
    try:
        with connection.schema_editor(atomic=False) as schema_editor:
            migration.build_agent_indexes(None, schema_editor)

        after = _indexes()
        assert all(valid for _, valid in after.values())
        assert after[unfinished][0] != before[unfinished][0]
        assert {
            name: oid for name, (oid, _) in after.items() if name != unfinished
        } == {name: oid for name, (oid, _) in before.items() if name != unfinished}
    finally:
        with connection.schema_editor(atomic=False) as schema_editor:
            migration.build_agent_indexes(None, schema_editor)


def _session(autocommit):
    session = connection.copy()
    session.ensure_connection()
    session.set_autocommit(autocommit)
    return session


@pytest.mark.django_db(transaction=True)
def test_a_build_another_session_has_running_is_seen_and_left_alone():
    name = "secret_event_agent_token_idx"
    with connection.schema_editor(atomic=False) as schema_editor:
        schema_editor.execute(f'DROP INDEX CONCURRENTLY "{name}"')
    writer = _session(False)
    # A build waits for every transaction that has the table locked for writes.
    writer.cursor().execute("LOCK TABLE api_secretevent IN ROW EXCLUSIVE MODE")

    def build_in_its_own_session():
        builder = _session(True)
        try:
            builder.cursor().execute(
                f'CREATE INDEX CONCURRENTLY "{name}" ON api_secretevent '
                "(agent_token_id) WHERE agent_token_id IS NOT NULL"
            )
        finally:
            builder.close()

    build = threading.Thread(target=build_in_its_own_session, daemon=True)
    try:
        build.start()
        deadline = time.monotonic() + 15
        while name not in _indexes() and time.monotonic() < deadline:
            time.sleep(0.05)
        waiting = _indexes()[name]
        assert waiting[1] is False

        with connection.schema_editor(atomic=False) as schema_editor:
            with pytest.raises(RuntimeError, match="Another session is building"):
                migration.build_agent_indexes(None, schema_editor)

        assert _indexes()[name] == waiting
    finally:
        writer.rollback()
        build.join(30)
        writer.close()
        with connection.schema_editor(atomic=False) as schema_editor:
            migration.build_agent_indexes(None, schema_editor)
    assert all(valid for _, valid in _indexes().values())
