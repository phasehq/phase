import pytest
from unittest.mock import Mock, patch
from rest_framework.test import APIRequestFactory
from api.throttling import PlanBasedRateThrottle


class TestPlanBasedRateThrottle:

    @pytest.fixture(autouse=True)
    def setup_test_env(self, settings):
        """
        Configures the test environment, overrides settings, and initializes objects.
        Replaces setup_method to ensure correct ordering with settings overrides.
        """
        # 1. Override cache backend to use LocMemCache
        settings.CACHES = {
            "default": {
                "BACKEND": "django.core.cache.backends.locmem.LocMemCache",
            }
        }
        settings.DATABASES = {
            "default": {
                "ENGINE": "django.db.backends.sqlite3",
                "NAME": ":memory:",
            }
        }

        # 2. Force Django to reload the cache backend
        from django.core.cache import caches

        try:
            if "default" in caches:
                del caches["default"]
        except (AttributeError, KeyError):
            # Handle cases where asgiref/thread-local storage is inconsistent
            pass

        # 3. Initialize test objects (formerly in setup_method)
        self.factory = APIRequestFactory()
        self.throttle = PlanBasedRateThrottle()

        # 4. Assign the fresh LocMemCache to the throttle and clear it
        from django.core.cache import cache

        self.throttle.cache = cache
        cache.clear()

    def test_get_cache_key_authenticated_user(self):
        """Test cache key generation for standard authenticated user"""
        request = self.factory.get("/")
        request.user = Mock(is_authenticated=True)
        request.auth = {"org_member": Mock(id=123)}

        key = self.throttle.get_cache_key(request, None)
        assert "plan_based" in key
        assert "user_123" in key

    def test_get_cache_key_service_account(self):
        """Test cache key generation for service account"""
        request = self.factory.get("/")
        request.user = Mock(is_authenticated=True)
        request.auth = {"service_account": Mock(id=456)}

        key = self.throttle.get_cache_key(request, None)
        assert "plan_based" in key
        assert "sa_456" in key

    def test_get_cache_key_anonymous(self):
        """Test cache key generation for anonymous user"""
        request = self.factory.get("/")
        request.user = Mock(is_authenticated=False)
        request.auth = None

        key = self.throttle.get_cache_key(request, None)
        assert "plan_based" in key
        assert "anon" in key

    @patch("api.throttling.CLOUD_HOSTED", True)
    def test_rate_selection_cloud_hosted_free_plan(self, settings):
        """Test that Free plan rate is applied in cloud mode"""
        settings.PLAN_RATE_LIMITS = {
            "FR": "10/min",
            "PR": "100/min",
            "DEFAULT": "5/min",
        }

        request = self.factory.get("/")
        request.user = Mock(is_authenticated=True)

        # Mock environment structure
        mock_env = Mock()
        mock_env.app.organisation.plan = "FR"
        request.auth = {"environment": mock_env}

        # Mock get_rate to return default (simulating DRF settings)
        with patch.object(PlanBasedRateThrottle, "get_rate", return_value="5/min"):
            self.throttle.allow_request(request, None)

        assert self.throttle.rate == "10/min"
        assert self.throttle.num_requests == 10
        assert self.throttle.duration == 60

    @patch("api.throttling.CLOUD_HOSTED", True)
    def test_rate_selection_cloud_hosted_pro_plan(self, settings):
        """Test that Pro plan rate is applied in cloud mode"""
        settings.PLAN_RATE_LIMITS = {
            "FR": "10/min",
            "PR": "100/min",
            "DEFAULT": "5/min",
        }

        request = self.factory.get("/")
        request.user = Mock(is_authenticated=True)

        mock_env = Mock()
        mock_env.app.organisation.plan = "PR"
        request.auth = {"environment": mock_env}

        with patch.object(PlanBasedRateThrottle, "get_rate", return_value="5/min"):
            self.throttle.allow_request(request, None)

        assert self.throttle.rate == "100/min"

    @patch("api.throttling.CLOUD_HOSTED", False)
    def test_rate_selection_self_hosted_uses_default(self, settings):
        """Test that self-hosted mode ignores plan and uses default"""
        settings.PLAN_RATE_LIMITS = {"FR": "10/min", "DEFAULT": "5/min"}

        request = self.factory.get("/")
        request.user = Mock(is_authenticated=True)

        mock_env = Mock()
        mock_env.app.organisation.plan = "FR"  # Should be ignored
        request.auth = {"environment": mock_env}

        with patch.object(PlanBasedRateThrottle, "get_rate", return_value="5/min"):
            self.throttle.allow_request(request, None)

        assert self.throttle.rate == "5/min"

    @patch("api.throttling.CLOUD_HOSTED", True)
    def test_rate_selection_anonymous_uses_default(self, settings):
        """Test that anonymous requests use the default rate"""
        settings.PLAN_RATE_LIMITS = {"DEFAULT": "5/min"}

        request = self.factory.get("/")
        request.user = Mock(is_authenticated=False)
        request.auth = None

        with patch.object(PlanBasedRateThrottle, "get_rate", return_value="5/min"):
            self.throttle.allow_request(request, None)

        assert self.throttle.rate == "5/min"

    @patch("api.throttling.CLOUD_HOSTED", False)
    def test_self_hosted_no_default_disables_throttling(self, settings):
        """Test that self-hosted mode with no default set disables throttling"""
        settings.PLAN_RATE_LIMITS = {"DEFAULT": None}

        request = self.factory.get("/")
        request.user = Mock(is_authenticated=True)
        request.auth = {}

        # Reset rate to None to force allow_request to call get_rate() again
        # This ensures we test the logic inside get_rate with the new settings
        self.throttle.rate = None

        # We do NOT mock get_rate here. We want to verify that the REAL get_rate
        # returns None when CLOUD_HOSTED is False and DEFAULT is None.
        allowed = self.throttle.allow_request(request, None)

        assert allowed is True


