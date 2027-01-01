"""Managing an organisation's tags: create, rename, recolor, delete and merge.

Deleting or merging a tag reaches every secret that carries it, in any app of
the organisation. Each of those secrets gets a new version and an update
event, so its history shows who changed its tags and when.
"""

from types import SimpleNamespace
from uuid import uuid4

import pytest
from django.test import RequestFactory
from django.utils import timezone
from graphql import GraphQLError

from api.models import (
    App,
    AuditEvent,
    CustomUser,
    Environment,
    EnvironmentKey,
    Organisation,
    OrganisationMember,
    Role,
    Secret,
    SecretEvent,
    SecretTag,
)
from backend.graphene.mutations.environment import BulkEditSecretMutation
from backend.graphene.mutations.tags import (
    CreateSecretTagMutation,
    DeleteSecretTagMutation,
    MergeSecretTagsMutation,
    UpdateSecretTagMutation,
)
from backend.schema import schema

pytestmark = pytest.mark.django_db

RED, GREEN = "#ef4444", "#10b981"


def _organisation():
    return Organisation.objects.create(
        name=f"Tags {uuid4().hex[:10]}", identity_key="00" * 32
    )


def _member(organisation, managed_key="owner", permissions=None):
    """A member with a managed role, or with a custom role when ``permissions``
    (the organisation permissions of the role) is given."""
    if permissions is None:
        role = Role.objects.create(
            organisation=organisation,
            name=f"{managed_key} {uuid4().hex[:6]}",
            is_default=True,
            managed_key=managed_key,
        )
    else:
        role = Role.objects.create(
            organisation=organisation,
            name=f"custom {uuid4().hex[:6]}",
            permissions={"permissions": permissions, "app_permissions": {}},
        )
    user = CustomUser.objects.create_user(
        username=f"tags-{uuid4().hex[:10]}", email=f"tags-{uuid4().hex[:10]}@example.com"
    )
    return OrganisationMember.objects.create(
        organisation=organisation, user=user, role=role
    )


def _info(member):
    request = RequestFactory().post("/graphql/")
    request.user = member.user
    return SimpleNamespace(context=request)


def _environment(organisation, app_name="orders"):
    app = App.objects.create(
        organisation=organisation,
        name=app_name,
        identity_key="00" * 32,
        app_token="00" * 32,
        app_seed="00",
        wrapped_key_share="00",
    )
    return Environment.objects.create(
        app=app,
        name="Development",
        env_type="dev",
        index=0,
        identity_key="00" * 32,
        wrapped_seed="00",
        wrapped_salt="00",
    )


def _secret(environment, key, *tags):
    secret = Secret.objects.create(
        environment=environment, key=key, key_digest=key, value="value", comment=""
    )
    secret.tags.set(tags)
    return secret


def _tag(organisation, name, color=RED):
    return SecretTag.objects.create(organisation=organisation, name=name, color=color)


def _tag_names(secret):
    return sorted(tag.name for tag in secret.tags.all())


@pytest.fixture
def org():
    space = SimpleNamespace(organisation=_organisation())
    space.owner = _member(space.organisation)
    space.info = _info(space.owner)
    return space


def _create(info, organisation, name, color=RED):
    return CreateSecretTagMutation.mutate(None, info, organisation.id, name, color).tag


def _audit_events(organisation):
    return list(
        AuditEvent.objects.filter(
            organisation=organisation, resource_type=AuditEvent.TAG
        ).order_by("timestamp")
    )


# --- Create -----------------------------------------------------------------


def test_create_stores_a_clean_name_and_logs_it(org):
    tag = _create(org.info, org.organisation, "  payment   gateway ", "#EF4444")

    assert (tag.name, tag.color) == ("payment gateway", "#ef4444")
    (event,) = _audit_events(org.organisation)
    assert event.event_type == AuditEvent.CREATE
    assert event.resource_id == str(tag.id)
    assert event.actor_id == str(org.owner.id)
    assert event.resource_metadata == {"name": "payment gateway", "color": "#ef4444"}


