"""Integration credentials can only be saved for a provider Phase supports, and
a stored one of any other provider doesn't fail the list."""

from unittest.mock import MagicMock, patch

import pytest
from graphql import GraphQLError

from api.services import Providers
from backend.graphene.mutations.syncing import CreateProviderCredentials
from backend.graphene.queries.syncing import resolve_saved_credentials

M = "backend.graphene.mutations.syncing"
Q = "backend.graphene.queries.syncing"

PROVIDERS = dict(Providers.get_provider_choices())


@pytest.fixture
def saved():
    """The calls that save a credential, for a user who may create one."""
    with patch(f"{M}.ProviderCredentials") as model, patch(f"{M}.Organisation"), patch(
        f"{M}.user_has_permission", return_value=True
    ):
        yield model.objects.create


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
def test_an_unknown_provider_is_refused(saved, provider):
    with pytest.raises(GraphQLError, match="Unsupported integration provider"):
        _create(provider, {})

    saved.assert_not_called()


@pytest.mark.parametrize("provider", PROVIDERS)
def test_every_supported_provider_can_be_saved(saved, provider):
    """The values that Google Cloud, AWS roles and Datadog check are valid."""
    with patch(f"{M}.gcp_credentials_from_identity"), patch(
        f"{M}.validate_gcp_credential_values"
    ), patch(f"{M}.aws_assume_role_credentials", return_value={}), patch(
        "api.utils.crypto.get_server_keypair", return_value=(b"", b"")
    ), patch(
        "api.utils.crypto.decrypt_asymmetric", return_value="datadoghq.com"
    ):
        _create(provider, {"site": "sealed"})

    assert saved.call_args.kwargs["provider"] == provider


def test_the_list_leaves_out_an_unknown_provider():
    with patch(f"{Q}.ProviderCredentials") as model, patch(f"{Q}.Organisation"), patch(
        f"{Q}.user_has_permission", return_value=True
    ):
        resolve_saved_credentials(None, MagicMock(), org_id="org-1")

    assert set(model.objects.filter.call_args.kwargs["provider__in"]) == set(PROVIDERS)