class TestAgentTokenRateThrottles:
    @pytest.fixture(autouse=True)
    def setup_test_env(self, settings):
        settings.CACHES = {
            "default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}
        }
        from django.core.cache import caches, cache

        try:
            del caches["default"]
        except (AttributeError, KeyError):
            pass
        cache.clear()
        self.factory = APIRequestFactory()

    def _request(self, **auth):
        request = self.factory.get("/")
        request.user = Mock(is_authenticated=True)
        request.auth = auth
        return request

    def _throttle(self, cls, rate):
        from django.core.cache import cache

        throttle = cls()
        throttle.cache = cache
        throttle.rate = rate
        throttle.num_requests, throttle.duration = throttle.parse_rate(rate)
        return throttle

    def test_each_token_has_its_own_allowance(self):
        from api.throttling import AgentRuntimeRateThrottle

        agent = Mock(pk="agent-1")
        first = self._request(agent=agent, agent_token=Mock(pk="token-1"))
        second = self._request(agent=agent, agent_token=Mock(pk="token-2"))
        throttle = self._throttle(AgentRuntimeRateThrottle, "2/min")
        assert throttle.allow_request(first, None)
        assert throttle.allow_request(first, None)
        assert not throttle.allow_request(first, None)
        assert throttle.allow_request(second, None)
        assert "agent_token_token-1" in throttle.get_cache_key(first, None)
        personal = self._request(org_member=Mock(pk=7), user_token=Mock(pk="pat-1"))
        assert "user_token_pat-1" in throttle.get_cache_key(personal, None)

    def test_a_limit_reached_is_logged_once_a_window(self):
        from api.throttling import AgentRequestsRateThrottle

        request = self._request(agent_token=Mock(pk="token-1"))
        throttle = self._throttle(AgentRequestsRateThrottle, "1/min")
        with patch("api.throttling.logger") as logger:
            assert throttle.allow_request(request, None)
            for _ in range(3):
                assert not throttle.allow_request(request, None)
        assert logger.warning.call_count == 1
        assert "agent_requests" in logger.warning.call_args.args

    def test_agent_routes_use_their_own_limits(self):
        from api.throttling import (
            AgentRequestsRateThrottle,
            AgentRuntimeRateThrottle,
        )
        from api.views.agents.app_secrets import AgentAppAccessView
        from api.views.agents.events import AgentRuntimeEventsView
        from api.views.agents.management import AgentRegistryView
        from api.views.agents.views import (
            AgentIdentityView,
            AgentRequestCancelView,
            AgentRequestCollectionView,
            AgentRequestDetailView,
            AgentRuntimeCapabilitiesView,
            AgentRuntimeConfigView,
            AgentRuntimeContextView,
        )

        for view in (
            AgentIdentityView,
            AgentRegistryView,
            AgentRuntimeConfigView,
            AgentRuntimeContextView,
            AgentRuntimeCapabilitiesView,
            AgentRuntimeEventsView,
        ):
            assert view.throttle_classes == [AgentRuntimeRateThrottle], view
        for view in (
            AgentRequestCollectionView,
            AgentRequestDetailView,
            AgentRequestCancelView,
        ):
            assert view.throttle_classes == [AgentRequestsRateThrottle], view
        assert AgentAppAccessView.throttle_classes == [PlanBasedRateThrottle]

    def test_a_login_request_limit_reached_is_logged_once(self, settings):
        from api.utils import webauth

        settings.WEBAUTH_MAX_OPENS_PER_MINUTE = 2
        with patch("api.utils.webauth.logger") as logger:
            for _ in range(2):
                webauth.limit("open", "203.0.113.9", 2)
                webauth.limit_instance_opens()
            for _ in range(3):
                with pytest.raises(webauth.RateLimited):
                    webauth.limit("open", "203.0.113.9", 2)
                with pytest.raises(webauth.RateLimited):
                    webauth.limit_instance_opens()
        assert logger.warning.call_count == 2