@pytest.mark.parametrize(
    ("name", "color", "message"),
    [
        ("   ", RED, "can't be empty"),
        ("t" * 65, RED, "longer than 64"),
        ("api,web", RED, "comma"),
        ("api", "red", "hex value"),
    ],
)
def test_create_refuses_a_bad_name_or_color(org, name, color, message):
    with pytest.raises(GraphQLError, match=message):
        _create(org.info, org.organisation, name, color)

    assert not SecretTag.objects.filter(organisation=org.organisation).exists()


def test_create_refuses_a_name_that_differs_only_by_case(org):
    _create(org.info, org.organisation, "Database")

    with pytest.raises(GraphQLError, match='A tag named "Database" already exists'):
        _create(org.info, org.organisation, "database")


def test_a_name_is_free_again_once_its_tag_is_deleted_or_in_another_organisation(org):
    _tag(_organisation(), "database")
    deleted = _create(org.info, org.organisation, "database")
    DeleteSecretTagMutation.mutate(None, org.info, deleted.id)

    again = _create(org.info, org.organisation, "database")

    assert again.id != deleted.id


def test_any_member_can_create_but_a_stranger_cannot(org):
    developer = _member(org.organisation, "developer")
    stranger = _member(_organisation())

    assert _create(_info(developer), org.organisation, "api").name == "api"
    with pytest.raises(GraphQLError, match="permission"):
        _create(_info(stranger), org.organisation, "web")


# --- Update -----------------------------------------------------------------


def test_update_renames_and_recolors_and_logs_what_changed(org):
    tag = _tag(org.organisation, "db")

    updated = UpdateSecretTagMutation.mutate(
        None, org.info, tag.id, name="database", color=GREEN
    ).tag

    assert (updated.name, updated.color) == ("database", GREEN)
    (event,) = _audit_events(org.organisation)
    assert event.event_type == AuditEvent.UPDATE
    assert event.old_values == {"name": "db", "color": RED}
    assert event.new_values == {"name": "database", "color": GREEN}
    assert event.description == 'Renamed tag "db" to "database"'


def test_update_keeps_what_is_left_out_and_logs_nothing_when_nothing_changes(org):
    tag = _tag(org.organisation, "db")

    UpdateSecretTagMutation.mutate(None, org.info, tag.id, color=GREEN)
    tag.refresh_from_db()
    assert (tag.name, tag.color) == ("db", GREEN)

    UpdateSecretTagMutation.mutate(None, org.info, tag.id, name="db", color=GREEN)
    assert len(_audit_events(org.organisation)) == 1


def test_a_rename_keeps_the_tag_on_its_secrets_without_touching_them(org):
    tag = _tag(org.organisation, "db")
    secret = _secret(_environment(org.organisation), "DB_URL", tag)

    UpdateSecretTagMutation.mutate(None, org.info, tag.id, name="database")

    secret.refresh_from_db()
    assert (secret.version, _tag_names(secret)) == (1, ["database"])
    assert not SecretEvent.objects.filter(secret=secret).exists()


def test_update_refuses_another_tags_name_but_allows_recasing_its_own(org):
    _tag(org.organisation, "Database")
    tag = _tag(org.organisation, "db")

    with pytest.raises(GraphQLError, match='A tag named "Database" already exists'):
        UpdateSecretTagMutation.mutate(None, org.info, tag.id, name="DATABASE")

    assert UpdateSecretTagMutation.mutate(None, org.info, tag.id, name="DB").tag.name == "DB"


def test_update_refuses_a_bad_name_or_color(org):
    tag = _tag(org.organisation, "db")

    with pytest.raises(GraphQLError, match="comma"):
        UpdateSecretTagMutation.mutate(None, org.info, tag.id, name="a,b")
    with pytest.raises(GraphQLError, match="hex value"):
        UpdateSecretTagMutation.mutate(None, org.info, tag.id, color="")


