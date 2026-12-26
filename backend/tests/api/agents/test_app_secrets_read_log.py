"""Where a fetch through the secrets API is logged. An Agent's is one
secret event per secret, which names the Agent, its Workflow and its token.
A member's is one row in the read log. The logs list and the log streams
show both."""

from datetime import timedelta
from unittest.mock import patch

import pytest
from django.db import connection
from django.utils import timezone
from rest_framework.test import APIClient

from api.models import Organisation, SecretEvent, SecretReadEvent
from api.tasks import organisation_deletion, purge
from ee.integrations.logs.streams.sources import get_source

from .app_secrets import (
    agent_secrets_url,
    app_connection,
    grant_app,
    lab,  # noqa: F401
    put_secret,
    token_client,
)
from .custom_connections import graphql


LOGS = """
query Logs($appId: ID!, $memberId: ID, $memberType: MemberType, $eventTypes: [String]) {
  secretLogs(appId: $appId, memberId: $memberId, memberType: $memberType,
      eventTypes: $eventTypes) {
    logs {
      id
      key
      eventType
      secretCount
      actorDeleted
      serviceAccount { id }
      agent {
        id
        name
        harnessType
        deleted
        workflow { id name }
        token { id name }
      }
      secret { id }
      environment { id }
    }
    count
  }
}
"""


@pytest.fixture
def fetched(lab):
    """Two secrets in Development, which the Agent's Workflow can read."""
    lab.secrets = [
        put_secret(lab.dev, "DATABASE_URL", "postgres://dev"),
        put_secret(lab.dev, "API_KEY", "key-value"),
    ]
    grant_app(lab, app_connection(lab, [lab.dev]))
    lab.url = agent_secrets_url(lab.app, "development")
    lab.agent_client = token_client(lab)
    return lab


def _member_client(lab, environment):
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
            "environment": environment,
        },
    )
    return client


def _fetch(client, lab):
    response = client.get(lab.url)
    assert response.status_code == 200, response.content
    assert len(response.json()) == 2
    return response


def _read_log(environment):
    return list(SecretReadEvent.objects.filter(environment_id=str(environment.id)))


def _read_sets(environment_id):
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT count(*) FROM api_secretreadset WHERE environment_id = %s",
            [environment_id],
        )
        return cursor.fetchone()[0]


def _logs(lab, **variables):
    result = graphql(lab, LOGS, member=lab.approver, appId=str(lab.app.id), **variables)
    assert result.errors is None, result.errors
    return result.data["secretLogs"]


@pytest.mark.django_db
def test_an_agent_fetch_is_an_event_per_secret_and_no_row_in_the_read_log(fetched):
    _fetch(fetched.agent_client, fetched)

    events = list(SecretEvent.objects.filter(environment=fetched.dev))
    assert {str(event.secret_id) for event in events} == {
        str(s.id) for s in fetched.secrets
    }
    assert len(events) == 2
    for event in events:
        assert event.event_type == SecretEvent.READ
        assert str(event.agent_id) == str(fetched.agent.id)
        assert str(event.agent_workflow_id) == str(fetched.workflow.id)
        assert str(event.agent_token_id) == str(fetched.agent_client.agent_token.id)
        assert event.user_id is None and event.service_account_id is None
    assert _read_log(fetched.dev) == []


@pytest.mark.django_db
def test_a_member_fetch_is_one_row_in_the_read_log_and_no_event_per_secret(fetched):
    _fetch(_member_client(fetched, fetched.dev), fetched)

    (fetch,) = _read_log(fetched.dev)
    assert fetch.secret_count == 2
    assert fetch.user_id == str(fetched.approver.id)
    assert fetch.service_account_id is None
    assert not SecretEvent.objects.filter(environment=fetched.dev).exists()


