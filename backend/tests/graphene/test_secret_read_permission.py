"""Holding a key for an environment isn't enough to read its secrets: the
caller's role must let them as well. Other permissions lead to the same rows
(the logs list their events, a write returns the secret), so the check is made
wherever what a secret holds is returned."""

import json
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from django.test import Client

from api.models import (
    App,
    CustomUser,
    Environment,
    EnvironmentKey,
    OrganisationMember,
    PersonalSecret,
    Role,
    Secret,
    SecretEvent,
    Team,
    TeamAppEnvironment,
    TeamMembership,
)
from backend.graphene import types
from tests.webauth_fixtures import make_member

REFUSED = "You don't have access to read secrets"
OLD, NEW, NOTE = "ph:v1:old", "ph:v1:new", "ph:v1:note"

READ_SECRETS = {"Secrets": ["read"], "Environments": ["read"]}
# Roles that still reach the rows
WITHOUT_READ = {
    "no secrets permission": {**READ_SECRETS, "Secrets": []},
    "may only write secrets": {
        **READ_SECRETS,
        "Secrets": ["create", "update", "delete"],
    },
    "no environments permission": {**READ_SECRETS, "Environments": []},
}


def _role(organisation, name, app_permissions):
    return Role.objects.create(
        organisation=organisation,
        name=name,
        permissions={
            "permissions": {},
            "app_permissions": {"Logs": ["read"], **app_permissions},
            "global_access": False,
        },
    )


def _app(organisation, name):
    return App.objects.create(
        organisation=organisation,
        name=name,
        identity_key="00" * 32,
        app_token="00" * 32,
        app_seed="00",
        wrapped_key_share="00",
    )


def _environment(app, name, member):
    """An environment the member has a key for, with a secret saved twice."""
    environment = Environment.objects.create(
        app=app,
        name=name,
        env_type="custom",
        index=0,
        identity_key="00" * 32,
        wrapped_seed="00",
        wrapped_salt="00",
    )
    EnvironmentKey.objects.create(
        environment=environment,
        user=member,
        identity_key="00" * 32,
        wrapped_seed="00",
        wrapped_salt="00",
    )
    secret = Secret.objects.create(
        environment=environment,
        path="/",
        key="ph:v1:key",
        key_digest="digest",
        value=NEW,
        version=2,
        comment=NOTE,
    )
    for version, value in enumerate((OLD, NEW), start=1):
        SecretEvent.objects.create(
            secret=secret,
            environment=environment,
            path="/",
            key="ph:v1:key",
            key_digest="digest",
            value=value,
            comment=NOTE,
            version=version,
            event_type=SecretEvent.CREATE if version == 1 else SecretEvent.UPDATE,
        )
    return environment, secret


@pytest.fixture
def space(db):
    organisation = make_member("read-secrets").organisation
    user = CustomUser.objects.create_user(
        username="read-secrets-member", email="read-secrets-member@example.com"
    )
    member = OrganisationMember.objects.create(
        user=user,
        organisation=organisation,
        role=_role(organisation, "Reader", READ_SECRETS),
    )
    app = _app(organisation, "orders-service")
    app.members.add(member)
    environment, secret = _environment(app, "Production", member)
    return SimpleNamespace(
        organisation=organisation,
        user=user,
        member=member,
        app=app,
        environment=environment,
        secret=secret,
    )


def _give(space, app_permissions):
    space.member.role = _role(space.organisation, "Changed", app_permissions)
    space.member.save()


def _give_through_a_team(space, app, environment, app_permissions):
    """The app through a team, whose role replaces the member's own there."""
    team = Team.objects.create(
        organisation=space.organisation,
        name="On call",
        member_role=_role(space.organisation, "On call", app_permissions),
    )
    TeamMembership.objects.create(team=team, org_member=space.member)
    TeamAppEnvironment.objects.create(team=team, app=app, environment=environment)


