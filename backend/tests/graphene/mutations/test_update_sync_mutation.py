"""updateSync: editing a sync's environment, folder, credentials and service
options, with the checks and option building of the service's create mutation."""

from inspect import signature
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from graphene.types.argument import to_arguments
from graphql import GraphQLError

from api.utils.syncing.render.main import RenderResourceType
from backend.graphene.mutations import syncing as mutations
from backend.schema import schema

pytestmark = pytest.mark.usefixtures("no_reference_checks")

USER_ID = "actor-1"


class FakeQuerySet(list):
    def exclude(self, id=None):
        return FakeQuerySet(s for s in self if s.id != id)


@pytest.fixture
def mocks(monkeypatch):
    org = SimpleNamespace(id="org-1")
    app = SimpleNamespace(id="app-1", name="web", organisation=org, sse_enabled=True)
    environments = {
        "env-1": SimpleNamespace(id="env-1", name="Production", app_id="app-1", app=app),
        "env-2": SimpleNamespace(id="env-2", name="Staging", app_id="app-1", app=app),
        "env-x": SimpleNamespace(
            id="env-x",
            name="Production",
            app_id="app-x",
            app=SimpleNamespace(id="app-x", organisation=org),
        ),
    }
    env_model = MagicMock()
    env_model.objects.get.side_effect = lambda id: environments[id]
    monkeypatch.setattr(mutations, "Environment", env_model)

    other_org = SimpleNamespace(id="org-2")
    credentials = {
        "cred-1": SimpleNamespace(id="cred-1", organisation=org, provider="vercel"),
        "cred-2": SimpleNamespace(id="cred-2", organisation=org, provider="vercel"),
        "cred-aws": SimpleNamespace(
            id="cred-aws",
            organisation=org,
            provider="aws",
            credentials={"access_key_id": "sealed"},
        ),
        "cred-gcp": SimpleNamespace(id="cred-gcp", organisation=org, provider="gcp"),
        "cred-netlify": SimpleNamespace(
            id="cred-netlify", organisation=org, provider="netlify"
        ),
        "cred-x": SimpleNamespace(id="cred-x", organisation=other_org, provider="vercel"),
    }
    creds_model = MagicMock()
    # As in every sync: an Agent Connection's credential is not found
    creds_model.integrations.get.side_effect = lambda id: credentials[id]
    monkeypatch.setattr(mutations, "ProviderCredentials", creds_model)

    syncs = []

    def filter_syncs(**kwargs):
        matching = [s for s in syncs if s.deleted_at is None]
        if "service" in kwargs:
            matching = [s for s in matching if s.service == kwargs["service"]]
        if "environment__app_id" in kwargs:
            matching = [
                s for s in matching if s.environment.app_id == kwargs["environment__app_id"]
            ]
        if "environment__app__organisation" in kwargs:
            matching = [
                s
                for s in matching
                if s.environment.app.organisation is kwargs["environment__app__organisation"]
            ]
        if "authentication_id" in kwargs:
            matching = [
                s for s in matching if s.authentication_id == kwargs["authentication_id"]
            ]
        return FakeQuerySet(matching)

    def get_sync(id, **kwargs):
        return next(s for s in syncs if s.id == id and s.deleted_at is None)

    sync_model = MagicMock()
    sync_model.objects.filter.side_effect = filter_syncs
    sync_model.objects.get.side_effect = get_sync
    sync_model.objects.select_for_update.return_value.get.side_effect = get_sync
    sync_model.objects.create.side_effect = lambda **kwargs: SimpleNamespace(**kwargs)
    monkeypatch.setattr(mutations, "EnvironmentSync", sync_model)
    monkeypatch.setattr(mutations, "transaction", MagicMock())

    accessible = {"env-1", "env-2"}
    monkeypatch.setattr(mutations, "user_can_access_app", MagicMock(return_value=True))
    monkeypatch.setattr(
        mutations,
        "user_can_access_environment",
        MagicMock(side_effect=lambda user_id, env_id: env_id in accessible),
    )
    permission = MagicMock(return_value=True)
    monkeypatch.setattr(mutations, "user_has_permission", permission)
    trigger = MagicMock()
    monkeypatch.setattr(mutations, "trigger_sync_tasks", trigger)
    cancel = MagicMock()
    monkeypatch.setattr(mutations, "cancel_sync_tasks", cancel)
    # (environment id, folder) of every source with secrets
    sources = {("env-1", "/"), ("env-1", "/backend"), ("env-2", "/"), ("env-2", "/backend")}
    secret_model = MagicMock()
    secret_model.objects.filter.side_effect = lambda environment, path, deleted_at: MagicMock(
        exists=lambda: (environment.id, path) in sources
    )
    monkeypatch.setattr(mutations, "Secret", secret_model)
    monkeypatch.setattr(
        mutations,
        "get_netlify_site",
        lambda credential_id, site_id: {
            "id": site_id,
            "name": "web",
            "account_id": "acct-1",
            "account_name": "Acme",
        },
    )

    def add_sync(
        sync_id="sync-1",
        service="vercel",
        options=None,
        env_id="env-1",
        credential_id="cred-1",
        is_active=True,
    ):
        environment = environments[env_id]
        sync = SimpleNamespace(
            id=sync_id,
            service=service,
            deleted_at=None,
            environment=environment,
            environment_id=environment.id,
            authentication=credentials.get(credential_id),
            authentication_id=credential_id,
            options=options if options is not None else dict(VERCEL_STORED),
            path="/",
            is_active=is_active,
            save=MagicMock(),
        )
        syncs.append(sync)
        return sync

    return SimpleNamespace(
        org=org,
        app=app,
        accessible=accessible,
        permission=permission,
        trigger=trigger,
        cancel=cancel,
        sources=sources,
        sync_model=sync_model,
        add_sync=add_sync,
    )


