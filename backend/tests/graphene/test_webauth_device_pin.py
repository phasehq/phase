"""Pinning a new token to the device behind a CLI login request, through the
GraphQL endpoint with a signed-in user and real rows: the two pin arguments on
the three token mutations, the device record, and what protects it."""

import json
import time
from datetime import timedelta
from unittest.mock import patch

import pytest
from django.core.cache import cache
from django.db import connection
from django.db.models import RestrictedError
from django.test import Client
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from nacl.bindings import crypto_sign_ed25519_pk_to_curve25519
from nacl.signing import SigningKey

from api.models import (
    AuditEvent,
    Device,
    Organisation,
    ServiceAccount,
    ServiceAccountToken,
    UserToken,
)
from api.utils import webauth
from api.utils.service_accounts import generate_server_managed_sa_keys
from tests.webauth_fixtures import (
    LINK_KEY,
    OTHER_LINK_KEY,
    OTHER_SESSION_KEY,
    SESSION_KEY,
    DeviceKey,
    client_body,
    make_device,
    make_member,
    open_body,
    wrapped_payload,
)

EXPIRED = "This login request has expired. Run `phase auth` again."
LINK_NOT_VALID = "This link is not valid."
ALREADY_APPROVED = "This login request has already been approved."
DENIED = "This login request was denied."
PIN_ARGUMENTS = "To pin a token, give both pinSessionId and pinSessionKey."
NO_DEVICE = "This login request has no device key, so the token cannot be pinned."

DEVICE_FIELDS = "device { id name kind model chip os osVersion keyKind fingerprint createdAt }"

CREATE_USER_TOKEN = (
    """
mutation Create(
  $orgId: ID!, $name: String!, $identityKey: String!, $token: String!,
  $wrappedKeyShare: String!, $expiry: BigInt, $pinSessionId: ID, $pinSessionKey: String
) {
  createUserToken(
    orgId: $orgId, name: $name, identityKey: $identityKey, token: $token,
    wrappedKeyShare: $wrappedKeyShare, expiry: $expiry,
    pinSessionId: $pinSessionId, pinSessionKey: $pinSessionKey
  ) { ok userToken { id name %s } }
}
"""
    % DEVICE_FIELDS
)

CREATE_SERVICE_ACCOUNT_TOKEN = (
    """
mutation Create(
  $serviceAccountId: ID, $name: String!, $identityKey: String!, $token: String!,
  $wrappedKeyShare: String!, $signature: String!, $expiry: BigInt,
  $pinSessionId: ID, $pinSessionKey: String
) {
  createServiceAccountToken(
    serviceAccountId: $serviceAccountId, name: $name, identityKey: $identityKey,
    token: $token, wrappedKeyShare: $wrappedKeyShare, signature: $signature,
    expiry: $expiry, pinSessionId: $pinSessionId, pinSessionKey: $pinSessionKey
  ) { token { id name %s } }
}
"""
    % DEVICE_FIELDS
)

CREATE_SERVER_SIDE_TOKEN = (
    """
mutation Create(
  $serviceAccountId: ID!, $name: String!, $expiry: BigInt,
  $pinSessionId: ID, $pinSessionKey: String
) {
  createServerSideServiceAccountToken(
    serviceAccountId: $serviceAccountId, name: $name, expiry: $expiry,
    pinSessionId: $pinSessionId, pinSessionKey: $pinSessionKey
  ) { tokenString token { id name %s } }
}
"""
    % DEVICE_FIELDS
)

USER_TOKENS = (
    "query Tokens($organisationId: ID!) { userTokens(organisationId: $organisationId) "
    "{ id name %s } }" % DEVICE_FIELDS
)

SERVICE_ACCOUNT_TOKENS = (
    "query Tokens($orgId: ID!, $id: ID!) { serviceAccounts(orgId: $orgId, "
    "serviceAccountId: $id) { id tokens { id name %s } } }" % DEVICE_FIELDS
)


@pytest.fixture(autouse=True)
def _clean_cache():
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def account(db):
    return make_member("pin")


@pytest.fixture
def browser(account):
    client = Client()
    client.force_login(account.user)
    return client


@pytest.fixture
def key():
    return DeviceKey()


def _graphql(client, query, variables, **extra):
    response = client.post(
        "/graphql/",
        data=json.dumps({"query": query, "variables": variables}),
        content_type="application/json",
        **extra,
    )
    assert response.status_code in (200, 400), response.content
    return response.json()


def _open(device_key=None, **overrides):
    """Open a login request the way the CLI does. Returns (id, poll secret)."""
    fields = webauth.validate_open_request(open_body(device_key, **overrides))
    session, poll_secret = webauth.open_session(fields, "203.0.113.7")
    return session["id"], poll_secret


def _user_token_variables(account, value="a1" * 32, **pin):
    return {
        "orgId": str(account.organisation.id),
        "name": "nimish@Nimishs-MacBook-Pro",
        "identityKey": "bb" * 32,
        "token": value,
        "wrappedKeyShare": "cc" * 32,
        "expiry": None,
        **pin,
    }


def _create_user_token(browser, account, value="a1" * 32, **pin):
    return _graphql(
        browser, CREATE_USER_TOKEN, _user_token_variables(account, value, **pin)
    )


def _pin(session_id, key=LINK_KEY):
    return {"pinSessionId": session_id, "pinSessionKey": key}


