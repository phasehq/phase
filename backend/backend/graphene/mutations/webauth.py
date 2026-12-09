import graphene
from django.db import transaction
from graphql import GraphQLError

from api.utils import webauth
from backend.graphene.queries.webauth import require_signed_in, unavailable


def _as_graphql_error(error):
    return GraphQLError(str(error), extensions={"code": error.code})


def session_for_pin(pin_session_id, pin_session_key):
    """The pending login request a new token is to be pinned to, or None when
    the caller asked for no pin. Raises when a pin was asked for and cannot be
    made, so that no token is created."""
    try:
        return webauth.session_for_pin(pin_session_id, pin_session_key)
    except webauth.WebAuthError as error:
        raise _as_graphql_error(error)
    except Exception as error:
        raise unavailable(error)


def create_token(model, pin_session, organisation, member, **fields):
    """Create a personal access token or service account token row.

    With `pin_session` (from session_for_pin) the token is pinned to the
    device behind that login request: the organisation's record of the device
    and the token are written together or not at all. Without it this is a
    plain create, as before pinning existed.
    """
    if pin_session is None:
        return model.objects.create(**fields)
    with transaction.atomic():
        device = webauth.device_for_session(pin_session, organisation, member)
        return model.objects.create(device=device, **fields)


class SubmitWebAuthTokenMutation(graphene.Mutation):
    """Hand the sealed token for an approved CLI login to the backend, which
    passes it to the CLI. The browser seals the token to the key in its link
    before this call, so the backend relays a value it cannot read.

    `cliPublicKey` is that key. It must be the request's own key, so only
    someone who holds the whole link can approve. Works once per request.
    """

    class Arguments:
        session_id = graphene.ID(required=True)
        wrapped_payload = graphene.String(required=True)
        cli_public_key = graphene.String(required=True)

    ok = graphene.Boolean()

    @classmethod
    def mutate(cls, root, info, session_id, wrapped_payload, cli_public_key):
        require_signed_in(info)
        try:
            webauth.submit_payload(session_id, cli_public_key, wrapped_payload)
        except webauth.WebAuthError as error:
            raise _as_graphql_error(error)
        except Exception as error:
            raise unavailable(error)
        return SubmitWebAuthTokenMutation(ok=True)


class DenyWebAuthSessionMutation(graphene.Mutation):
    """Deny a CLI login request. The CLI is told on its next poll. Works once
    per request, and needs the key from the link like an approval does."""

    class Arguments:
        session_id = graphene.ID(required=True)
        cli_public_key = graphene.String(required=True)

    ok = graphene.Boolean()

    @classmethod
    def mutate(cls, root, info, session_id, cli_public_key):
        require_signed_in(info)
        try:
            webauth.deny_session(session_id, cli_public_key)
        except webauth.WebAuthError as error:
            raise _as_graphql_error(error)
        except Exception as error:
            raise unavailable(error)
        return DenyWebAuthSessionMutation(ok=True)