def _graphql(space, query, **variables):
    client = Client()
    client.force_login(space.user)
    return client.post(
        "/graphql/",
        data=json.dumps({"query": query, "variables": variables}),
        content_type="application/json",
    ).json()


def _data(space, query, **variables):
    body = _graphql(space, query, **variables)
    assert "errors" not in body, body
    return body["data"]


def _errors(space, query, **variables):
    return [error["message"] for error in _graphql(space, query, **variables)["errors"]]


def _contents(*rows):
    """What the rows hold, and their history if they come with it."""
    held = set()
    for row in rows:
        held |= {row["value"], row["comment"], *_contents(*row.get("history", []))}
    return held


SECRET = "value comment history { value comment }"
LOGS = "secretLogs(appId: $app) { logs { key value comment secret { %s } } }" % SECRET


def _logs(space):
    data = _data(space, "query($app: ID!) { %s }" % LOGS, app=str(space.app.id))
    return data["secretLogs"]["logs"]


def _in_log_entries(space):
    return _contents(*_logs(space))


def _in_the_secret_of_a_log_entry(space):
    return _contents(*(entry["secret"] for entry in _logs(space)))


ROUTES = [_in_log_entries, _in_the_secret_of_a_log_entry]


@pytest.mark.parametrize("route", ROUTES)
def test_a_role_that_reads_secrets_sees_what_they_hold(space, route):
    assert route(space) == {OLD, NEW, NOTE}


@pytest.mark.parametrize("role", WITHOUT_READ)
@pytest.mark.parametrize("route", ROUTES)
def test_a_role_that_cannot_read_secrets_does_not(space, route, role):
    _give(space, WITHOUT_READ[role])

    assert route(space) == {""}


def test_the_logs_still_say_what_happened_to_which_secret(space):
    _give(space, WITHOUT_READ["no secrets permission"])

    assert [entry["key"] for entry in _logs(space)] == ["ph:v1:key"] * 2


@pytest.mark.parametrize(
    "kind, held", [("secret", NEW), ("config", NEW), ("sealed", "")]
)
def test_every_type_of_secret_follows_the_role(space, kind, held):
    Secret.objects.update(type=kind)
    SecretEvent.objects.update(type=kind)

    entry = _logs(space)[0]
    assert (entry["value"], entry["secret"]["value"]) == (held, held)

    _give(space, WITHOUT_READ["no secrets permission"])
    entry = _logs(space)[0]
    assert (entry["value"], entry["secret"]["value"]) == ("", "")


# Fields that open as a whole, and what each is asked for
LISTS = {
    "secrets": ("query($id: ID!) { secrets(envId: $id) { id } }", "environment"),
    "appEnvironments": (
        """query($id: ID!) { appEnvironments(appId: $id, environmentId: null) {
             secrets { id } } }""",
        "app",
    ),
    "secretHistory": (
        "query($id: ID!) { secretHistory(secretId: $id) { id } }",
        "secret",
    ),
}


@pytest.mark.parametrize("field", LISTS)
def test_the_secrets_and_their_history_open_with_the_same_permissions(space, field):
    query, row = LISTS[field]
    row_id = str(getattr(space, row).id)
    assert _data(space, query, id=row_id)[field]

    for name, app_permissions in WITHOUT_READ.items():
        _give(space, app_permissions)
        if (field, name) == ("appEnvironments", "no environments permission"):
            assert _data(space, query, id=row_id)[field] == []
        else:
            assert _errors(space, query, id=row_id) == [REFUSED]


@pytest.mark.parametrize(
    "field, message",
    [
        ("secrets", "You don't have access to this environment"),
        ("secretHistory", "You don't have access to this secret"),
    ],
)
def test_the_role_alone_is_not_enough_either(space, field, message):
    query, row = LISTS[field]
    EnvironmentKey.objects.all().delete()

    assert _errors(space, query, id=str(getattr(space, row).id)) == [message]