def _info():
    info = MagicMock()
    info.context.user.userId = USER_ID
    info.schema = schema.graphql_schema
    return info


def _update(sync_id="sync-1", **kwargs):
    return mutations.UpdateSync.mutate(None, _info(), sync_id=sync_id, **kwargs)


VERCEL_OPTIONS = {
    "teamId": "team-1",
    "teamName": "Acme",
    "projectId": "prj-1",
    "projectName": "web",
    "environment": "production",
    "secretType": "encrypted",
}
VERCEL_STORED = {
    "project": {"id": "prj-1", "name": "web"},
    "team": {"id": "team-1", "name": "Acme"},
    "environment": "production",
    "secret_type": "encrypted",
}


# ---- Access ---------------------------------------------------------------------------


def test_update_requires_access_to_the_syncs_environment(mocks):
    sync = mocks.add_sync()
    mocks.accessible.clear()

    with pytest.raises(GraphQLError, match="access to this environment"):
        _update(options={**VERCEL_OPTIONS, "environment": "preview"})

    sync.save.assert_not_called()


def test_update_requires_permission_to_update_integrations(mocks):
    sync = mocks.add_sync()
    mocks.permission.return_value = False

    with pytest.raises(GraphQLError, match="permission to update Integrations"):
        _update(options={**VERCEL_OPTIONS, "environment": "preview"})

    args, kwargs = mocks.permission.call_args
    assert args[1:] == ("update", "Integrations", mocks.org, True)
    assert kwargs == {"app": mocks.app}
    sync.save.assert_not_called()


def test_moving_to_another_environment_needs_access_to_it(mocks):
    sync = mocks.add_sync()
    mocks.accessible.discard("env-2")

    with pytest.raises(GraphQLError, match="access to this environment"):
        _update(env_id="env-2")

    sync.save.assert_not_called()


def test_a_sync_stays_in_its_app(mocks):
    sync = mocks.add_sync()
    mocks.accessible.add("env-x")

    with pytest.raises(GraphQLError, match="environment of its App"):
        _update(env_id="env-x")

    sync.save.assert_not_called()


def test_credentials_of_another_organisation_are_rejected(mocks):
    sync = mocks.add_sync()

    with pytest.raises(GraphQLError, match="does not belong to this organization"):
        _update(credential_id="cred-x")

    sync.save.assert_not_called()


def test_a_sync_without_credentials_needs_new_ones(mocks):
    sync = mocks.add_sync(credential_id=None)

    with pytest.raises(GraphQLError, match="Choose the credentials"):
        _update(path="/backend")

    sync.save.assert_not_called()


def test_credentials_the_service_cant_use_are_rejected(mocks):
    options = {
        "project_id": "my-project",
        "location": "global",
        "sync_mode": "individual",
        "prefix": "",
    }
    sync = mocks.add_sync(
        service="gcp_secret_manager", options=options, credential_id="cred-gcp"
    )

    with pytest.raises(GraphQLError, match="can't be used with GCP Secret Manager"):
        _update(credential_id="cred-aws")

    sync.save.assert_not_called()


