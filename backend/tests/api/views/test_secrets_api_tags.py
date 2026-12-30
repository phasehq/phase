"""Tags in the public secrets API are named, not identified: a name finds the
organisation's tag in any letter case, and never one that has been deleted."""

import pytest
from django.utils import timezone
from rest_framework.test import APIClient

from api.models import Environment, SecretTag
from tests.api.agents.app_secrets import lab, put_secret, secrets_url  # noqa: F401

pytestmark = pytest.mark.django_db


@pytest.fixture
def api(lab):
    client = APIClient()
    client.force_authenticate(
        user=lab.approver.user,
        token={
            "auth_type": "User",
            "org_member": lab.approver,
            "service_account": None,
            "service_account_token": None,
            "agent": None,
            "agent_token": None,
            "workflow": None,
            "organisation": lab.organisation,
            "environment": Environment.objects.get(pk=lab.dev.pk),
            "app": lab.app,
        },
    )
    lab.client = client
    return lab


def _tag(lab, name, **fields):
    return SecretTag.objects.create(
        organisation=lab.organisation, name=name, color="#ef4444", **fields
    )


def _tagged(lab, key, *tags):
    secret = put_secret(lab.dev, key, "value")
    secret.tags.set(tags)
    return secret


def _keys(lab, **query):
    response = lab.client.get(secrets_url(lab.app, "Development", **query))
    assert response.status_code == 200, response.content
    return sorted(secret["key"] for secret in response.json())


def _live_tag_names(lab):
    return sorted(
        SecretTag.objects.filter(
            organisation=lab.organisation, deleted_at=None
        ).values_list("name", flat=True)
    )


def test_a_tag_filter_matches_names_in_any_letter_case(api):
    _tagged(api, "DB_URL", _tag(api, "Database"))
    _tagged(api, "API_KEY", _tag(api, "api"))
    _tagged(api, "PORT")

    assert _keys(api, tags="database") == ["DB_URL"]
    assert _keys(api, tags="DATABASE, API") == ["API_KEY", "DB_URL"]
    assert _keys(api, tags="unknown") == []


def test_a_secret_carrying_two_of_the_filtered_tags_comes_back_once(api):
    _tagged(api, "DB_URL", _tag(api, "database"), _tag(api, "Database"), _tag(api, "api"))

    assert _keys(api, tags="database,api") == ["DB_URL"]


def test_a_deleted_tag_matches_nothing_and_is_not_listed_on_a_secret(api):
    deleted = _tag(api, "legacy", deleted_at=timezone.now())
    # Left behind by a write that raced the deletion
    _tagged(api, "DB_URL", deleted, _tag(api, "database"))

    assert _keys(api, tags="legacy") == []
    response = api.client.get(secrets_url(api.app, "Development"))
    assert [secret["tags"] for secret in response.json()] == [["database"]]


def test_a_write_reuses_a_tag_whose_name_differs_only_by_case(api):
    existing = _tag(api, "Database")

    response = api.client.post(
        secrets_url(api.app, "Development"),
        {"secrets": [{"key": "DB_URL", "value": "one", "tags": ["DATABASE", "api"]}]},
        format="json",
    )

    assert response.status_code == 200, response.content
    assert sorted(response.json()[0]["tags"]) == ["Database", "api"]
    assert _live_tag_names(api) == ["Database", "api"]
    assert existing.secret_set.count() == 1


def test_a_write_makes_a_new_tag_rather_than_reviving_a_deleted_one(api):
    deleted = _tag(api, "legacy", deleted_at=timezone.now())
    secret = put_secret(api.dev, "DB_URL", "value")

    response = api.client.put(
        secrets_url(api.app, "Development"),
        {"secrets": [{"id": str(secret.id), "tags": ["legacy"]}]},
        format="json",
    )

    assert response.status_code == 200, response.content
    (tag,) = secret.tags.all()
    assert (tag.name, tag.deleted_at) == ("legacy", None)
    assert tag.id != deleted.id
