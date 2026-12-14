"""The secret log's Agent columns are added in a migration of their own. The
table is large and always in use, and adding a column locks it against every
reader and writer until the migration's transaction ends. Alone, that
transaction adds the three columns and looks at no existing row."""

import importlib

import pytest
from django.db import connection, migrations
from django.db.migrations.loader import MigrationLoader
from django.db.models.fields import NOT_PROVIDED

columns = importlib.import_module("api.migrations.0155_secretevent_agent_columns")

COLUMNS = [
    ("agent", "api_agent"),
    ("agent_token", "api_agenttoken"),
    ("agent_workflow", "api_agentworkflow"),
]


def test_the_migration_adds_the_three_columns_and_does_nothing_else():
    operations = columns.Migration.operations

    assert [type(operation) for operation in operations] == [migrations.AddField] * 3
    assert [(operation.model_name, operation.name) for operation in operations] == [
        ("secretevent", name) for name, _ in COLUMNS
    ]
    assert columns.Migration.atomic is True


def test_each_column_can_be_empty_and_has_no_default():
    # A default, or a column that must be set, has every row visited under the lock.
    for operation in columns.Migration.operations:
        assert operation.field.null is True
        assert operation.field.default is NOT_PROVIDED
        assert operation.field.db_default is NOT_PROVIDED


def _statements(name):
    loader = MigrationLoader(connection)
    migration = loader.graph.nodes[("api", name)]
    return [
        line
        for line in loader.collect_sql([(migration, False)])
        if line.strip() and not line.startswith("--")
    ]


@pytest.mark.django_db
def test_the_migration_that_creates_the_agent_tables_leaves_the_secret_log_alone():
    # A foreign key to the secret log would lock it against writes as well.
    statements = _statements("0152_agents")

    assert [line for line in statements if "api_secretevent" in line] == []


@pytest.mark.django_db
def test_each_column_carries_its_foreign_key_inline():
    # Declared with the column, the foreign key is not checked against existing rows.
    statements = _statements("0155_secretevent_agent_columns")

    assert len(statements) == 3
    for statement, (name, table) in zip(statements, COLUMNS):
        assert statement.startswith(
            f'ALTER TABLE "api_secretevent" ADD COLUMN "{name}_id" '
        )
        assert f'REFERENCES "{table}"' in statement
        assert "DEFAULT" not in statement and "NOT NULL" not in statement