def _refused(body, message, code):
    assert body.get("errors"), body
    assert [error["message"] for error in body["errors"]] == [message]
    assert body["errors"][0]["extensions"]["code"] == code


# ---------------------------------------------------------------------------
# Personal access tokens
# ---------------------------------------------------------------------------


def test_a_personal_token_is_pinned_to_the_device_behind_the_request(
    browser, account, key
):
    session_id, _ = _open(key)

    body = _create_user_token(browser, account, **_pin(session_id))

    assert "errors" not in body, body
    created = body["data"]["createUserToken"]
    assert created["ok"] is True
    token = UserToken.objects.get(id=created["userToken"]["id"])
    device = Device.objects.get()
    assert token.device_id == device.id
    assert device.organisation_id == str(account.organisation.id)
    assert device.public_key == key.public_hex
    assert device.name == "Nimish's MacBook Pro"
    assert device.key_kind == "secure_enclave"
    assert device.kind == "laptop"
    assert device.model == "MacBook Pro"
    assert device.chip == "Apple M3 Max"
    assert device.os == "macOS"
    assert device.os_version == "27.2.1"
    assert device.created_by_id == str(account.member.id)
    assert created["userToken"]["device"] == {
        "id": str(device.id),
        "name": "Nimish's MacBook Pro",
        "kind": "laptop",
        "model": "MacBook Pro",
        "chip": "Apple M3 Max",
        "os": "macOS",
        "osVersion": "27.2.1",
        "keyKind": "secure_enclave",
        "fingerprint": key.fingerprint,
        "createdAt": device.created_at.isoformat(),
    }


def test_the_pinned_token_then_needs_a_proof_from_that_device(browser, account, key):
    """The whole path: open, pin at approval, hand over, use."""
    session_id, poll_secret = _open(key)
    _create_user_token(browser, account, value="a7" * 32, **_pin(session_id))
    submitted = _graphql(
        browser,
        "mutation S($id: ID!, $p: String!, $k: String!) { submitWebAuthToken("
        "sessionId: $id, wrappedPayload: $p, linkKey: $k) { ok } }",
        {"id": session_id, "p": wrapped_payload(), "k": LINK_KEY},
    )
    assert submitted["data"]["submitWebAuthToken"]["ok"] is True

    cli = Client()
    polled = cli.get(
        f"/service/webauth/v2/{session_id}/", HTTP_X_PHASE_WEBAUTH_SECRET=poll_secret
    )
    assert polled.json()["status"] == "complete"

    url = "https://console.example.com/service/secrets/tokens/"
    authorization = "Bearer User " + "a7" * 32
    with_proof = cli.get(
        "/service/secrets/tokens/",
        HTTP_AUTHORIZATION=authorization,
        HTTP_DPOP=key.proof("GET", url, "a7" * 32),
    )
    without = cli.get("/service/secrets/tokens/", HTTP_AUTHORIZATION=authorization)
    stolen = cli.get(
        "/service/secrets/tokens/",
        HTTP_AUTHORIZATION=authorization,
        HTTP_DPOP=DeviceKey().proof("GET", url, "a7" * 32),
    )

    assert with_proof.status_code == 200
    assert without.status_code == 401
    assert stolen.status_code == 401


def test_without_pin_arguments_the_token_is_not_pinned(browser, account, key):
    _open(key)

    body = _create_user_token(browser, account)

    assert body["data"]["createUserToken"]["userToken"]["device"] is None
    assert UserToken.objects.get().device_id is None
    assert Device.objects.count() == 0


def test_null_pin_arguments_mean_no_pin(browser, account):
    body = _create_user_token(
        browser, account, pinSessionId=None, pinSessionKey=None
    )

    assert body["data"]["createUserToken"]["ok"] is True
    assert UserToken.objects.get().device_id is None


def test_the_token_mutation_still_works_without_the_new_arguments(browser, account):
    """What older Console code sends."""
    body = _graphql(
        browser,
        "mutation C($orgId: ID!, $name: String!, $identityKey: String!, "
        "$token: String!, $wrappedKeyShare: String!, $expiry: BigInt) { "
        "createUserToken(orgId: $orgId, name: $name, identityKey: $identityKey, "
        "token: $token, wrappedKeyShare: $wrappedKeyShare, expiry: $expiry) { ok } }",
        {
            key: value
            for key, value in _user_token_variables(account).items()
            if not key.startswith("pin")
        },
    )

    assert body["data"]["createUserToken"]["ok"] is True
    assert UserToken.objects.get().device_id is None


@pytest.mark.parametrize(
    "pin",
    [
        {"pinSessionId": "PLACEHOLDER"},
        {"pinSessionKey": LINK_KEY},
        {"pinSessionId": "PLACEHOLDER", "pinSessionKey": None},
        {"pinSessionId": None, "pinSessionKey": LINK_KEY},
        {"pinSessionId": "PLACEHOLDER", "pinSessionKey": ""},
        {"pinSessionId": "", "pinSessionKey": LINK_KEY},
        {"pinSessionId": "", "pinSessionKey": ""},
    ],
)
def test_one_pin_argument_without_the_other_creates_no_token(browser, account, key, pin):
    session_id, _ = _open(key)
    pin = {
        name: session_id if value == "PLACEHOLDER" else value
        for name, value in pin.items()
    }

    body = _create_user_token(browser, account, **pin)

    _refused(body, PIN_ARGUMENTS, "WEBAUTH_PIN_ARGUMENTS")
    assert UserToken.objects.count() == 0
    assert Device.objects.count() == 0


