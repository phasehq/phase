"""The SSO, network and deletion checks apply to the organisations that a root
operation's arguments name (`OrgSSOEnforcementMiddleware._org_ids`). So every
operation must name its organisation in a way that lookup understands, or lead
to no organisation's data. These tests run on the real schema and resolvers.
"""

import time
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from django.db.models.sql.compiler import SQLCompiler
from django.db.transaction import Atomic
from django.test import RequestFactory, override_settings
from graphql import (
    GraphQLEnumType,
    GraphQLInputObjectType,
    GraphQLList,
    GraphQLNonNull,
    GraphQLObjectType,
)

from api.models import CustomUser
from api.utils.access.org_resolution import _path_to_organisation
from backend.graphene.middleware import OrgSSOEnforcementMiddleware
from backend.schema import schema

ROOTS = (schema.graphql_schema.query_type, schema.graphql_schema.mutation_type)

# About the signed-in account or this instance, so they name no organisation.
#
# A new operation that isn't about one of those doesn't belong here. Name its
# argument after the model (`<model>_id`), or set `org_argument_models` on the
# mutation, or `org_resource_model` for a bare `id`.
NAME_NO_ORGANISATION = {
    # queries
    "accountDeletionReadiness",
    "accountIdentities",
    "awsStsEndpoints",
    "clientIp",
    "dynamicSecretProviders",
    "identityProviders",
    "license",
    "logStreamProviders",
    "logStreamSources",
    "mfaStatus",
    "organisationNameAvailable",
    "organisations",
    "pendingInvitesForUser",
    "providers",
    "rotationProviders",
    "serverPublicKey",
    "services",
    "testVercelCreds",
    "verifyPassword",
    "webAuthLastOrganisationId",
    "webAuthSession",
    # mutations
    "activateMfa",
    "beginPasskeyRegistration",
    "beginPasskeyVerification",
    "confirmEmailChange",
    "createLockbox",
    "createOrganisation",
    "deleteAccount",
    "deletePasskey",
    "denyWebAuthSession",
    "disableMfa",
    "enrollMfa",
    "finishPasskeyRegistration",
    "inspectPasskeyRegistration",
    "regenerateRecoveryCodes",
    "requestEmailChange",
    "submitWebAuthToken",
    "unlinkIdentity",
    "updateAccountProfile",
}

# These refuse the sample values before they look up any row. The model that
# their IDs mean is stated here instead.
VALIDATES_VALUES_FIRST = {
    "allowAgentConnectionHost": "AgentConnection",
    "changeAccountPassword": "Organisation",
    "createAwsParameterStoreSync": "Environment",
    "createAzureKeyVaultSync": "Environment",
    "createCoolifySync": "Environment",
    "createGcpSecretManagerSync": "Environment",
    "createNetlifySync": "Environment",
    "rotationProviderImportTemplate": "ProviderCredentials",
    "updateProviderCredentials": "ProviderCredentials",
}

# What the exempt operations may show of an organisation: the lobby, before one
# is opened, and a pending invite with its apps' names. A new field that leads
# to more belongs to a query that names its organisation.
SHOWN_UNCHECKED = {
    "Query.organisations": "Organisation",
    "OrganisationType.role": "Role",
    "OrganisationType.ssoProviders": "OrganisationSSOProvider",
    "Query.pendingInvitesForUser": "OrganisationMemberInvite",
    "OrganisationMemberInviteType.organisation": "Organisation",
    "OrganisationMemberInviteType.role": "Role",
    "OrganisationMemberInviteType.apps": "App",
    "CreateOrganisationMutation.organisation": "Organisation",
}

# Only filled in for the apps of a member or service account, and those can't
# be reached here.
ALWAYS_EMPTY = {"AppMembershipType.environments"}

# What `_lookup_token_org` finds a `tokenId` in.
TOKEN_MODELS = {
    "AgentToken",
    "EnvironmentToken",
    "SCIMToken",
    "ServiceAccountToken",
    "UserToken",
}


def _operations():
    for root in ROOTS:
        yield from root.fields.items()


def _unwrap(type_):
    while isinstance(type_, (GraphQLNonNull, GraphQLList)):
        type_ = type_.of_type
    return type_


def _sample(type_):
    """A value for an argument, with every field of an input object set."""
    if isinstance(type_, GraphQLNonNull):
        return _sample(type_.of_type)
    if isinstance(type_, GraphQLList):
        return [_sample(type_.of_type)]
    if isinstance(type_, GraphQLInputObjectType):
        return type_.out_type(_arguments(type_.fields))
    if isinstance(type_, GraphQLEnumType):
        return next(iter(type_.values.values())).value
    return "some-id"


