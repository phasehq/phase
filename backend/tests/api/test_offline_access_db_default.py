"""A backend from before `offline_access` writes tokens without the column. It
can still run against the migrated schema during a rolling deploy or after a
code-only rollback, so the column has a default in the database itself."""

import importlib
from uuid import uuid4

import pytest
from django.db import connection, migrations
from django.db.migrations.loader import MigrationLoader

from api.models import ServiceAccount, ServiceAccountToken, UserToken
from tests.webauth_fixtures import make_member

MIGRATION = "0157_device_pins_and_offline_access"
migration = importlib.import_module(f"api.migrations.{MIGRATION}")


@pytest.mark.parametrize("model", [UserToken, ServiceAccountToken])
def test_offline_access_defaults_to_true_in_the_database(model):
    field = model._meta.get_field("offline_access")

    assert field.default is True
    assert field.db_default is True


def test_the_migration_adds_offline_access_with_a_database_default():
    operations = [
        op
        for op in migration.Migration.operations
        if getattr(op, "name", None) == "offline_access"
    ]

    assert [type(operation) for operation in operations] == [migrations.AddField] * 2
    assert sorted(op.model_name for op in operations) == [
        "serviceaccounttoken",
        "usertoken",
    ]
    for operation in operations:
        assert operation.field.default is True
        assert operation.field.db_default is True


@pytest.mark.django_db
def test_the_columns_keep_their_database_default():
    # A constant default needs no table rewrite, and it is never dropped afterwards.
    loader = MigrationLoader(connection)
    node = loader.graph.nodes[("api", MIGRATION)]
    statements = [
        line
        for line in loader.collect_sql([(node, False)])
        if '"offline_access"' in line and not line.startswith("--")
    ]

    assert statements == [
        'ALTER TABLE "api_serviceaccounttoken" ADD COLUMN "offline_access" boolean DEFAULT true NOT NULL;',
        'ALTER TABLE "api_usertoken" ADD COLUMN "offline_access" boolean DEFAULT true NOT NULL;',
    ]


def _insert_without_offline_access(table, **columns):
    columns = {
        "id": str(uuid4()),
        "name": "written by an older backend",
        "identity_key": "aa" * 32,
        "token": "bb" * 32,
        "wrapped_key_share": "cc" * 32,
        **columns,
    }
    names = ", ".join(f'"{name}"' for name in columns)
    values = ", ".join(["%s"] * len(columns))
    with connection.cursor() as cursor:
        cursor.execute(
            f'INSERT INTO "{table}" ({names}, "updated_at") VALUES ({values}, now())',
            list(columns.values()),
        )
    return columns["id"]


@pytest.mark.django_db
def test_a_personal_token_written_without_the_column_keeps_offline_access():
    member = make_member("old-pat").member

    token_id = _insert_without_offline_access("api_usertoken", user_id=member.id)

    assert UserToken.objects.get(id=token_id).offline_access is True


@pytest.mark.django_db
def test_a_service_account_token_written_without_the_column_keeps_offline_access():
    organisation = make_member("old-sa").organisation
    service_account = ServiceAccount.objects.create(
        name="Old backend SA", organisation=organisation, identity_key="dd" * 32
    )

    token_id = _insert_without_offline_access(
        "api_serviceaccounttoken", service_account_id=service_account.id
    )

    assert ServiceAccountToken.objects.get(id=token_id).offline_access is True