@pytest.mark.parametrize(
    ("role", "allowed"),
    [
        ({"managed_key": "admin"}, True),
        ({"managed_key": "manager"}, True),
        ({"managed_key": "developer"}, False),
        ({"managed_key": "service"}, False),
        ({"permissions": {"Tags": ["update"]}}, True),
        ({"permissions": {"Tags": ["delete"]}}, False),
        ({"permissions": {}}, False),
    ],
)
def test_update_needs_the_tags_update_permission(org, role, allowed):
    tag = _tag(org.organisation, "db")
    info = _info(_member(org.organisation, **role))

    if allowed:
        UpdateSecretTagMutation.mutate(None, info, tag.id, name="database")
    else:
        with pytest.raises(GraphQLError, match="permission to update tags"):
            UpdateSecretTagMutation.mutate(None, info, tag.id, name="database")

    tag.refresh_from_db()
    assert tag.name == ("database" if allowed else "db")


def test_a_deleted_tag_or_another_organisations_tag_is_not_found(org):
    theirs = _tag(_organisation(), "db")
    deleted = _tag(org.organisation, "old")
    DeleteSecretTagMutation.mutate(None, org.info, deleted.id)

    for tag_id in (theirs.id, deleted.id, "no-such-tag"):
        with pytest.raises(GraphQLError, match="Tag not found"):
            UpdateSecretTagMutation.mutate(None, org.info, tag_id, name="mine")
        with pytest.raises(GraphQLError, match="Tag not found"):
            DeleteSecretTagMutation.mutate(None, org.info, tag_id)

    theirs.refresh_from_db()
    assert (theirs.name, theirs.deleted_at) == ("db", None)


# --- Delete -----------------------------------------------------------------


def test_delete_takes_the_tag_off_every_secret_and_keeps_their_history(org):
    doomed = _tag(org.organisation, "legacy")
    kept = _tag(org.organisation, "database")
    orders = _secret(_environment(org.organisation, "orders"), "DB_URL", doomed, kept)
    billing = _secret(_environment(org.organisation, "billing"), "API_KEY", doomed)
    untouched = _secret(orders.environment, "PORT", kept)
    # What the secret looked like when it was last written
    before = SecretEvent.objects.create(
        secret=orders,
        environment=orders.environment,
        key=orders.key,
        key_digest=orders.key_digest,
        value=orders.value,
        version=1,
        comment="",
        event_type=SecretEvent.UPDATE,
    )
    before.tags.set([doomed, kept])

    result = DeleteSecretTagMutation.mutate(None, org.info, doomed.id)

    assert (result.ok, result.secrets_updated) == (True, 2)
    doomed.refresh_from_db()
    assert doomed.deleted_at is not None
    for secret, tags in ((orders, ["database"]), (billing, [])):
        secret.refresh_from_db()
        assert (secret.version, _tag_names(secret)) == (2, tags)
        event = SecretEvent.objects.get(secret=secret, version=2)
        assert event.event_type == SecretEvent.UPDATE
        assert str(event.user_id) == str(org.owner.id)
        assert sorted(tag.name for tag in event.tags.all()) == tags
    untouched.refresh_from_db()
    assert (untouched.version, _tag_names(untouched)) == (1, ["database"])
    assert not SecretEvent.objects.filter(secret=untouched).exists()
    assert sorted(tag.name for tag in before.tags.all()) == ["database", "legacy"]


def test_delete_logs_the_tag_and_how_many_secrets_it_was_on(org):
    tag = _tag(org.organisation, "legacy")
    _secret(_environment(org.organisation), "DB_URL", tag)

    DeleteSecretTagMutation.mutate(None, org.info, tag.id)

    (event,) = _audit_events(org.organisation)
    assert event.event_type == AuditEvent.DELETE
    assert event.resource_id == str(tag.id)
    assert event.resource_metadata == {"name": "legacy", "color": RED, "secrets_updated": 1}
    assert event.description == 'Deleted tag "legacy" and removed it from 1 secret'


def test_delete_also_clears_deleted_secrets_without_giving_them_events(org):
    tag = _tag(org.organisation, "legacy")
    gone = _secret(_environment(org.organisation), "OLD", tag)
    Secret.objects.filter(id=gone.id).update(deleted_at=timezone.now())

    result = DeleteSecretTagMutation.mutate(None, org.info, tag.id)

    gone.refresh_from_db()
    assert result.secrets_updated == 0
    assert (gone.version, _tag_names(gone)) == (1, [])
    assert not SecretEvent.objects.filter(secret=gone).exists()


