"""A session opens only what its latest sign-in allows.

One account can belong to a work organisation that requires its own SSO and to
a personal one. These tests sign in twice in the same browser, with every pair
of methods, through the real views, Django's real login() and a real session.
Then they look at what the session says, and ask the real middleware which
organisation it opens.
"""

import itertools
from contextlib import ExitStack
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from django.conf import settings
from django.contrib.auth import login
from django.contrib.sessions.middleware import SessionMiddleware
from django.core.cache import cache
from django.http import HttpResponse
from django.test import RequestFactory
from rest_framework.test import APIRequestFactory

from api.utils.reauth import relogin_preserving_session
from api.views.auth_mfa import mfa_verify
from api.views.auth_password import password_login
from api.views.sso import SSOCallbackView
from backend.graphene.middleware import OrgSSOEnforcementMiddleware, SSORequiredError

WORK, OTHER = "org-work", "org-other"
# How to sign in, and the organisation whose SSO that is
METHODS = {"password": None, "google": None, "work SSO": WORK, "other SSO": OTHER}
PAIRS = list(itertools.product([None, *METHODS], METHODS))
SSO = "api.views.sso"


@pytest.fixture
def user():
    user = MagicMock(
        userId="user-1",
        pk="user-1",
        email="sam@example.com",
        full_name="Sam",
        auth_method="password",
        active=True,
    )
    user.backend = "django.contrib.auth.backends.ModelBackend"
    user._meta.pk.value_to_string.return_value = "user-1"
    user.get_session_auth_hash.return_value = "same-password"
    user.socialaccount_set.first.return_value = None
    return user


class Browser:
    """Keeps one session cookie from request to request."""

    def __init__(self, user, two_factor):
        self.user, self.two_factor, self.cookie = user, two_factor, None

    def send(self, request, view, before=None, **kwargs):
        if self.cookie:
            request.COOKIES[settings.SESSION_COOKIE_NAME] = self.cookie
        SessionMiddleware(lambda _: None).process_request(request)
        request.session.update(before or {})
        response = view(request, **kwargs)
        assert (
            "error" not in response.get("Location", "") and response.status_code < 400
        )
        request.session.save()
        self.cookie, self.session = request.session.session_key, request.session

    def sign_in(self, method):
        if method == "password":
            body = {"email": self.user.email, "authHash": "hash"}
            request = APIRequestFactory().post("/", body, format="json")
            self.send(request, password_login)
        else:
            self._sign_in_with_sso(METHODS[method])
        if self.two_factor:
            body = {"recoveryCode": "abcde-fghij"}
            self.send(APIRequestFactory().post("/", body, format="json"), mfa_verify)

    def _sign_in_with_sso(self, org_id):
        provider = SimpleNamespace(
            id=f"{org_id}-sso", organisation_id=org_id, provider_type="okta"
        )
        # What the authorize view leaves for the callback
        flow = {"sso_state": "s", "sso_provider": "google"}
        if org_id:
            flow["sso_org_config_id"] = provider.id
        with patch(
            "api.utils.sso.get_org_sso_config", return_value=(provider, {})
        ), patch(f"{SSO}.OrganisationSSOProvider.objects.get", return_value=provider):
            self.send(
                RequestFactory().get("/?code=c&state=s"),
                SSOCallbackView.as_view(),
                before=flow,
                provider="google",
            )

    def visit(self, action):
        """Any other request in this session, which does `action(request)`."""
        self.send(RequestFactory().get("/"), lambda r: action(r) or HttpResponse())

    @property
    def marks(self):
        keys = ("auth_method", "auth_sso_org_id", "auth_sso_provider_id")
        return tuple(self.session.get(key) for key in keys)

    def opens(self, org_id):
        info = SimpleNamespace(
            context=SimpleNamespace(user=self.user, session=self.session),
            field_name="apps",
            parent_type=None,
            return_type=None,
        )
        try:
            return OrgSSOEnforcementMiddleware().resolve(
                lambda *_, **__: True, None, info, organisation_id=org_id
            )
        except SSORequiredError:
            return False


@pytest.fixture(params=[False, True], ids=["", "with 2FA"])
def browser(request, user):
    cache.clear()
    users = MagicMock()
    users.objects.get.return_value = user
    users.objects.filter.return_value.first.return_value = user
    config = {"client_id": "id", "client_secret": "secret", "is_oidc": False}
    middleware = "backend.graphene.middleware.OrgSSOEnforcementMiddleware"

    with ExitStack() as stack:
        for target, kwargs in {
            "api.views.auth_password.get_user_model": {"return_value": users},
            "api.views.auth_password._human_check": {"return_value": None},
            "api.views.auth_password._password_auth_enabled": {"return_value": True},
            "api.views.auth_password.user_has_mfa": {"return_value": request.param},
            "api.views.auth_mfa.get_user_model": {"return_value": users},
            "api.views.auth_mfa.user_has_mfa": {"return_value": True},
            "api.views.auth_mfa.consume_recovery_code": {"return_value": True},
            "api.views.auth_mfa.UserTOTP": {},
            "api.views.auth_mfa.send_login_email": {},
            "api.emails.send_login_email": {},
            f"{SSO}.user_has_mfa": {"return_value": request.param},
            "api.utils.mfa.user_has_mfa": {"return_value": request.param},
            f"{SSO}._check_email_domain_allowed": {"return_value": True},
            f"{SSO}._complete_login_bypassing_allauth": {"return_value": user},
            f"{SSO}._post_login_redirect_path": {"return_value": "/"},
            f"{SSO}._token_endpoint": {"return_value": "https://idp.example.com"},
            f"{SSO}._exchange_code_for_token": {"return_value": {"access_token": "t"}},
            f"{SSO}._get_adapter_instance": {},
            f"{SSO}._get_or_create_social_app": {},
            f"{SSO}.SocialToken": {},
            "api.utils.sso.get_org_provider_meta": {"return_value": config},
            "api.utils.sso.resolve_issuer": {"return_value": "https://idp.example.com"},
            # Both organisations require SSO
            f"{middleware}._get_org_decision": {"return_value": (True, "Org")},
            f"{middleware}._is_scim_managed": {"return_value": False},
        }.items():
            stack.enter_context(patch(target, **kwargs))
        stack.enter_context(patch.dict(f"{SSO}.SSO_PROVIDER_REGISTRY", google=config))
        yield Browser(user, two_factor=request.param)


def _marks(method):
    org_id = METHODS[method]
    how = "password" if method == "password" else "sso"
    return how, org_id, org_id and f"{org_id}-sso"


@pytest.mark.parametrize("first, then", PAIRS)
def test_only_an_organisations_own_sso_opens_it(browser, first, then):
    if first:
        browser.sign_in(first)
    browser.sign_in(then)

    assert browser.marks == _marks(then)
    assert browser.opens(WORK) == (METHODS[then] == WORK)
    assert browser.opens(OTHER) == (METHODS[then] == OTHER)


def test_a_sign_in_that_records_nothing_opens_no_sso_organisation(browser, user):
    """Django's admin has its own sign-in page, which only calls login()."""
    browser.sign_in("work SSO")
    browser.visit(lambda request: login(request, user))

    assert browser.marks == (None, None, None)
    assert not browser.opens(WORK)


@pytest.mark.parametrize("method", METHODS)
def test_a_new_password_keeps_how_the_session_was_signed_in(browser, user, method):
    browser.sign_in(method)
    user.get_session_auth_hash.return_value = "new-password"
    browser.visit(lambda request: relogin_preserving_session(request, user))

    assert browser.marks == _marks(method)
    assert browser.opens(WORK) == (method == "work SSO")