@pytest.mark.parametrize("session_id", ["A" * 22, "short", "x" * 64])
def test_a_pin_to_a_missing_request_creates_no_token(browser, account, session_id):
    body = _create_user_token(browser, account, **_pin(session_id))

    _refused(body, EXPIRED, "WEBAUTH_EXPIRED")
    assert UserToken.objects.count() == 0
    assert Device.objects.count() == 0


def test_a_pin_to_an_expired_request_creates_no_token(browser, account, key):
    session_id, _ = _open(key)
    with patch("api.utils.webauth.time") as clock:
        clock.time.return_value = time.time() + 601

        body = _create_user_token(browser, account, **_pin(session_id))

    _refused(body, EXPIRED, "WEBAUTH_EXPIRED")
    assert UserToken.objects.count() == 0
    assert Device.objects.count() == 0


def test_a_pin_to_a_denied_request_creates_no_token(browser, account, key):
    session_id, _ = _open(key)
    webauth.deny_session(session_id, LINK_KEY)

    body = _create_user_token(browser, account, **_pin(session_id))

    _refused(body, DENIED, "WEBAUTH_DENIED")
    assert UserToken.objects.count() == 0
    assert Device.objects.count() == 0


def test_a_pin_to_an_approved_request_creates_no_token(browser, account, key):
    session_id, _ = _open(key)
    webauth.submit_payload(session_id, LINK_KEY, wrapped_payload())

    body = _create_user_token(browser, account, **_pin(session_id))

    _refused(body, ALREADY_APPROVED, "WEBAUTH_ALREADY_APPROVED")
    assert UserToken.objects.count() == 0
    assert Device.objects.count() == 0


@pytest.mark.parametrize(
    "wrong_key",
    ["cd" * 32, LINK_KEY.upper(), LINK_KEY[:-2], "not a key", SESSION_KEY],
)
def test_a_pin_with_another_key_creates_no_token(browser, account, key, wrong_key):
    session_id, _ = _open(key)

    body = _create_user_token(browser, account, **_pin(session_id, wrong_key))

    _refused(body, LINK_NOT_VALID, "WEBAUTH_LINK_INVALID")
    assert UserToken.objects.count() == 0
    assert Device.objects.count() == 0


def test_a_pin_to_a_request_without_a_device_creates_no_token(browser, account):
    session_id, _ = _open(None)

    body = _create_user_token(browser, account, **_pin(session_id))

    _refused(body, NO_DEVICE, "WEBAUTH_NO_DEVICE")
    assert UserToken.objects.count() == 0
    assert Device.objects.count() == 0


def test_a_pin_fails_plainly_when_the_cache_cannot_be_reached(browser, account, key):
    session_id, _ = _open(key)

    class _Unreachable:
        def __getattr__(self, name):
            def fail(*args, **kwargs):
                raise ConnectionError("Error 111 connecting to redis:6379.")

            return fail

    with patch("api.utils.webauth.cache", _Unreachable()):
        body = _create_user_token(browser, account, **_pin(session_id))

    _refused(
        body,
        "Login requests are unavailable right now. Try again shortly.",
        "WEBAUTH_UNAVAILABLE",
    )
    assert "redis" not in json.dumps(body)
    assert UserToken.objects.count() == 0


def test_the_device_and_the_token_are_written_together_or_not_at_all(
    browser, account, key
):
    session_id, _ = _open(key)

    with patch.object(
        UserToken.objects, "create", side_effect=RuntimeError("the row was refused")
    ):
        body = _create_user_token(browser, account, **_pin(session_id))

    assert body.get("errors")
    assert UserToken.objects.count() == 0
    assert Device.objects.count() == 0


def test_someone_outside_the_organisation_cannot_pin_into_it(account, key):
    outsider = make_member("outsider")
    client = Client()
    client.force_login(outsider.user)
    session_id, _ = _open(key)

    body = _create_user_token(client, account, **_pin(session_id))

    assert body["errors"][0]["message"] == (
        "You don't have permission to perform this action"
    )
    assert UserToken.objects.count() == 0
    assert Device.objects.count() == 0


def test_a_signed_out_browser_cannot_create_a_pinned_token(account, key):
    session_id, _ = _open(key)

    response = Client().post(
        "/graphql/",
        data=json.dumps(
            {
                "query": CREATE_USER_TOKEN,
                "variables": _user_token_variables(account, **_pin(session_id)),
            }
        ),
        content_type="application/json",
    )

    assert response.status_code == 403
    assert UserToken.objects.count() == 0
    assert Device.objects.count() == 0


def test_pinning_leaves_the_request_pending_for_the_approval(browser, account, key):
    session_id, poll_secret = _open(key)

    _create_user_token(browser, account, **_pin(session_id))

    assert webauth.session_state(session_id) == ("pending", None)
    webauth.submit_payload(session_id, LINK_KEY, wrapped_payload())
    assert webauth.session_state(session_id)[0] == "complete"


def test_creating_a_pinned_token_is_audited_like_any_other(browser, account, key):
    session_id, _ = _open(key)

    _create_user_token(browser, account, **_pin(session_id))

    event = AuditEvent.objects.get(resource_type="pat")
    assert event.resource_id == str(UserToken.objects.get().id)
    assert event.description == (
        "Created personal access token 'nimish@Nimishs-MacBook-Pro'"
    )
    assert event.resource_metadata["device_id"] == str(Device.objects.get().id)
    assert event.resource_metadata["offline_access"] is True


