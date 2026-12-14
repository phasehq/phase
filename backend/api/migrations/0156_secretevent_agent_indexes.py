from django.db import migrations, models

# Index and column of each Agent column of the secret log. Each index holds
# only the rows where its column is set.
AGENT_INDEXES = {
    "secret_event_agent_idx": "agent_id",
    "secret_event_agent_token_idx": "agent_token_id",
    "secret_event_workflow_idx": "agent_workflow_id",
}

# The schema the secret log is in
SCHEMA = """
    SELECT n.nspname
    FROM pg_class t
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE t.oid = 'api_secretevent'::regclass
"""

# What holds a name in that schema: whether it is an index on the secret log,
# whether queries can use it, its only column and its condition
INDEX = """
    SELECT x.indrelid = 'api_secretevent'::regclass,
           x.indisvalid,
           (SELECT a.attname FROM pg_attribute a
            WHERE a.attrelid = x.indrelid AND a.attnum = x.indkey[0]
              AND x.indnatts = 1),
           pg_get_expr(x.indpred, x.indrelid)
    FROM pg_class i
    JOIN pg_namespace n ON n.oid = i.relnamespace
    LEFT JOIN pg_index x ON x.indexrelid = i.oid
    WHERE n.nspname = %s AND i.relname = %s
"""

# Whether another session is building an index on the secret log. By its lock
# on the table: other roles see that, and not which index a build is of.
BUILDING = """
    SELECT EXISTS (
        SELECT 1
        FROM pg_stat_progress_create_index p
        JOIN pg_locks l ON l.pid = p.pid
        WHERE p.pid <> pg_backend_pid()
          AND l.locktype = 'relation' AND l.granted
          AND l.mode = 'ShareUpdateExclusiveLock'
          AND l.relation = 'api_secretevent'::regclass
          AND l.database = (SELECT oid FROM pg_database
                            WHERE datname = current_database())
    )
"""


def _one(schema_editor, sql, params=None):
    with schema_editor.connection.cursor() as cursor:
        cursor.execute(sql, params)
        return cursor.fetchone()


def build_agent_indexes(apps, schema_editor):
    quote = schema_editor.quote_name
    (schema,) = _one(schema_editor, SCHEMA)
    for name, column in AGENT_INDEXES.items():
        found = _one(schema_editor, INDEX, [schema, name])
        if found:
            on_secret_log, valid, indexed, condition = found
            if not on_secret_log:
                raise RuntimeError(
                    f"{name} is the name of something else in this database. "
                    "Rename that, then run migrate again."
                )
            if valid and (indexed, condition) != (column, f"({column} IS NOT NULL)"):
                raise RuntimeError(
                    f"{name} is not the index this migration builds. "
                    "Drop it, then run migrate again."
                )
            if valid:
                print(f"\n  Keeping {name}: already built", end="", flush=True)
                continue
        # A build that had to wait behind this one would be stopped at its end
        if _one(schema_editor, BUILDING)[0]:
            raise RuntimeError(
                "Another session is building an index on the secret log. "
                "Run migrate again once that build has finished."
            )
        if found:
            # Left by a build that stopped: never read, and it holds the name
            print(f"\n  Dropping the unfinished {name}", end="", flush=True)
            schema_editor.execute(
                f"DROP INDEX CONCURRENTLY IF EXISTS {quote(schema)}.{quote(name)}"
            )
        print(f"\n  Building {name}", end="", flush=True)
        # Reads the table twice, and waits for open transactions rather than
        # blocking the table's writes
        schema_editor.execute(
            f"CREATE INDEX CONCURRENTLY IF NOT EXISTS {quote(name)} "
            f"ON {quote('api_secretevent')} ({quote(column)}) "
            f"WHERE {quote(column)} IS NOT NULL"
        )
        built = _one(schema_editor, INDEX, [schema, name])
        if not (built and built[0] and built[1]):
            raise RuntimeError(f"{name} was not built. Run migrate again.")


def drop_agent_indexes(apps, schema_editor):
    quote = schema_editor.quote_name
    (schema,) = _one(schema_editor, SCHEMA)
    for name in AGENT_INDEXES:
        schema_editor.execute(
            f"DROP INDEX CONCURRENTLY IF EXISTS {quote(schema)}.{quote(name)}"
        )


class Migration(migrations.Migration):
    # CONCURRENTLY can't run in a transaction. A run that stopped is safe to
    # repeat: it keeps each index already built and rebuilds one left unfinished.
    atomic = False

    dependencies = [
        ("api", "0155_secretevent_agent_columns"),
    ]

    operations = [
        # State only: the builds below are what touches the database.
        migrations.SeparateDatabaseAndState(
            state_operations=[
                migrations.AddIndex(
                    model_name="secretevent",
                    index=models.Index(
                        condition=models.Q(("agent__isnull", False)),
                        fields=["agent"],
                        name="secret_event_agent_idx",
                    ),
                ),
                migrations.AddIndex(
                    model_name="secretevent",
                    index=models.Index(
                        condition=models.Q(("agent_token__isnull", False)),
                        fields=["agent_token"],
                        name="secret_event_agent_token_idx",
                    ),
                ),
                migrations.AddIndex(
                    model_name="secretevent",
                    index=models.Index(
                        condition=models.Q(("agent_workflow__isnull", False)),
                        fields=["agent_workflow"],
                        name="secret_event_workflow_idx",
                    ),
                ),
            ],
        ),
        migrations.RunPython(build_agent_indexes, drop_agent_indexes),
    ]