@pytest.mark.parametrize(
    ("role", "allowed"),
    [
        ({"managed_key": "manager"}, True),
        ({"managed_key": "developer"}, False),
        ({"permissions": {"Tags": ["delete"]}}, True),
        ({"permissions": {"Tags": ["update"]}}, False),
    ],
)
def test_delete_needs_the_tags_delete_permission(org, role, allowed):
    tag = _tag(org.organisation, "legacy")
    secret = _secret(_environment(org.organisation), "DB_URL", tag)
    info = _info(_member(org.organisation, **role))

    if allowed:
        DeleteSecretTagMutation.mutate(None, info, tag.id)
    else:
        with pytest.raises(GraphQLError, match="permission to delete tags"):
            DeleteSecretTagMutation.mutate(None, info, tag.id)

    tag.refresh_from_db()
    assert (tag.deleted_at is not None) == allowed
    assert _tag_names(secret) == ([] if allowed else ["legacy"])


# --- Merge ------------------------------------------------------------------


def test_merge_moves_secrets_onto_the_target_and_deletes_the_sources(org):
    target = _tag(org.organisation, "database")
    lower = _tag(org.organisation, "db")
    upper = _tag(org.organisation, "DB")
    other = _tag(org.organisation, "api")
    env = _environment(org.organisation)
    only_source = _secret(env, "A", lower, other)
    both_sources = _secret(env, "B", lower, upper)
    source_and_target = _secret(env, "C", upper, target)
    only_target = _secret(env, "D", target)

    result = MergeSecretTagsMutation.mutate(
        None, org.info, [lower.id, upper.id], target.id
    )

    assert result.secrets_updated == 3
    assert str(result.tag.id) == str(target.id)
    assert (result.tag.secret_count, result.tag.app_count) == (4, 1)
    assert _tag_names(only_source) == ["api", "database"]
    assert _tag_names(both_sources) == ["database"]
    assert _tag_names(source_and_target) == ["database"]
    for secret in (only_source, both_sources, source_and_target):
        secret.refresh_from_db()
        assert secret.version == 2
        event = SecretEvent.objects.get(secret=secret, version=2)
        assert "database" in [tag.name for tag in event.tags.all()]
    only_target.refresh_from_db()
    assert only_target.version == 1
    assert not SecretEvent.objects.filter(secret=only_target).exists()
    live = SecretTag.objects.filter(organisation=org.organisation, deleted_at=None)
    assert sorted(tag.name for tag in live) == ["api", "database"]


def test_merge_logs_each_source_and_the_target(org):
    target = _tag(org.organisation, "database")
    source = _tag(org.organisation, "db")
    _secret(_environment(org.organisation), "A", source)

    MergeSecretTagsMutation.mutate(None, org.info, [source.id], target.id)

    deleted, updated = _audit_events(org.organisation)
    assert (deleted.event_type, deleted.resource_id) == (AuditEvent.DELETE, str(source.id))
    assert deleted.resource_metadata["merged_into"] == {
        "id": str(target.id),
        "name": "database",
    }
    assert deleted.description == 'Merged tag "db" into "database"'
    assert (updated.event_type, updated.resource_id) == (AuditEvent.UPDATE, str(target.id))
    assert updated.resource_metadata["secrets_updated"] == 1
    assert updated.description == 'Merged "db" into tag "database", updating 1 secret'


def test_merge_refuses_tags_it_cannot_merge(org):
    target = _tag(org.organisation, "database")
    source = _tag(org.organisation, "db")
    theirs = _tag(_organisation(), "db")
    deleted = _tag(org.organisation, "old")
    DeleteSecretTagMutation.mutate(None, org.info, deleted.id)

    for sources, message in (
        ([], "at least one"),
        ([target.id], "into itself"),
        ([source.id, target.id], "into itself"),
        ([theirs.id], "Tag not found"),
        ([source.id, deleted.id], "Tag not found"),
    ):
        with pytest.raises(GraphQLError, match=message):
            MergeSecretTagsMutation.mutate(None, org.info, sources, target.id)
    with pytest.raises(GraphQLError, match="Tag not found"):
        MergeSecretTagsMutation.mutate(None, org.info, [source.id], theirs.id)

    for tag in (target, source, theirs):
        tag.refresh_from_db()
        assert tag.deleted_at is None