def test_the_expiry_chosen_on_the_page_is_kept_on_a_pinned_token(browser, account, key):
    session_id, _ = _open(key)
    expiry = int((timezone.now() + timedelta(hours=24)).timestamp() * 1000)

    body = _graphql(
        browser,
        CREATE_USER_TOKEN,
        {**_user_token_variables(account, **_pin(session_id)), "expiry": expiry},
    )

    assert "errors" not in body
    token = UserToken.objects.get()
    assert token.device_id is not None
    assert int(token.expires_at.timestamp() * 1000) == expiry


# ---------------------------------------------------------------------------
# The device record: found or created per organisation
# ---------------------------------------------------------------------------


def test_one_device_key_is_one_record_in_an_organisation(browser, account, key):
    first, _ = _open(key)
    second, _ = _open(key, session_key=OTHER_SESSION_KEY)

    _create_user_token(browser, account, value="a1" * 32, **_pin(first))
    _create_user_token(
        browser, account, value="a2" * 32, **_pin(second, OTHER_LINK_KEY)
    )

    device = Device.objects.get()
    assert set(device.user_tokens.values_list("token", flat=True)) == {
        "a1" * 32,
        "a2" * 32,
    }


def test_the_same_request_can_pin_more_than_one_token_while_pending(
    browser, account, key
):
    session_id, _ = _open(key)

    _create_user_token(browser, account, value="a1" * 32, **_pin(session_id))
    _create_user_token(browser, account, value="a2" * 32, **_pin(session_id))

    assert Device.objects.count() == 1
    assert UserToken.objects.filter(device__isnull=False).count() == 2


def test_what_the_cli_says_about_the_machine_is_refreshed_on_each_use(
    browser, account, key
):
    first, _ = _open(key)
    _create_user_token(browser, account, value="a1" * 32, **_pin(first))
    original = Device.objects.get()
    colleague = make_member("colleague-of-pin")
    colleague.member.organisation = account.organisation
    colleague.member.role = account.role
    colleague.member.save()
    other_browser = Client()
    other_browser.force_login(colleague.user)

    renamed = open_body(
        key,
        session_key=OTHER_SESSION_KEY,
        device_fields={"name": "Studio", "keyKind": "software"},
        client=client_body(
            kind="desktop", model="Mac Studio", chip="Apple M4 Ultra", osVersion="28.0"
        ),
    )
    fields = webauth.validate_open_request(renamed)
    session, _ = webauth.open_session(fields, "203.0.113.7")
    body = _graphql(
        other_browser,
        CREATE_USER_TOKEN,
        _user_token_variables(
            account, "a2" * 32, **_pin(session["id"], OTHER_LINK_KEY)
        ),
    )

    assert "errors" not in body, body
    device = Device.objects.get()
    assert device.id == original.id
    assert device.name == "Studio"
    assert device.key_kind == "software"
    assert device.kind == "desktop"
    assert device.model == "Mac Studio"
    assert device.chip == "Apple M4 Ultra"
    assert device.os_version == "28.0"
    assert device.updated_at > original.updated_at
    # Who first registered it and when do not change.
    assert device.created_by_id == str(account.member.id)
    assert device.created_at == original.created_at


def test_missing_details_are_stored_as_empty_text(browser, account, key):
    body = open_body(key, client={})
    fields = webauth.validate_open_request(body)
    session, _ = webauth.open_session(fields, None)

    created = _create_user_token(browser, account, **_pin(session["id"]))

    assert "errors" not in created, created
    device = Device.objects.get()
    assert (device.kind, device.model, device.chip, device.os, device.os_version) == (
        "",
        "",
        "",
        "",
        "",
    )
    assert created["data"]["createUserToken"]["userToken"]["device"]["kind"] == ""


def test_the_same_device_key_is_a_separate_record_in_each_organisation(
    browser, account, key
):
    other = make_member("other-org")
    other_browser = Client()
    other_browser.force_login(other.user)
    first, _ = _open(key)
    second, _ = _open(key, session_key=OTHER_SESSION_KEY)

    _create_user_token(browser, account, value="a1" * 32, **_pin(first))
    _create_user_token(
        other_browser, other, value="a2" * 32, **_pin(second, OTHER_LINK_KEY)
    )

    assert Device.objects.count() == 2
    mine = Device.objects.get(organisation=account.organisation)
    theirs = Device.objects.get(organisation=other.organisation)
    assert mine.public_key == theirs.public_key == key.public_hex
    assert mine.id != theirs.id
    assert mine.created_by_id == str(account.member.id)
    assert theirs.created_by_id == str(other.member.id)
    assert UserToken.objects.get(token="a1" * 32).device_id == mine.id
    assert UserToken.objects.get(token="a2" * 32).device_id == theirs.id


def test_different_device_keys_are_different_records(browser, account, key):
    other_key = DeviceKey()
    first, _ = _open(key)
    second, _ = _open(other_key, session_key=OTHER_SESSION_KEY)

    _create_user_token(browser, account, value="a1" * 32, **_pin(first))
    _create_user_token(
        browser, account, value="a2" * 32, **_pin(second, OTHER_LINK_KEY)
    )

    assert Device.objects.filter(organisation=account.organisation).count() == 2


