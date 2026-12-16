import logging

import graphene
from graphql import GraphQLError

from api.models import AgentToken, ServiceAccountToken, UserToken
from api.utils import webauth
from api.utils.access.ip import get_client_ip

logger = logging.getLogger(__name__)


class WebAuthSessionClientType(graphene.ObjectType):
    """What the Phase CLI said about itself and its machine when it opened
    the login request. Shown so people can recognise it; none of it is
    checked."""

    cli_version = graphene.String()
    os = graphene.String()
    os_version = graphene.String()
    arch = graphene.String()
    kind = graphene.String()
    model = graphene.String()
    chip = graphene.String()
    model_id = graphene.String()
    hostname = graphene.String()
    user = graphene.String()
    terminal = graphene.String()
    ai_tool = graphene.String()
    ssh = graphene.Boolean()
    container = graphene.Boolean()
    ci = graphene.Boolean()


class WebAuthSessionDeviceType(graphene.ObjectType):
    name = graphene.String(required=True)
    key_kind = graphene.String(required=True)
    fingerprint = graphene.String(required=True)


class WebAuthSessionType(graphene.ObjectType):
    """A CLI login request waiting for approval.

    `public_key` is the request's one-time X-Wing key in lowercase hex. The
    link carries only its BLAKE2b-256 hash, the link key, and the page seals
    to this key only after checking it against that hash. The query needs the
    link key, so the request is shown only to someone who holds its link. The
    sealed token is not a field here: it goes to the CLI alone.
    """

    id = graphene.ID()
    public_key = graphene.String()
    requested_type = graphene.String()
    token_name = graphene.String()
    requested_lifetime = graphene.Int()
    ip_address = graphene.String()
    same_address = graphene.Boolean()
    client = graphene.Field(WebAuthSessionClientType)
    status = graphene.String()
    created_at = graphene.DateTime()
    expires_at = graphene.DateTime()
    device = graphene.Field(WebAuthSessionDeviceType)


def require_signed_in(info):
    user = getattr(info.context, "user", None)
    if not user or not getattr(user, "is_authenticated", False):
        raise GraphQLError("Authentication required")


def resolve_web_auth_last_organisation_id(root, info):
    """The organisation the signed-in user last made a token in, of any kind,
    so the approval page can open on it. Read from the tokens themselves:
    nothing is stored to remember it. None when they have made none."""
    require_signed_in(info)
    user = info.context.user

    newest = None
    for tokens, organisation in (
        (
            UserToken.objects.filter(user__user=user, user__deleted_at__isnull=True),
            "user__organisation_id",
        ),
        (
            ServiceAccountToken.objects.filter(
                created_by__user=user, created_by__deleted_at__isnull=True
            ),
            "created_by__organisation_id",
        ),
        (
            AgentToken.objects.filter(
                created_by__user=user, created_by__deleted_at__isnull=True
            ),
            "created_by__organisation_id",
        ),
    ):
        made = (
            tokens.exclude(created_at__isnull=True)
            .order_by("-created_at")
            .values_list("created_at", organisation)
            .first()
        )
        if made is not None and (newest is None or made[0] > newest[0]):
            newest = made
    return str(newest[1]) if newest else None


def as_graphql_error(error):
    """A refusal from the login request code, with its code for the page."""
    return GraphQLError(str(error), extensions={"code": error.code})


def unavailable(error):
    """The error to raise when the cache that holds login requests cannot be
    used. Only the kind of failure is logged."""
    logger.warning("Login request store unavailable: %s", type(error).__name__)
    return GraphQLError(
        "Login requests are unavailable right now. Try again shortly.",
        extensions={"code": "WEBAUTH_UNAVAILABLE"},
    )


def resolve_web_auth_session(root, info, session_id, link_key):
    require_signed_in(info)

    try:
        session = webauth.session_for_holder(session_id, link_key)
        if session is None:
            return None
        status, _ = webauth.session_state(session["id"])
    except webauth.WebAuthError as error:
        raise as_graphql_error(error)
    except Exception as error:
        raise unavailable(error)

    client = session["client"]
    device = session["device"]
    return WebAuthSessionType(
        id=session["id"],
        public_key=session["publicKey"],
        requested_type=session["requestedType"],
        token_name=session["tokenName"],
        requested_lifetime=session["requestedLifetime"],
        ip_address=session["ipAddress"],
        same_address=webauth.same_address(
            session["ipAddress"], get_client_ip(info.context)
        ),
        client=WebAuthSessionClientType(
            cli_version=client["cliVersion"],
            os=client["os"],
            os_version=client["osVersion"],
            arch=client["arch"],
            kind=client["kind"],
            model=client["model"],
            chip=client["chip"],
            model_id=client["modelId"],
            hostname=client["hostname"],
            user=client["user"],
            terminal=client["terminal"],
            ai_tool=client["aiTool"],
            ssh=client["ssh"],
            container=client["container"],
            ci=client["ci"],
        ),
        status=status,
        created_at=webauth.as_datetime(session["createdAt"]),
        expires_at=webauth.as_datetime(session["expiresAt"]),
        device=(
            WebAuthSessionDeviceType(
                name=device["name"],
                key_kind=device["keyKind"],
                fingerprint=webauth.session_device_fingerprint(session),
            )
            if device
            else None
        ),
    )
