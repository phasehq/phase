"""One credential can't take the credentials page away from an organisation.

A credential of a provider that Phase doesn't support can't be saved. One that
is stored anyway, or whose values can't be read, is still listed, so that
someone can find and delete it.
"""

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from graphql import GraphQLError

from api.models import Organisation, ProviderCredentials
from api.services import Providers
from api.utils.crypto import encrypt_asymmetric, random_key_pair
from backend.graphene.mutations.syncing import (
    CreateProviderCredentials,
    UpdateProviderCredentials,
)
from backend.schema import schema

M = "backend.graphene.mutations.syncing"
PROVIDERS = [provider for provider, _ in Providers.get_provider_choices()]
SERVER_KEYS, OTHER_KEYS = random_key_pair(), random_key_pair()


def _seal(value, keys=SERVER_KEYS):
    return encrypt_asymmetric(value, keys[0].hex())


# ──────────────────────────────────────────────────────────────────────
# Saving
# ──────────────────────────────────────────────────────────────────────


@pytest.fixture
def model():
    """The table of credentials, for a user who may create and update them."""
    with patch(f"{M}.ProviderCredentials") as model, patch(f"{M}.Organisation"), patch(
        f"{M}.user_has_permission", return_value=True
    ):
        yield model


def _create(provider, credentials):
    CreateProviderCredentials.mutate(
        None,
        MagicMock(),
        org_id="org-1",
        provider=provider,
        name="A credential",
        credentials=credentials,
    )


@pytest.mark.parametrize("provider", ["nope", "AWS", "aws ", "", None])
@pytest.mark.parametrize("credentials", [{}, {"role_arn": "sealed"}], ids=["", "role"])
def test_an_unknown_provider_is_refused(model, provider, credentials):
    with pytest.raises(GraphQLError, match=f"integration provider: {provider}"):
        _create(provider, credentials)

    model.objects.create.assert_not_called()


def test_a_stored_unknown_provider_cannot_be_updated(model):
    credential = model.objects.get.return_value
    credential.provider = "AWS"

    with pytest.raises(GraphQLError, match="integration provider: AWS"):
        UpdateProviderCredentials.mutate(
            None, MagicMock(), credential_id="cred-1", name="New", credentials={}
        )

    credential.save.assert_not_called()


@pytest.mark.parametrize("provider", PROVIDERS)
def test_every_supported_provider_can_be_saved(model, provider):
    """The values that Google Cloud, AWS roles and Datadog check are valid."""
    with patch(f"{M}.gcp_credentials_from_identity"), patch(
        f"{M}.validate_gcp_credential_values"
    ), patch(f"{M}.aws_assume_role_credentials", return_value={}), patch(
        "api.utils.crypto.get_server_keypair", return_value=SERVER_KEYS
    ):
        _create(provider, {"site": _seal("datadoghq.com")})

    assert model.objects.create.call_args.kwargs["provider"] == provider


# ──────────────────────────────────────────────────────────────────────
# Listing
# ──────────────────────────────────────────────────────────────────────


def _list(*rows):
    """Run the Console's list query with these rows stored."""
    stored = {row.id: row for row in rows}
    field = schema.graphql_schema.query_type.fields["savedCredentials"]
    keys = "api.utils.syncing.auth.get_server_keypair"
    with patch.object(field, "resolve", return_value=rows), patch(
        "backend.graphene.types.user_has_permission", return_value=True
    ), patch(keys, return_value=SERVER_KEYS), patch.object(
        ProviderCredentials.objects, "get", side_effect=lambda id: stored[id]
    ), patch("django.db.models.QuerySet.count", return_value=0):
        result = schema.execute(
            """{ savedCredentials(orgId: "org") {
              id name credentials createdAt syncCount
              provider { id name expectedCredentials optionalCredentials }
            } }""",
            context_value=SimpleNamespace(user=MagicMock()),
        )
    assert result.errors is None
    return result.data["savedCredentials"]


def _row(id, provider="aws", credentials=None):
    return ProviderCredentials(
        id=id,
        name=id,
        organisation=Organisation(id="org"),
        provider=provider,
        credentials=credentials,
    )


GOOD = _row("good", credentials={"access_key_id": _seal("AKIA")})


@pytest.mark.parametrize(
    "credentials",
    [
        {"access_key_id": "AKIA"},
        {"access_key_id": _seal("AKIA", OTHER_KEYS)},
        {"access_key_id": "ph:v1:ab:cd"},
        {"access_key_id": f"ph:v1:{'00' * 32}:AAAA"},
        {"access_key_id": ""},
        {"access_key_id": 5},
        ["AKIA"],
        "AKIA",
    ],
    ids=[
        "not sealed",
        "another server's",
        "malformed",
        "empty public key",
        "empty",
        "number",
        "list",
        "text",
    ],
)
@pytest.mark.parametrize("provider", ["aws", "datadog"])
def test_values_that_cannot_be_read_are_left_out(provider, credentials):
    if provider == "datadog" and isinstance(credentials, dict):
        credentials = {"site": credentials["access_key_id"]}

    bad, good = _list(_row("bad", provider, credentials), GOOD)

    assert (bad["name"], bad["provider"]["id"], bad["credentials"]) == (
        "bad",
        provider,
        None,
    )
    assert good["credentials"] == '{"access_key_id": "AKIA"}'


def test_an_unknown_provider_is_listed_as_not_supported():
    unknown, good = _list(
        _row("unknown", "AWS", {"access_key_id": _seal("AKIA")}), GOOD
    )

    assert (unknown["name"], unknown["credentials"]) == ("unknown", None)
    assert unknown["provider"] == {
        "id": "AWS",
        "name": "AWS (not supported)",
        "expectedCredentials": [],
        "optionalCredentials": [],
    }
    assert good["credentials"] == '{"access_key_id": "AKIA"}'