def test_a_device_key_is_unique_within_an_organisation(account, key):
    from django.db import IntegrityError, transaction

    make_device(account.organisation, key, account.member)

    with pytest.raises(IntegrityError), transaction.atomic():
        make_device(account.organisation, key, account.member, name="again")


# ---------------------------------------------------------------------------
# Nothing else sets or clears a token's device
# ---------------------------------------------------------------------------


def test_a_device_with_tokens_cannot_be_deleted(account, key):
    device = make_device(account.organisation, key, account.member)
    token = UserToken.objects.create(
        user=account.member,
        name="pinned",
        identity_key="bb" * 32,
        token="a1" * 32,
        wrapped_key_share="cc" * 32,
        device=device,
    )

    with pytest.raises(RestrictedError):
        device.delete()
    with pytest.raises(RestrictedError):
        Device.objects.filter(id=device.id).delete()

    token.refresh_from_db()
    assert token.device_id == str(device.id)


def test_a_revoked_token_still_keeps_its_device_from_being_deleted(account, key):
    """Revoking marks the row; it never becomes an unpinned token."""
    device = make_device(account.organisation, key, account.member)
    token = UserToken.objects.create(
        user=account.member,
        name="pinned",
        identity_key="bb" * 32,
        token="a1" * 32,
        wrapped_key_share="cc" * 32,
        device=device,
        deleted_at=timezone.now(),
    )

    with pytest.raises(RestrictedError):
        device.delete()

    token.delete()
    device.delete()
    assert Device.objects.count() == 0


def test_a_device_with_service_account_tokens_cannot_be_deleted(account, key):
    device = make_device(account.organisation, key, account.member)
    service_account = ServiceAccount.objects.create(
        organisation=account.organisation, name="deploy bot", role=account.role
    )
    ServiceAccountToken.objects.create(
        service_account=service_account,
        name="pinned",
        identity_key="bb" * 32,
        token="a1" * 32,
        wrapped_key_share="cc" * 32,
        created_by=account.member,
        device=device,
    )

    with pytest.raises(RestrictedError):
        device.delete()


def test_a_device_without_tokens_can_be_deleted(account, key):
    device = make_device(account.organisation, key, account.member)

    device.delete()

    assert Device.objects.count() == 0


def test_the_foreign_keys_are_restrict_not_set_null():
    from django.db import models

    for model in (UserToken, ServiceAccountToken):
        field = model._meta.get_field("device")
        assert field.remote_field.on_delete is models.RESTRICT
        assert field.null is True
    assert Device._meta.get_field("organisation").remote_field.on_delete is models.CASCADE
    assert Device._meta.get_field("created_by").remote_field.on_delete is models.SET_NULL


def test_an_organisation_with_pinned_tokens_can_still_be_purged(account, key):
    """The purge removes the device and its tokens in one pass, which RESTRICT
    allows."""
    from api.tasks.organisation_deletion import _delete_organisation

    device = make_device(account.organisation, key, account.member)
    UserToken.objects.create(
        user=account.member,
        name="pinned",
        identity_key="bb" * 32,
        token="a1" * 32,
        wrapped_key_share="cc" * 32,
        device=device,
    )
    service_account = ServiceAccount.objects.create(
        organisation=account.organisation, name="deploy bot", role=account.role
    )
    ServiceAccountToken.objects.create(
        service_account=service_account,
        name="pinned",
        identity_key="bb" * 32,
        token="a2" * 32,
        wrapped_key_share="cc" * 32,
        created_by=account.member,
        device=device,
    )

    _delete_organisation(account.organisation)

    assert not Organisation.objects.filter(id=account.organisation.id).exists()
    assert Device.objects.count() == 0
    assert UserToken.objects.count() == 0
    assert ServiceAccountToken.objects.count() == 0


def test_removing_the_person_who_registered_a_device_keeps_it(account, key):
    registrar = make_member("registrar")
    registrar.member.organisation = account.organisation
    registrar.member.save()
    device = make_device(account.organisation, key, registrar.member)

    registrar.user.delete()

    device.refresh_from_db()
    assert device.created_by_id is None


def test_tokens_made_through_the_rest_api_are_never_pinned(account, key):
    """The REST API takes no pin, and a header cannot add one."""
    import inspect

    from api.views import service_accounts

    assert "device" not in inspect.signature(service_accounts._mint_sa_token).parameters
    assert "device" not in inspect.getsource(service_accounts)


def test_tokens_from_an_external_identity_login_are_never_pinned():
    import inspect

    from api.utils.identity import common

    assert "device" not in inspect.getsource(common)


# ---------------------------------------------------------------------------
# Service account tokens
# ---------------------------------------------------------------------------


def _client_side_service_account(account):
    signing_key = SigningKey.generate()
    ed_public = signing_key.verify_key.encode()
    service_account = ServiceAccount.objects.create(
        organisation=account.organisation,
        name="deploy bot",
        role=account.role,
        identity_key=ed_public.hex(),
    )
    return service_account, signing_key, crypto_sign_ed25519_pk_to_curve25519(ed_public).hex()


def _service_account_token_variables(account, value="b1" * 32, **pin):
    service_account, signing_key, kx_public = _client_side_service_account(account)
    wrapped = "cc" * 32
    message = f"{value}:{kx_public}:{wrapped}".encode()
    return {
        "serviceAccountId": str(service_account.id),
        "name": "ci",
        "identityKey": kx_public,
        "token": value,
        "wrappedKeyShare": wrapped,
        "signature": signing_key.sign(message).signature.hex(),
        "expiry": None,
        **pin,
    }