@pytest.mark.django_db
def test_with_the_read_log_off_a_member_fetch_is_an_event_per_secret(fetched, settings):
    settings.SECRET_READ_LOG_PARTITIONING = False

    _fetch(_member_client(fetched, fetched.dev), fetched)

    events = list(SecretEvent.objects.filter(environment=fetched.dev))
    assert len(events) == 2
    for event in events:
        assert event.event_type == SecretEvent.READ
        assert str(event.user_id) == str(fetched.approver.id)
        assert event.agent_id is None
        assert event.agent_workflow_id is None and event.agent_token_id is None
    assert _read_log(fetched.dev) == []


@pytest.mark.django_db
def test_the_logs_list_names_the_agent_on_its_reads_and_on_no_other(fetched):
    _fetch(fetched.agent_client, fetched)
    _fetch(_member_client(fetched, fetched.dev), fetched)

    listed = _logs(fetched)

    assert listed["count"] == 3
    by_agent = [entry for entry in listed["logs"] if entry["agent"]]
    (by_member,) = [entry for entry in listed["logs"] if not entry["agent"]]
    assert (by_member["secretCount"], by_member["secret"]) == (2, None)
    assert by_member["eventType"] == "R"
    assert {entry["secret"]["id"] for entry in by_agent} == {
        str(s.id) for s in fetched.secrets
    }
    for entry in by_agent:
        assert (entry["eventType"], entry["secretCount"]) == ("R", 1)
        assert entry["actorDeleted"] is False
        assert entry["agent"] == {
            "id": str(fetched.agent.id),
            "name": fetched.agent.name,
            "harnessType": fetched.agent.harness_type,
            "deleted": False,
            "workflow": {
                "id": str(fetched.workflow.id),
                "name": fetched.workflow.name,
            },
            "token": {
                "id": str(fetched.agent_client.agent_token.id),
                "name": fetched.agent_client.agent_token.name,
            },
        }


@pytest.mark.django_db
def test_the_logs_of_one_agent_leave_out_every_fetch_in_the_read_log(fetched):
    _fetch(fetched.agent_client, fetched)
    _fetch(_member_client(fetched, fetched.dev), fetched)

    listed = _logs(fetched, memberId=str(fetched.agent.id), memberType="AGENT")

    assert listed["count"] == 2
    assert len(listed["logs"]) == 2
    assert all(entry["agent"]["id"] == str(fetched.agent.id) for entry in listed["logs"])


@pytest.mark.django_db
def test_the_reads_log_stream_ships_both_and_names_the_agent(fetched):
    _fetch(fetched.agent_client, fetched)
    _fetch(_member_client(fetched, fetched.dev), fetched)
    source = get_source("secret_reads")
    now = timezone.now()

    events = source.fetch_range(
        fetched.organisation, now - timedelta(minutes=5), now + timedelta(minutes=5)
    )
    envelopes = [source.serialize(event, fetched.organisation) for event in events]

    by_agent = [e for e in envelopes if e["actor"]["type"] == "agent"]
    (by_member,) = [e for e in envelopes if e["actor"]["type"] == "user"]
    assert len(by_agent) == 2
    for envelope in by_agent:
        assert envelope["event"]["type"] == "read"
        assert envelope["actor"] == {
            "type": "agent",
            "id": str(fetched.agent.id),
            "name": fetched.agent.name,
            "token": {
                "id": str(fetched.agent_client.agent_token.id),
                "name": fetched.agent_client.agent_token.name,
                "type": "agent_token",
            },
            "workflow": {
                "id": str(fetched.workflow.id),
                "name": fetched.workflow.name,
            },
        }
    assert by_member["actor"]["id"] == str(fetched.approver.id)
    assert by_member["phase"]["secrets"]["count"] == 2
    assert sorted(by_member["phase"]["secrets"]["ids"]) == sorted(
        str(s.id) for s in fetched.secrets
    )


@pytest.mark.django_db
def test_the_secrets_log_stream_ships_no_read_of_either_kind(fetched):
    _fetch(fetched.agent_client, fetched)
    _fetch(_member_client(fetched, fetched.dev), fetched)
    now = timezone.now()

    events = get_source("secrets").fetch_range(
        fetched.organisation, now - timedelta(minutes=5), now + timedelta(minutes=5)
    )

    assert events == []