def _arguments(fields):
    return {f.out_name or name: _sample(f.type) for name, f in fields.items()}


def _models_looked_up(field):
    """The models with an organisation that a resolver asks for "some-id".

    Runs the real resolver for someone who just signed in, on a database where
    `exists()` is true but no row is found. So it stops at the first row it
    can't do without, and doesn't get to an ID that it only uses after that."""
    models = set()

    def note(node):
        for child in getattr(node, "children", ()):
            note(child)
        column = getattr(getattr(node, "lhs", None), "target", None)
        value = getattr(node, "rhs", None)
        if column and isinstance(value, (str, list, set, tuple)) and "some-id" in value:
            if column.primary_key or column.related_model:
                model = column.model if column.primary_key else column.related_model
                models.add(model.__name__)

    def execute_sql(compiler, *_, **__):
        note(compiler.query.where)
        return iter(())

    request = RequestFactory().post("/")
    request.user = CustomUser(userId="user")
    request.session = {"auth_time": int(time.time())}
    with patch.object(SQLCompiler, "execute_sql", execute_sql), patch.multiple(
        Atomic, __enter__=lambda _: None, __exit__=lambda *_: False
    ), patch(
        "api.views.auth_password._password_auth_enabled", return_value=True
    ), override_settings(
        APP_HOST="cloud", STRIPE=MagicMock()
    ):
        info = SimpleNamespace(context=request)
        try:
            list(field.resolve(None, info, **_arguments(field.args)) or [])
        except Exception:
            pass  # Nothing it looks for exists
    return {model for model in models if _path_to_organisation(model)}


def _finds_organisation(field, models):
    """Whether the lookup finds an organisation if only `models` have a row
    "some-id"."""
    arguments = _arguments(field.args)
    if "Organisation" not in models:
        # The resolver ignores it, so a request may leave it out or make it up
        for name in ("org_id", "organisation_id"):
            arguments.pop(name, None)
    with patch.multiple(
        "api.utils.access.org_resolution",
        cache=MagicMock(**{"get.return_value": None}),
        _resolve_via_model=lambda model, _: "org" if model in models else None,
        _orgs_by_pk=lambda model, _: {"some-id": "org"} if model in models else {},
    ), patch.object(
        OrgSSOEnforcementMiddleware,
        "_lookup_token_org",
        return_value="org" if TOKEN_MODELS & models else None,
    ):
        info = SimpleNamespace(return_type=field.type)
        return bool(
            OrgSSOEnforcementMiddleware._org_ids(SimpleNamespace(), arguments, info)
        )


@pytest.mark.parametrize(
    "name", [name for name, _ in _operations() if name not in NAME_NO_ORGANISATION]
)
def test_the_checks_look_where_the_resolver_looks(name):
    """An argument's name can say one model while the resolver uses another, as
    `secretId` does for a dynamic secret. `org_argument_models` settles it."""
    field = dict(_operations())[name]
    models = _models_looked_up(field)

    if name in VALIDATES_VALUES_FIRST:
        assert not models, f"{name} doesn't have to be listed"
        models = {VALIDATES_VALUES_FIRST[name]}
    assert models, f"{name} looks nothing up by ID. What does it belong to?"
    assert _finds_organisation(field, models), f"{name} looks up {models}"


def test_exempt_operations_look_up_nothing_of_an_organisation():
    looked_up = {
        name: _models_looked_up(field)
        for name, field in _operations()
        if name in NAME_NO_ORGANISATION
    }

    assert looked_up.keys() == NAME_NO_ORGANISATION
    assert {name: models for name, models in looked_up.items() if models} == {}


def test_exempt_operations_lead_to_no_more_than_the_lobby_shows():
    queue = [
        (r, name) for r in ROOTS for name in r.fields if name in NAME_NO_ORGANISATION
    ]
    seen, shown = set(), {}
    while queue:
        type_, name = queue.pop()
        path, leads_to = f"{type_.name}.{name}", _unwrap(type_.fields[name].type)
        if path in seen | ALWAYS_EMPTY or not isinstance(leads_to, GraphQLObjectType):
            continue
        seen.add(path)
        meta = getattr(getattr(leads_to, "graphene_type", None), "_meta", None)
        model = getattr(meta, "model", None)
        if model and _path_to_organisation(model.__name__):
            shown[path] = model.__name__
        queue += [(leads_to, field) for field in leads_to.fields]

    assert shown == SHOWN_UNCHECKED