OVERRIDE = """mutation($override: PersonalSecretInput!) {
  createOverride(overrideData: $override) { override { value secret { %s } } }
}""" % SECRET


def test_an_override_takes_a_role_that_reads_secrets(space):
    own = {"secretId": str(space.secret.id), "value": "ph:v1:own", "isActive": True}

    for app_permissions in WITHOUT_READ.values():
        _give(space, app_permissions)
        assert _errors(space, OVERRIDE, override=own) == [REFUSED]
    assert not PersonalSecret.objects.exists()

    _give(space, READ_SECRETS)
    override = _data(space, OVERRIDE, override=own)["createOverride"]["override"]
    assert override["value"] == "ph:v1:own"
    assert _contents(override["secret"]) == {OLD, NEW, NOTE}


def test_an_edit_returns_nothing_to_a_role_that_only_writes(space):
    _give(space, WITHOUT_READ["may only write secrets"])

    data = _data(
        space,
        """mutation($secrets: [SecretInput]!) {
             editSecrets(secretsData: $secrets) { secrets { id %s } } }""" % SECRET,
        secrets=[
            {
                "id": str(space.secret.id),
                "envId": str(space.environment.id),
                "path": "/",
                "key": "ph:v1:key",
                "keyDigest": "digest",
                "value": "ph:v1:written",
                "tags": [],
                "comment": NOTE,
                "type": "secret",
            }
        ],
    )

    (edited,) = data["editSecrets"]["secrets"]
    assert edited["id"] == str(space.secret.id)
    assert _contents(edited) == {""}
    space.secret.refresh_from_db()
    assert space.secret.value == "ph:v1:written"


@pytest.mark.parametrize("team_reads", [True, False])
def test_the_role_a_team_gives_for_the_app_decides(space, team_reads):
    roles = [WITHOUT_READ["no secrets permission"], READ_SECRETS]
    _give(space, roles[not team_reads])
    space.app.members.remove(space.member)
    _give_through_a_team(space, space.app, space.environment, roles[team_reads])

    assert _in_log_entries(space) == ({OLD, NEW, NOTE} if team_reads else {""})


@pytest.mark.parametrize("readable_first", [True, False])
def test_each_app_in_a_request_follows_its_own_role(space, readable_first):
    other = _app(space.organisation, "payments")
    environment, _ = _environment(other, "Production", space.member)
    _give_through_a_team(
        space, other, environment, WITHOUT_READ["no secrets permission"]
    )
    apps = [space.app, other] if readable_first else [other, space.app]

    data = _data(
        space,
        "query($first: ID!, $second: ID!) { first: %s second: %s }"
        % (LOGS.replace("$app", "$first"), LOGS.replace("$app", "$second")),
        first=str(apps[0].id),
        second=str(apps[1].id),
    )

    held = [_contents(*data[name]["logs"]) for name in ("first", "second")]
    assert held == (
        [{OLD, NEW, NOTE}, {""}] if readable_first else [{""}, {OLD, NEW, NOTE}]
    )


@pytest.mark.parametrize(
    "query, row",
    [
        (LISTS["secrets"][0].replace("{ id }", "{ value comment }"), "environment"),
        (LISTS["appEnvironments"][0].replace("{ id }", "{ value comment }"), "app"),
        ("query($id: ID!) { %s }" % LOGS.replace("$app", "$id"), "app"),
    ],
    ids=["secrets", "appEnvironments", "secretLogs"],
)
def test_the_permission_is_looked_up_once_for_an_app(space, query, row):
    _environment(space.app, "Staging", space.member)
    row_id = str(getattr(space, row).id)

    with patch.object(
        types, "user_has_permission", wraps=types.user_has_permission
    ) as looked_up:
        _data(space, query, id=row_id)

    asked = [call.args[2] for call in looked_up.call_args_list]
    assert [asked.count(name) for name in ("Secrets", "Environments")] == [1, 1]