def test_a_service_account_token_is_pinned_to_the_device(browser, account, key):
    session_id, _ = _open(key, requestedType="service_account")

    body = _graphql(
        browser,
        CREATE_SERVICE_ACCOUNT_TOKEN,
        _service_account_token_variables(account, **_pin(session_id)),
    )

    assert "errors" not in body, body
    created = body["data"]["createServiceAccountToken"]["token"]
    device = Device.objects.get()
    token = ServiceAccountToken.objects.get(id=created["id"])
    assert token.device_id == device.id
    assert device.organisation_id == str(account.organisation.id)
    assert device.created_by_id == str(account.member.id)
    assert created["device"]["fingerprint"] == key.fingerprint
    assert created["device"]["id"] == str(device.id)


def test_a_service_account_token_without_pin_arguments_is_not_pinned(
    browser, account, key
):
    _open(key)

    body = _graphql(
        browser, CREATE_SERVICE_ACCOUNT_TOKEN, _service_account_token_variables(account)
    )

    assert body["data"]["createServiceAccountToken"]["token"]["device"] is None
    assert ServiceAccountToken.objects.get().device_id is None
    assert Device.objects.count() == 0


@pytest.mark.parametrize(
    "case,message,code",
    [
        ("only id", PIN_ARGUMENTS, "WEBAUTH_PIN_ARGUMENTS"),
        ("only key", PIN_ARGUMENTS, "WEBAUTH_PIN_ARGUMENTS"),
        ("missing", EXPIRED, "WEBAUTH_EXPIRED"),
        ("denied", DENIED, "WEBAUTH_DENIED"),
        ("approved", ALREADY_APPROVED, "WEBAUTH_ALREADY_APPROVED"),
        ("wrong key", LINK_NOT_VALID, "WEBAUTH_LINK_INVALID"),
        ("no device", NO_DEVICE, "WEBAUTH_NO_DEVICE"),
    ],
)
@pytest.mark.parametrize("server_side", [False, True])
def test_a_pin_that_cannot_be_made_creates_no_service_account_token(
    browser, account, key, case, message, code, server_side
):
    session_id, _ = _open(None if case == "no device" else key)
    pin = _pin(session_id)
    if case == "only id":
        pin = {"pinSessionId": session_id}
    elif case == "only key":
        pin = {"pinSessionKey": LINK_KEY}
    elif case == "missing":
        pin = _pin("A" * 22)
    elif case == "denied":
        webauth.deny_session(session_id, LINK_KEY)
    elif case == "approved":
        webauth.submit_payload(session_id, LINK_KEY, wrapped_payload())
    elif case == "wrong key":
        pin = _pin(session_id, "cd" * 32)

    if server_side:
        body = _graphql(
            browser, CREATE_SERVER_SIDE_TOKEN, _server_side_variables(account, **pin)
        )
    else:
        body = _graphql(
            browser,
            CREATE_SERVICE_ACCOUNT_TOKEN,
            _service_account_token_variables(account, **pin),
        )

    _refused(body, message, code)
    assert ServiceAccountToken.objects.count() == 0
    assert Device.objects.count() == 0


def test_a_bad_keyring_signature_is_refused_before_the_pin_is_looked_at(
    browser, account, key
):
    """The existing checks still come first."""
    variables = _service_account_token_variables(account, **_pin("A" * 22))
    variables["signature"] = "00" * 64

    body = _graphql(browser, CREATE_SERVICE_ACCOUNT_TOKEN, variables)

    assert body["errors"][0]["message"] == "Invalid service account token material"
    assert ServiceAccountToken.objects.count() == 0


def _server_side_variables(account, **pin):
    identity_key, wrapped_keyring, wrapped_recovery = generate_server_managed_sa_keys()
    service_account = ServiceAccount.objects.create(
        organisation=account.organisation,
        name="server-side bot",
        role=account.role,
        identity_key=identity_key,
        server_wrapped_keyring=wrapped_keyring,
        server_wrapped_recovery=wrapped_recovery,
    )
    return {
        "serviceAccountId": str(service_account.id),
        "name": "ci",
        "expiry": None,
        **pin,
    }


def test_a_server_side_service_account_token_is_pinned_to_the_device(
    browser, account, key
):
    session_id, _ = _open(key, requestedType="service_account")

    body = _graphql(
        browser,
        CREATE_SERVER_SIDE_TOKEN,
        _server_side_variables(account, **_pin(session_id)),
    )

    assert "errors" not in body, body
    created = body["data"]["createServerSideServiceAccountToken"]
    device = Device.objects.get()
    token = ServiceAccountToken.objects.get(id=created["token"]["id"])
    assert token.device_id == device.id
    assert created["token"]["device"]["fingerprint"] == key.fingerprint
    assert created["tokenString"].startswith("pss_service:v2:")

    # The token it returned is enforced like any pinned token.
    value = created["tokenString"].split(":")[2]
    cli = Client()
    url = "https://console.example.com/service/secrets/tokens/"
    authorization = f"Bearer ServiceAccount {value}"
    assert (
        cli.get(
            "/secrets/tokens/",
            HTTP_AUTHORIZATION=authorization,
            HTTP_DPOP=key.proof("GET", url, value),
        ).status_code
        == 200
    )
    assert cli.get("/secrets/tokens/", HTTP_AUTHORIZATION=authorization).status_code == 401