@pytest.mark.parametrize(
    ("permissions", "allowed"),
    [
        ({"Tags": ["update", "delete"]}, True),
        ({"Tags": ["update"]}, False),
        ({"Tags": ["delete"]}, False),
    ],
)
def test_merge_needs_both_tags_permissions(org, permissions, allowed):
    target = _tag(org.organisation, "database")
    source = _tag(org.organisation, "db")
    info = _info(_member(org.organisation, permissions=permissions))

    if allowed:
        MergeSecretTagsMutation.mutate(None, info, [source.id], target.id)
    else:
        with pytest.raises(GraphQLError, match="permission to (update|delete) tags"):
            MergeSecretTagsMutation.mutate(None, info, [source.id], target.id)

    source.refresh_from_db()
    assert (source.deleted_at is not None) == allowed


# --- The tag list -----------------------------------------------------------

TAGS_QUERY = """
query Tags($orgId: ID!) {
  secretTags(orgId: $orgId) { name secretCount appCount }
}
"""


def _tags(member, organisation, query=TAGS_QUERY):
    result = schema.execute(
        query,
        variable_values={"orgId": str(organisation.id)},
        context_value=_info(member).context,
    )
    assert result.errors is None, result.errors
    return result.data["secretTags"]


def test_the_list_sorts_by_name_and_counts_only_secrets_still_in_use(org):
    database = _tag(org.organisation, "database")
    api = _tag(org.organisation, "API")
    _tag(org.organisation, "unused")
    _tag(_organisation(), "theirs")
    deleted = _tag(org.organisation, "deleted")
    DeleteSecretTagMutation.mutate(None, org.info, deleted.id)

    orders = _environment(org.organisation, "orders")
    billing = _environment(org.organisation, "billing")
    doomed = _environment(org.organisation, "doomed")
    _secret(orders, "A", database, api)
    _secret(orders, "B", database)
    _secret(billing, "C", database)
    gone = _secret(billing, "D", database)
    Secret.objects.filter(id=gone.id).update(deleted_at=timezone.now())
    _secret(doomed, "E", database)
    App.objects.filter(id=doomed.app_id).update(deleted_at=timezone.now())

    assert _tags(org.owner, org.organisation) == [
        {"name": "API", "secretCount": 1, "appCount": 1},
        {"name": "database", "secretCount": 3, "appCount": 2},
        {"name": "unused", "secretCount": 0, "appCount": 0},
    ]


def test_the_list_skips_the_usage_query_when_counts_are_not_asked_for(
    org, django_assert_num_queries
):
    _tag(org.organisation, "database")
    names_only = "query Tags($orgId: ID!) { secretTags(orgId: $orgId) { id name color } }"

    # The membership check, then the tags
    with django_assert_num_queries(2) as queries:
        tags = _tags(org.owner, org.organisation, names_only)

    assert [tag["name"] for tag in tags] == ["database"]
    assert "COUNT(" not in queries[-1]["sql"]


# --- Secrets written with a stale tag list -----------------------------------


def test_a_secret_edit_ignores_deleted_tags_and_other_organisations_tags(org):
    live = _tag(org.organisation, "database")
    deleted = _tag(org.organisation, "legacy")
    DeleteSecretTagMutation.mutate(None, org.info, deleted.id)
    theirs = _tag(_organisation(), "theirs")
    secret = _secret(_environment(org.organisation), "DB_URL")
    secret.environment.app.members.add(org.owner)
    EnvironmentKey.objects.create(
        environment=secret.environment,
        user=org.owner,
        identity_key="00" * 32,
        wrapped_seed="00",
        wrapped_salt="00",
    )

    BulkEditSecretMutation.mutate(
        None,
        org.info,
        [
            SimpleNamespace(
                id=secret.id,
                path="/",
                key=secret.key,
                key_digest=secret.key_digest,
                value=secret.value,
                comment="",
                tags=[live.id, deleted.id, theirs.id],
                type=None,
            )
        ],
    )

    assert _tag_names(secret) == ["database"]