# ---- Saving ---------------------------------------------------------------------------


def test_options_are_stored_as_on_create_and_the_sync_runs(mocks):
    sync = mocks.add_sync()

    result = _update(options={**VERCEL_OPTIONS, "environment": "preview"})

    assert sync.options == {**VERCEL_STORED, "environment": "preview"}
    sync.save.assert_called_once_with(update_fields=["options", "updated_at"])
    mocks.trigger.assert_called_once_with(sync)
    assert result.sync is sync


def test_only_what_changed_is_saved(mocks):
    sync = mocks.add_sync()

    _update(path="backend/", env_id="env-2", credential_id="cred-2", options=VERCEL_OPTIONS)

    assert sync.path == "/backend"
    assert sync.environment.id == "env-2"
    assert sync.authentication.id == "cred-2"
    assert sync.options == VERCEL_STORED
    sync.save.assert_called_once_with(
        update_fields=["environment", "path", "authentication", "updated_at"]
    )


def test_saving_the_same_settings_changes_nothing(mocks):
    sync = mocks.add_sync()

    _update(path="/", env_id="env-1", credential_id="cred-1", options=VERCEL_OPTIONS)

    sync.save.assert_not_called()
    mocks.trigger.assert_not_called()


def test_a_paused_sync_is_saved_but_not_run(mocks):
    sync = mocks.add_sync(is_active=False)

    _update(path="/backend")

    sync.save.assert_called_once_with(update_fields=["path", "updated_at"])
    mocks.trigger.assert_not_called()
    # Nor is a run that was queued before the pause, which holds the sync as it was
    mocks.cancel.assert_called_once_with(sync)


@pytest.mark.parametrize(
    "source", [{"path": "/empty"}, {"env_id": "env-2", "path": "/empty"}], ids=["folder", "env"]
)
def test_a_sync_isnt_moved_to_a_source_without_secrets(mocks, source):
    """Most services take a sync of no secrets as "delete everything"."""
    sync = mocks.add_sync()

    with pytest.raises(GraphQLError, match="no secrets in this environment and folder"):
        _update(**source)

    sync.save.assert_not_called()
    mocks.trigger.assert_not_called()


def test_a_sync_whose_own_source_is_empty_can_still_be_edited(mocks):
    sync = mocks.add_sync()
    mocks.sources.clear()

    _update(credential_id="cred-2", options={**VERCEL_OPTIONS, "environment": "preview"})

    sync.save.assert_called_once_with(
        update_fields=["authentication", "options", "updated_at"]
    )


# ---- Options --------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("options", "message"),
    [
        ({**VERCEL_OPTIONS, "repoName": "web"}, "Unknown sync option: repoName"),
        ({**VERCEL_OPTIONS, "envId": "env-2"}, "Unknown sync option: envId"),
        (
            {k: v for k, v in VERCEL_OPTIONS.items() if k != "teamId"},
            "Missing sync options: teamId",
        ),
        ({**VERCEL_OPTIONS, "teamId": 7}, "String cannot represent a non string value"),
        ("production", "must be an object"),
    ],
)
def test_options_are_checked_against_the_create_arguments(mocks, options, message):
    sync = mocks.add_sync()

    with pytest.raises(GraphQLError, match=message):
        _update(options=options)

    sync.save.assert_not_called()


def test_options_go_through_the_services_validation(mocks):
    options = {
        "applicationUuid": "abcd1234efgh5678ijkl9012",
        "applicationName": "web",
    }
    stored = {
        "application_uuid": "abcd1234efgh5678ijkl9012",
        "application_name": "web",
        "sync_preview": False,
    }
    sync = mocks.add_sync(service="coolify", options=stored)

    with pytest.raises(GraphQLError, match="Invalid Coolify application id"):
        _update(options={**options, "applicationUuid": "../evil"})

    sync.save.assert_not_called()


def test_a_sync_can_clash_with_others_but_not_itself(mocks):
    mocks.add_sync()
    other = mocks.add_sync(
        sync_id="sync-2", options={**VERCEL_STORED, "environment": "preview"}
    )

    with pytest.raises(GraphQLError, match="already exists for this Vercel project"):
        _update(sync_id="sync-1", options={**VERCEL_OPTIONS, "environment": "preview"})

    _update(sync_id="sync-2", options={**VERCEL_OPTIONS, "environment": "development"})
    other.save.assert_called_once()


