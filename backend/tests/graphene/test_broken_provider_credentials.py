"""One credential can't take the credentials page away from an organisation.

One of a provider that Phase doesn't support, or whose values can't be read,
is still listed and can be opened in the Console, so that someone can delete it.
"""

from collections import Counter
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from django.utils import timezone

from api.models import Organisation, ProviderCredentials
from api.utils.crypto import encrypt_asymmetric, random_key_pair
from backend.schema import schema

SERVER_KEYS, OTHER_KEYS = random_key_pair(), random_key_pair()

# The Console's queries for the page and for the dialog of one credential
SUMMARY = "id name purpose revision createdAt updatedAt syncCount agentConnectionCount"
LIST = """{ savedCredentials(orgId: "org") { %s provider { id name } } }""" % SUMMARY
DETAIL = """{ providerCredential(credentialId: "id") {
  id name purpose revision credentials sealedCredentials syncCount agentConnectionCount
  provider {
    id name expectedCredentials optionalCredentials nonSensitiveCredentials
    endpointCredentials
  }
} }"""


def _seal(value, keys=SERVER_KEYS):
    return encrypt_asymmetric(value, keys[0].hex())


def _row(name, provider="aws", credentials=None):
    return ProviderCredentials(
        name=name,
        organisation=Organisation(id="org"),
        provider=provider,
        credentials=credentials,
        updated_at=timezone.now(),
    )


def _run(query, field, stored):
    """Run one of the queries with these rows stored."""
    root_field = schema.graphql_schema.query_type.fields[field]
    keys = "api.utils.syncing.auth.get_server_keypair"
    with patch.object(root_field, "resolve", return_value=stored), patch(
        "backend.graphene.types.user_has_credential_permission", return_value=True
    ), patch(keys, return_value=SERVER_KEYS), patch(
        "backend.graphene.types.organisation_credential_use_counts",
        return_value=Counter(),
    ), patch(
        "django.db.models.QuerySet.count", return_value=0
    ):
        result = schema.execute(query, context_value=SimpleNamespace(user=MagicMock()))
    assert result.errors is None
    return result.data[field]


def _open(row):
    return _run(DETAIL, "providerCredential", row)


def test_a_credential_that_can_be_read():
    opened = _open(
        _row("good", "aws", {"region": _seal("eu-1"), "secret_access_key": _seal("s")})
    )

    assert opened["credentials"] == '{"region": "eu-1"}'
    assert opened["sealedCredentials"] == ["secret_access_key"]


@pytest.mark.parametrize(
    "value",
    [
        "plain",
        _seal("value", OTHER_KEYS),
        "ph:v1:ab:cd",
        f"ph:v1:{'00' * 32}:AAAA",
        "",
        5,
    ],
    ids=[
        "not sealed",
        "another server's",
        "malformed",
        "empty public key",
        "empty",
        "number",
    ],
)
@pytest.mark.parametrize("field", ["gitlab_host", "gitlab_token"])
def test_values_that_cannot_be_read_are_left_out(field, value):
    good = {"gitlab_host": _seal("https://gitlab.com"), "gitlab_token": _seal("t")}

    opened = _open(_row("bad", "gitlab", {**good, field: value}))

    assert opened["provider"]["name"] == "GitLab"
    unreadable = "credentials" if field == "gitlab_host" else "sealedCredentials"
    assert opened[unreadable] is None


@pytest.mark.parametrize("credentials", [["AKIA"], "AKIA"], ids=["list", "text"])
def test_values_of_another_shape_are_left_out(credentials):
    opened = _open(_row("bad", "aws", credentials))

    assert opened["credentials"] is None and opened["sealedCredentials"] is None


def test_an_unknown_provider_is_listed_and_opens():
    unknown = _row("unknown", "AWS", {"access_key_id": _seal("AKIA")})

    listed = _run(LIST, "savedCredentials", [unknown, _row("good")])
    assert [(row["name"], row["provider"]["name"]) for row in listed] == [
        ("unknown", 'Unknown provider "AWS"'),
        ("good", "AWS"),
    ]

    opened = _open(unknown)
    assert opened["credentials"] is None and opened["sealedCredentials"] is None
    assert opened["provider"] == {
        "id": "AWS",
        "name": 'Unknown provider "AWS"',
        "expectedCredentials": [],
        "optionalCredentials": [],
        "nonSensitiveCredentials": [],
        "endpointCredentials": [],
    }