PAGE = """
query Page($appId: ID!, $before: DateTime, $beforeId: ID) {
  secretLogs(appId: $appId, before: $before, beforeId: $beforeId) {
    logs { id timestamp secretCount agent { id } }
  }
}
"""


@pytest.fixture
def at_one_instant(fetched):
    """Ten Agent fetches (twenty secret events) and eight member fetches, all
    logged at the same instant, so only the id orders them."""
    fetched.moment = timezone.now() - timedelta(minutes=5)
    for _ in range(10):
        _fetch(fetched.agent_client, fetched)
    SecretEvent.objects.filter(environment=fetched.dev).update(timestamp=fetched.moment)
    with patch("api.utils.secret_read_log.timezone.now", return_value=fetched.moment):
        for _ in range(8):
            _fetch(_member_client(fetched, fetched.dev), fetched)
    return fetched


@pytest.mark.django_db
def test_paging_the_logs_list_shows_every_read_of_one_instant_once(at_one_instant):
    lab = at_one_instant
    seen = []
    before = before_id = None
    for _ in range(10):
        result = graphql(
            lab,
            PAGE,
            member=lab.approver,
            appId=str(lab.app.id),
            before=before,
            beforeId=before_id,
        )
        assert result.errors is None, result.errors
        page = result.data["secretLogs"]["logs"]
        if not page:
            break
        seen += page
        before, before_id = page[-1]["timestamp"], page[-1]["id"]

    ids = [entry["id"] for entry in seen]
    assert len(ids) == len(set(ids)) == 28
    assert sum(1 for entry in seen if entry["agent"]) == 20
    assert [e["secretCount"] for e in seen if not e["agent"]] == [2] * 8


@pytest.mark.django_db
def test_the_reads_log_stream_ships_every_read_of_one_instant_once(at_one_instant):
    lab = at_one_instant
    source = get_source("secret_reads")
    cursor = {"ts": (lab.moment - timedelta(hours=1)).isoformat(), "id": ""}

    assert source.count_before(lab.organisation, cursor, timezone.now()) == 28
    assert source.oldest_pending_timestamp(lab.organisation, cursor) == lab.moment

    shipped = []
    for _ in range(20):
        events = source.fetch(lab.organisation, cursor, 4)
        if not events:
            break
        for event in events:
            envelope = source.serialize(event, lab.organisation)
            shipped.append((envelope["event"]["id"], envelope["actor"]["type"]))
        cursor = source.cursor_of(events[-1])

    ids = [event_id for event_id, _ in shipped]
    assert len(ids) == len(set(ids)) == 28
    assert sum(1 for _, actor in shipped if actor == "agent") == 20
    assert sum(1 for _, actor in shipped if actor == "user") == 8


def test_an_organisation_purge_leaves_no_read_of_either_kind(
    transactional_db, fetched, monkeypatch
):
    _fetch(fetched.agent_client, fetched)
    _fetch(_member_client(fetched, fetched.dev), fetched)
    environment_id = str(fetched.dev.id)
    assert SecretEvent.objects.filter(environment_id=environment_id).count() == 2
    assert len(_read_log(fetched.dev)) == 1
    assert _read_sets(environment_id) == 1
    organisation_id = fetched.organisation.id
    Organisation.objects.filter(id=organisation_id).update(
        deleted_at=timezone.now() - timedelta(days=40)
    )
    monkeypatch.setattr(purge, "SECRET_EVENT_SLEEP_MS", 0)
    monkeypatch.setattr(organisation_deletion, "SECRET_EVENT_SLEEP_MS", 0)

    with patch.object(organisation_deletion, "_notify"), patch(
        "api.emails.send_organisation_deleted_email"
    ):
        organisation_deletion.purge_organisation(organisation_id)

    assert not Organisation.objects.filter(id=organisation_id).exists()
    assert not SecretEvent.objects.filter(environment_id=environment_id).exists()
    assert not SecretReadEvent.objects.filter(environment_id=environment_id).exists()
    assert _read_sets(environment_id) == 0