def test_conflicts_are_checked_with_the_new_credentials(mocks):
    """An AWS secret is told apart by the credentials' account and region."""
    stored = {"secret_name": "web/production"}
    mocks.add_sync(service="aws_secrets_manager", options=stored, credential_id="cred-aws")
    other = mocks.add_sync(
        sync_id="sync-2",
        service="aws_secrets_manager",
        options=stored,
        credential_id="cred-1",
    )

    with pytest.raises(GraphQLError, match="already synced with this AWS Secret"):
        _update(sync_id="sync-2", credential_id="cred-aws")

    other.save.assert_not_called()


def test_an_optional_option_left_out_takes_its_default_as_for_a_new_sync(mocks):
    """The options are the whole of them: stored ones aren't in the shape to fill gaps."""
    stored = {"repo_name": "web", "owner": "acme", "environment_name": "production"}
    sync = mocks.add_sync(service="github_actions", options=stored)

    _update(options={"repoName": "web", "owner": "acme"})

    assert sync.options == {"repo_name": "web", "owner": "acme"}


def test_a_new_token_for_the_same_gitlab_instance_is_not_held_up(mocks, monkeypatch):
    stored = {
        "resource_path": "acme/web",
        "resource_id": "42",
        "is_group": False,
        "masked": False,
        "protected": False,
        "environment_scope": "*",
    }
    sync = mocks.add_sync(service="gitlab_ci", options=stored)
    host_change = MagicMock()
    monkeypatch.setattr(mutations, "check_gitlab_host_change", host_change)
    monkeypatch.setattr(mutations, "get_gitlab_host", lambda credentials: "gitlab.com")
    monkeypatch.setattr(mutations, "get_sync_gitlab_host", lambda sync: "gitlab.com")
    mutations.ProviderCredentials.integrations.get(id="cred-2").credentials = {}

    _update(credential_id="cred-2")

    host_change.assert_called_once()
    assert host_change.call_args.args[:2] == ([sync], "gitlab.com")
    sync.save.assert_called_once_with(update_fields=["authentication", "updated_at"])
    assert sync.options["resource_id"] == "42"


def test_credentials_for_another_gitlab_instance_leave_the_project_to_be_found_by_its_path(
    mocks, monkeypatch
):
    """An ID is one instance's own: on another it is some other project's."""
    stored = {
        "resource_path": "acme/web",
        "resource_id": "42",
        "is_group": False,
        "masked": False,
        "protected": False,
        "environment_scope": "*",
    }
    sync = mocks.add_sync(service="gitlab_ci", options=dict(stored))
    monkeypatch.setattr(mutations, "check_gitlab_host_change", MagicMock())
    monkeypatch.setattr(mutations, "get_gitlab_host", lambda credentials: "gitlab.example.com")
    monkeypatch.setattr(mutations, "get_sync_gitlab_host", lambda sync: "gitlab.com")
    mutations.ProviderCredentials.integrations.get(id="cred-2").credentials = {}

    _update(credential_id="cred-2")

    sync.save.assert_called_once_with(
        update_fields=["authentication", "options", "updated_at"]
    )
    assert sync.options == {key: stored[key] for key in stored if key != "resource_id"}


def test_syncs_from_before_environment_scopes_keep_their_options(mocks, monkeypatch):
    """Two of them to one project could always be combined, and still can: only an edit of a
    sync's GitLab settings gives it a scope, and checks it against the other."""
    stored = {
        "resource_path": "acme/web",
        "resource_id": "42",
        "is_group": False,
        "masked": False,
        "protected": False,
    }
    sync = mocks.add_sync(service="gitlab_ci", options=dict(stored))
    mocks.add_sync(sync_id="sync-2", service="gitlab_ci", options=dict(stored), env_id="env-2")
    monkeypatch.setattr(mutations, "get_gitlab_host", lambda credentials: "gitlab.com")
    monkeypatch.setattr(mutations, "get_sync_gitlab_host", lambda sync: "gitlab.com")
    mutations.ProviderCredentials.integrations.get(id="cred-2").credentials = {}

    _update(path="/backend", credential_id="cred-2")

    assert sync.options == stored
    sync.save.assert_called_once_with(update_fields=["path", "authentication", "updated_at"])