def test_a_server_side_token_without_pin_arguments_is_not_pinned(browser, account):
    body = _graphql(browser, CREATE_SERVER_SIDE_TOKEN, _server_side_variables(account))

    assert body["data"]["createServerSideServiceAccountToken"]["token"]["device"] is None
    assert ServiceAccountToken.objects.get().device_id is None


def test_personal_and_service_account_tokens_share_the_device_record(
    browser, account, key
):
    first, _ = _open(key)
    second, _ = _open(key, session_key=OTHER_SESSION_KEY)

    _create_user_token(browser, account, **_pin(first))
    _graphql(
        browser,
        CREATE_SERVICE_ACCOUNT_TOKEN,
        _service_account_token_variables(account, **_pin(second, OTHER_LINK_KEY)),
    )

    device = Device.objects.get()
    assert device.user_tokens.count() == 1
    assert device.service_account_tokens.count() == 1


# ---------------------------------------------------------------------------
# Token lists
# ---------------------------------------------------------------------------


def test_the_token_lists_show_which_device_each_token_is_pinned_to(
    browser, account, key
):
    session_id, _ = _open(key)
    _create_user_token(browser, account, value="a1" * 32, **_pin(session_id))
    _create_user_token(browser, account, value="a2" * 32)
    service = _service_account_token_variables(account, **_pin(session_id))
    _graphql(browser, CREATE_SERVICE_ACCOUNT_TOKEN, service)

    personal = _graphql(
        browser, USER_TOKENS, {"organisationId": str(account.organisation.id)}
    )["data"]["userTokens"]
    accounts = _graphql(
        browser,
        SERVICE_ACCOUNT_TOKENS,
        {"orgId": str(account.organisation.id), "id": service["serviceAccountId"]},
    )["data"]["serviceAccounts"]

    devices = {token["device"] and token["device"]["fingerprint"] for token in personal}
    assert devices == {key.fingerprint, None}
    (service_token,) = accounts[0]["tokens"]
    assert service_token["device"]["name"] == "Nimish's MacBook Pro"
    assert service_token["device"]["fingerprint"] == key.fingerprint
    # The public key itself is not a field.
    assert key.public_hex not in json.dumps([personal, accounts])


def test_listing_pinned_tokens_does_not_query_once_per_token(browser, account, key):
    device = make_device(account.organisation, key, account.member)

    def _add(count):
        for n in range(count):
            UserToken.objects.create(
                user=account.member,
                name=f"token {n}",
                identity_key="bb" * 32,
                token=f"{UserToken.objects.count():064x}",
                wrapped_key_share="cc" * 32,
                device=device,
            )

    def _count():
        with CaptureQueriesContext(connection) as captured:
            body = _graphql(
                browser, USER_TOKENS, {"organisationId": str(account.organisation.id)}
            )
        assert "errors" not in body
        return len(captured)

    _add(2)
    _count()  # The first request also fills per-organisation caches.
    few = _count()
    _add(6)

    assert _count() == few


# ---------------------------------------------------------------------------
# Offline access: whether the CLI may keep the token's key share on disk
# ---------------------------------------------------------------------------

OFFLINE_USER_TOKEN = """
mutation Create(
  $orgId: ID!, $name: String!, $identityKey: String!, $token: String!,
  $wrappedKeyShare: String!, $expiry: BigInt, $offlineAccess: Boolean
) {
  createUserToken(
    orgId: $orgId, name: $name, identityKey: $identityKey, token: $token,
    wrappedKeyShare: $wrappedKeyShare, expiry: $expiry, offlineAccess: $offlineAccess
  ) { ok userToken { id } }
}
"""

OFFLINE_SERVER_SIDE_TOKEN = """
mutation Create($serviceAccountId: ID!, $name: String!, $offlineAccess: Boolean) {
  createServerSideServiceAccountToken(
    serviceAccountId: $serviceAccountId, name: $name, offlineAccess: $offlineAccess
  ) { tokenString token { id } }
}
"""


@pytest.mark.parametrize("offline_access,stored", [(False, False), (True, True), (None, True)])
def test_a_personal_token_keeps_the_offline_access_asked_for(
    browser, account, offline_access, stored
):
    variables = {**_user_token_variables(account), "offlineAccess": offline_access}
    body = _graphql(browser, OFFLINE_USER_TOKEN, variables)

    assert "errors" not in body, body
    token = UserToken.objects.get(id=body["data"]["createUserToken"]["userToken"]["id"])
    assert token.offline_access is stored
    # The token-info endpoint the CLI reads says the same; the 1.x CLI's flag stays off.
    answer = Client().get(
        "/secrets/tokens/", HTTP_AUTHORIZATION=f"Bearer User {token.token}"
    ).json()
    assert answer["offline_access"] is stored
    assert answer["offline_enabled"] is False


@pytest.mark.parametrize("offline_access,stored", [(False, False), (None, True)])
def test_a_service_account_token_keeps_the_offline_access_asked_for(
    browser, account, offline_access, stored
):
    variables = _server_side_variables(account)
    del variables["expiry"]

    body = _graphql(
        browser, OFFLINE_SERVER_SIDE_TOKEN, {**variables, "offlineAccess": offline_access}
    )

    assert "errors" not in body, body
    token = ServiceAccountToken.objects.get(
        id=body["data"]["createServerSideServiceAccountToken"]["token"]["id"]
    )
    assert token.offline_access is stored


