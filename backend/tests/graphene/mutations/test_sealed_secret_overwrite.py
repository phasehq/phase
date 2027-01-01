"""Overwriting a saved sealed secret through the GraphQL edit mutation.

The console never receives a saved sealed value, so unless a new one is typed
over it, an edit carries an encrypted empty string. That must never be stored.
"""

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from graphql import GraphQLError

from api.utils.crypto import encrypt_asymmetric, is_blank_ciphertext, random_key_pair

pytestmark = pytest.mark.usefixtures("no_reference_checks")

_M = "backend.graphene.mutations.environment"

_ENV_KEY = random_key_pair()[0].hex()
NEW_VALUE = encrypt_asymmetric("rotated", _ENV_KEY)
BLANK = encrypt_asymmetric("", _ENV_KEY)


def _sealed_secret(rotating_secret_id=None):
    return SimpleNamespace(
        id="secret-1",
        environment=MagicMock(id="env-1"),
        path="/",
        key="key",
        key_digest="digest",
        type="sealed",
        rotating_secret_id=rotating_secret_id,
        version=1,
        value="ph:v1:saved",
        comment="",
        tags=MagicMock(),
        save=MagicMock(),
    )


def _edit(secret, value, type="sealed"):
    """Runs the edit on one secret; returns the audit log mock."""
    from backend.graphene.mutations.environment import BulkEditSecretMutation

    data = SimpleNamespace(
        id="secret-1",
        path="/",
        key="ph:v1:key",
        key_digest="digest",
        value=value,
        comment="ph:v1:note",
        tags=[],
        type=type,
    )
    with patch(f"{_M}.Secret") as MockSecret, patch(
        f"{_M}.user_has_permission", return_value=True
    ), patch(f"{_M}.user_can_access_environment", return_value=True), patch(
        f"{_M}.SecretTag"
    ), patch(
        f"{_M}._sync_rotating_key_map"
    ), patch(
        f"{_M}.get_resolver_request_meta", return_value=("127.0.0.1", "test")
    ), patch(
        f"{_M}.OrganisationMember"
    ), patch(
        f"{_M}.log_secret_events_bulk"
    ) as log_events:
        MockSecret.objects.get.return_value = secret
        BulkEditSecretMutation.mutate(None, MagicMock(), [data])
    return log_events


def test_a_new_value_replaces_the_sealed_one_in_one_write():
    secret = _sealed_secret()

    log_events = _edit(secret, NEW_VALUE)

    assert (secret.value, secret.type, secret.version) == (NEW_VALUE, "sealed", 2)
    secret.save.assert_called_once_with(trigger_sync=False)
    # One environment save: its syncs run once, not for a delete and a create
    secret.environment.save.assert_called_once()
    assert log_events.call_args.args[0] == [secret]


def test_an_edit_with_no_new_value_keeps_the_sealed_one():
    secret = _sealed_secret()

    _edit(secret, BLANK)

    # The rest of the edit still lands
    assert (secret.value, secret.comment) == ("ph:v1:saved", "ph:v1:note")


def test_a_new_value_cannot_unseal():
    secret = _sealed_secret()

    with pytest.raises(GraphQLError, match="cannot be unsealed"):
        _edit(secret, NEW_VALUE, type="secret")

    secret.save.assert_not_called()


def test_a_rotating_sealed_value_stays_with_its_rotation():
    secret = _sealed_secret(rotating_secret_id="rotation-1")

    _edit(secret, NEW_VALUE)

    assert secret.value == "ph:v1:saved"


@pytest.mark.parametrize("plaintext, blank", [("", True), (" ", False), ("a", False)])
def test_only_an_empty_string_makes_a_blank_ciphertext(plaintext, blank):
    assert is_blank_ciphertext(encrypt_asymmetric(plaintext, _ENV_KEY)) is blank