@pytest.mark.parametrize(
    ("service", "stored"),
    [
        ("gcp_secret_manager", {"project_id": "my-project", "location": "global"}),
        ("github_dependabot", {"org": "acme", "org_sync": True}),
    ],
)
def test_new_credentials_are_checked_with_options_stored_in_an_older_shape(
    mocks, service, stored
):
    mocks.add_sync(service=service, options=dict(stored), credential_id="cred-gcp")
    other = mocks.add_sync(
        sync_id="sync-2", service=service, options=dict(stored), env_id="env-2"
    )

    with pytest.raises(GraphQLError, match="already"):
        _update(sync_id="sync-2", credential_id="cred-gcp")

    other.save.assert_not_called()


# ---- Every service --------------------------------------------------------------------


# (service, create arguments, the same as updateSync options, what's stored)
SERVICE_CASES = [
    (
        "cloudflare_pages",
        {"project_name": "site", "deployment_id": "dep-1", "project_env": "production"},
        {"projectName": "site", "deploymentId": "dep-1", "projectEnv": "production"},
        {"project_name": "site", "deployment_id": "dep-1", "environment": "production"},
    ),
    (
        "cloudflare_workers",
        {"worker_name": "api"},
        {"workerName": "api"},
        {"worker_name": "api"},
    ),
    (
        "aws_secrets_manager",
        {"secret_name": "web/production", "kms_id": "alias/phase"},
        {"secretName": "web/production", "kmsId": "alias/phase"},
        {"secret_name": "web/production", "kms_id": "alias/phase"},
    ),
    (
        "aws_parameter_store",
        {
            "region": "us-east-1",
            "parameter_path": "web/production/",
            "kms_key_id": "alias/phase",
            "config_as_string": True,
        },
        {
            "region": "us-east-1",
            "parameterPath": "web/production/",
            "kmsKeyId": "alias/phase",
            "configAsString": True,
        },
        {
            "region": "us-east-1",
            "parameter_path": "/web/production",
            "config_as_string": True,
            "kms_key_id": "alias/phase",
        },
    ),
    (
        "github_actions",
        {"repo_name": "web", "owner": "acme", "environment_name": "production"},
        {"repoName": "web", "owner": "acme", "environmentName": "production"},
        {"repo_name": "web", "owner": "acme", "environment_name": "production"},
    ),
    (
        "github_dependabot",
        {"owner": "acme", "org_sync": True, "repo_visibility": "private"},
        {"owner": "acme", "orgSync": True, "repoVisibility": "private"},
        {"org": "acme", "org_sync": True, "visibility": "private"},
    ),
    (
        "hashicorp_vault",
        {"engine": "kv/", "vault_path": "web/production"},
        {"engine": "kv/", "vaultPath": "web/production"},
        {"engine": "kv/", "path": "web/production"},
    ),
    (
        "hashicorp_nomad",
        {"nomad_path": "web/production", "nomad_namespace": "default"},
        {"nomadPath": "web/production", "nomadNamespace": "default"},
        {"path": "web/production", "namespace": "default"},
    ),
    (
        "gitlab_ci",
        {
            "resource_path": "acme/web",
            "resource_id": "42",
            "is_group": False,
            "masked": True,
            "protected": False,
            "environment_scope": " review/* ",
        },
        {
            "resourcePath": "acme/web",
            "resourceId": "42",
            "isGroup": False,
            "masked": True,
            "protected": False,
            "environmentScope": " review/* ",
        },
        {
            "resource_path": "acme/web",
            "resource_id": "42",
            "is_group": False,
            "masked": True,
            "protected": False,
            "environment_scope": "review/*",
        },
    ),
    (
        "railway",
        {
            "railway_project": SimpleNamespace(id="p-1", name="web"),
            "railway_environment": SimpleNamespace(id="e-1", name="production"),
            "railway_service": SimpleNamespace(id="s-1", name="api"),
        },
        {
            "railwayProject": {"id": "p-1", "name": "web"},
            "railwayEnvironment": {"id": "e-1", "name": "production"},
            "railwayService": {"id": "s-1", "name": "api"},
        },
        {
            "project": {"id": "p-1", "name": "web"},
            "environment": {"id": "e-1", "name": "production"},
            "service": {"id": "s-1", "name": "api"},
        },
    ),
    (
        "supabase_edge_functions",
        {"project_ref": "abcd", "project_name": "web"},
        {"projectRef": "abcd", "projectName": "web"},
        {"project_ref": "abcd", "project_name": "web"},
    ),
    (
        "coolify",
        {
            "application_uuid": "abcd1234efgh5678ijkl9012",
            "application_name": "web",
            "sync_preview": True,
        },
        {
            "applicationUuid": "abcd1234efgh5678ijkl9012",
            "applicationName": "web",
            "syncPreview": True,
        },
        {
            "application_uuid": "abcd1234efgh5678ijkl9012",
            "application_name": "web",
            "sync_preview": True,
        },
    ),
    (
        "vercel",
        {
            "team_id": "team-1",
            "team_name": "Acme",
            "project_id": "prj-1",
            "project_name": "web",
        },
        {"teamId": "team-1", "teamName": "Acme", "projectId": "prj-1", "projectName": "web"},
        VERCEL_STORED,
    ),
    (
        "render",
        {
            "resource_id": "srv-1",
            "resource_name": "api",
            "resource_type": RenderResourceType.SERVICE,
            "secret_file_name": ".env",
        },
        {
            "resourceId": "srv-1",
            "resourceName": "api",
            "resourceType": "SERVICE",
            "secretFileName": ".env",
        },
        {
            "resource_id": "srv-1",
            "resource_name": "api",
            "resource_type": "service",
            "secret_file_name": ".env",
        },
    ),
    (
        "netlify",
        {"site_id": "site-1", "context": "branch", "branch": " staging ", "secret": True},
        {"siteId": "site-1", "context": "branch", "branch": " staging ", "secret": True},
        {
            "account": {"id": "acct-1", "name": "Acme"},
            "site": {"id": "site-1", "name": "web"},
            "context": "branch",
            "secret": True,
            "branch": "staging",
        },
    ),
    (
        "azure_key_vault",
        {
            "vault_uri": "https://acme.vault.azure.net/",
            "sync_mode": "blob",
            "secret_name": "web-production",
        },
        {
            "vaultUri": "https://acme.vault.azure.net/",
            "syncMode": "blob",
            "secretName": "web-production",
        },
        {
            "vault_uri": "https://acme.vault.azure.net",
            "sync_mode": "blob",
            "secret_name": "web-production",
        },
    ),
    (
        "gcp_secret_manager",
        {
            "project_id": "my-project",
            "location": "global",
            "sync_mode": "individual",
            "prefix": "PROD_",
        },
        {
            "projectId": "my-project",
            "location": "global",
            "syncMode": "individual",
            "prefix": "PROD_",
        },
        {
            "project_id": "my-project",
            "location": "global",
            "sync_mode": "individual",
            "prefix": "PROD_",
        },
    ),
]