# ---------------------------------------------------------------------------
# Audit events for created tokens
# ---------------------------------------------------------------------------

AUDITED_USER_TOKEN = """
mutation Create(
  $orgId: ID!, $name: String!, $identityKey: String!, $token: String!,
  $wrappedKeyShare: String!, $expiry: BigInt, $pinSessionId: ID,
  $pinSessionKey: String, $offlineAccess: Boolean
) {
  createUserToken(
    orgId: $orgId, name: $name, identityKey: $identityKey, token: $token,
    wrappedKeyShare: $wrappedKeyShare, expiry: $expiry, pinSessionId: $pinSessionId,
    pinSessionKey: $pinSessionKey, offlineAccess: $offlineAccess
  ) { userToken { id } }
}
"""

AUDITED_SERVICE_ACCOUNT_TOKEN = """
mutation Create(
  $serviceAccountId: ID, $name: String!, $identityKey: String!, $token: String!,
  $wrappedKeyShare: String!, $signature: String!, $expiry: BigInt,
  $pinSessionId: ID, $pinSessionKey: String, $offlineAccess: Boolean
) {
  createServiceAccountToken(
    serviceAccountId: $serviceAccountId, name: $name, identityKey: $identityKey,
    token: $token, wrappedKeyShare: $wrappedKeyShare, signature: $signature,
    expiry: $expiry, pinSessionId: $pinSessionId, pinSessionKey: $pinSessionKey,
    offlineAccess: $offlineAccess
  ) { token { id } }
}
"""

AUDITED_SERVER_SIDE_TOKEN = """
mutation Create(
  $serviceAccountId: ID!, $name: String!, $expiry: BigInt, $pinSessionId: ID,
  $pinSessionKey: String, $offlineAccess: Boolean
) {
  createServerSideServiceAccountToken(
    serviceAccountId: $serviceAccountId, name: $name, expiry: $expiry,
    pinSessionId: $pinSessionId, pinSessionKey: $pinSessionKey,
    offlineAccess: $offlineAccess
  ) { tokenString token { id } }
}
"""


def _create_audited_token(kind, browser, account, offline_access, pin):
    """Returns (token id, the secret parts of the token)."""
    if kind == "pat":
        variables = _user_token_variables(account, **pin)
        body = _graphql(
            browser, AUDITED_USER_TOKEN, {**variables, "offlineAccess": offline_access}
        )
        assert "errors" not in body, body
        return body["data"]["createUserToken"]["userToken"]["id"], [variables["token"]]
    if kind == "sa":
        variables = _service_account_token_variables(account, **pin)
        body = _graphql(
            browser,
            AUDITED_SERVICE_ACCOUNT_TOKEN,
            {**variables, "offlineAccess": offline_access},
        )
        assert "errors" not in body, body
        return body["data"]["createServiceAccountToken"]["token"]["id"], [
            variables["token"]
        ]
    variables = _server_side_variables(account, **pin)
    body = _graphql(
        browser,
        AUDITED_SERVER_SIDE_TOKEN,
        {**variables, "offlineAccess": offline_access},
    )
    assert "errors" not in body, body
    created = body["data"]["createServerSideServiceAccountToken"]
    _, _, value, _, share, wrap_key = created["tokenString"].split(":")
    return created["token"]["id"], [value, share, wrap_key]


@pytest.mark.parametrize("kind", ["pat", "sa", "server_side_sa"])
@pytest.mark.parametrize("pinned", [False, True])
@pytest.mark.parametrize("offline_access", [None, False])
def test_each_created_token_writes_one_audit_event_with_its_device(
    browser, account, key, kind, pinned, offline_access
):
    requested_type = "personal" if kind == "pat" else "service_account"
    pin = _pin(_open(key, requestedType=requested_type)[0]) if pinned else {}

    token_id, secrets_ = _create_audited_token(
        kind, browser, account, offline_access, pin
    )

    resource_type = "pat" if kind == "pat" else "sa_token"
    event = AuditEvent.objects.get(resource_type=resource_type)
    assert event.event_type == "C"
    assert event.resource_id == token_id
    device_id = str(Device.objects.get().id) if pinned else None
    assert event.resource_metadata["device_id"] == device_id
    assert event.resource_metadata["offline_access"] is (offline_access is not False)
    recorded = json.dumps(
        [
            event.resource_metadata,
            event.old_values,
            event.new_values,
            event.description,
            event.actor_metadata,
        ]
    )
    for secret in secrets_:
        assert secret not in recorded


def test_a_server_side_service_account_token_is_audited_like_one_made_in_the_browser(
    browser, account
):
    variables = _server_side_variables(account)

    body = _graphql(browser, AUDITED_SERVER_SIDE_TOKEN, variables)

    assert "errors" not in body, body
    token_id = body["data"]["createServerSideServiceAccountToken"]["token"]["id"]
    event = AuditEvent.objects.get()
    assert event.resource_type == "sa_token"
    assert event.resource_id == token_id
    assert event.description == (
        "Created service account token 'ci' for 'server-side bot'"
    )
    metadata = event.resource_metadata
    assert metadata["name"] == "ci"
    assert metadata["service_account"] == "server-side bot"
    assert metadata["service_account_id"] == variables["serviceAccountId"]
    assert event.new_values == {"name": "ci", "expires_at": None}
    assert event.actor_id == str(account.member.id)