def test_every_service_can_be_edited():
    assert {case[0] for case in SERVICE_CASES} == set(mutations.SYNC_MUTATIONS)


@pytest.mark.parametrize(
    "mutation", mutations.SYNC_MUTATIONS.values(), ids=lambda m: m.service
)
def test_options_are_built_from_all_of_the_create_arguments(mutation):
    arguments = set(to_arguments(mutation._meta.arguments))
    assert set(signature(mutation.build_options).parameters) == (
        arguments - set(mutations.SYNC_TARGET_ARGUMENTS)
    )


@pytest.mark.parametrize(
    ("service", "create_arguments", "options", "stored"),
    SERVICE_CASES,
    ids=[case[0] for case in SERVICE_CASES],
)
def test_create_and_update_store_the_same_options(
    mocks, service, create_arguments, options, stored
):
    credential_id = {
        "gcp_secret_manager": "cred-gcp",
        "aws_parameter_store": "cred-aws",
        "netlify": "cred-netlify",
    }.get(service, "cred-1")
    create = mutations.SYNC_MUTATIONS[service]

    created = create.mutate(
        None,
        _info(),
        env_id="env-1",
        path="/",
        credential_id=credential_id,
        **create_arguments,
    ).sync

    assert created.service == service
    assert created.options == stored

    sync = mocks.add_sync(
        sync_id="sync-edit",
        service=service,
        options={"legacy": True},
        credential_id=credential_id,
    )
    _update(sync_id="sync-edit", options=options)

    assert sync.options == stored
