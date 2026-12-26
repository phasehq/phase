import logging

from rest_framework.throttling import SimpleRateThrottle
from django.conf import settings

CLOUD_HOSTED = settings.APP_HOST == "cloud"

logger = logging.getLogger(__name__)


class LoggedRateThrottle(SimpleRateThrottle):
    """Logs the first refusal of each caller in each window."""

    def throttle_failure(self):
        if self.cache.add(f"{self.key}:logged", 1, timeout=self.duration):
            logger.warning(
                "Rate limit reached: %s, %s requests in %ss, for %s",
                self.scope,
                self.num_requests,
                self.duration,
                self.key,
            )
        return super().throttle_failure()


class TokenRateThrottle(LoggedRateThrottle):
    """Limits each token on its own, so one machine or script cannot use up
    another's allowance."""

    holders = (
        "agent_token",
        "user_token",
        "service_account_token",
        "org_member",
        "service_account",
        "agent",
    )

    def get_cache_key(self, request, view):
        auth = request.auth if isinstance(request.auth, dict) else {}
        for holder in self.holders:
            if auth.get(holder) is not None:
                ident = f"{holder}_{auth[holder].pk}"
                break
        else:
            ident = f"anon_{self.get_ident(request)}"
        return self.cache_format % {"scope": self.scope, "ident": ident}


class AgentRuntimeRateThrottle(TokenRateThrottle):
    scope = "agent_runtime"


class AgentRequestsRateThrottle(TokenRateThrottle):
    scope = "agent_requests"


class PlanBasedRateThrottle(LoggedRateThrottle):
    """
    Limits the rate of API calls based on the Organisation's plan.
    Uses the pre-fetched organisation data from request.auth to avoid DB lookups.
    """

    scope = "plan_based"

    def get_cache_key(self, request, view):
        # Identify the user or service account
        ident = self.get_ident(request)

        if request.user.is_authenticated and request.auth:
            if request.auth.get("org_member"):
                ident = f"user_{request.auth['org_member'].id}"
            elif request.auth.get("service_account"):
                ident = f"sa_{request.auth['service_account'].id}"
            elif request.auth.get("agent"):
                ident = f"agent_{request.auth['agent'].id}"
        else:
            ident = f"anon_{ident}"

        return self.cache_format % {"scope": self.scope, "ident": ident}

    def allow_request(self, request, view):
        """
        Override allow_request to dynamically set the rate based on the request user's plan.
        """
        # Default fallback (reads from REST_FRAMEWORK['DEFAULT_THROTTLE_RATES']['plan_based'])
        new_rate = self.get_rate()

        if request.user.is_authenticated and request.auth:
            env = request.auth.get("environment")
            if env:
                try:
                    plan = env.app.organisation.plan
                    new_rate = self.get_rate_for_plan(plan)
                except AttributeError:
                    pass
            else:
                # App-only mode fallback (e.g. environments CRUD API)
                app = request.auth.get("app")
                if app:
                    try:
                        plan = app.organisation.plan
                        new_rate = self.get_rate_for_plan(plan)
                    except AttributeError:
                        pass
                else:
                    # Org-only mode fallback (e.g. apps CRUD API)
                    org = request.auth.get("organisation")
                    if org:
                        try:
                            plan = org.plan
                            new_rate = self.get_rate_for_plan(plan)
                        except AttributeError:
                            pass

        # Update the throttle configuration for this specific request
        self.rate = new_rate
        self.num_requests, self.duration = self.parse_rate(self.rate)

        return super().allow_request(request, view)

    @staticmethod
    def get_rate_for_plan(plan):
        # If self-hosted return the default rate limit. If not set, this will disable throttling
        if not CLOUD_HOSTED:
            return settings.PLAN_RATE_LIMITS["DEFAULT"]
        return settings.PLAN_RATE_LIMITS.get(plan, settings.PLAN_RATE_LIMITS["DEFAULT"])


class ClientIPRateThrottle(SimpleRateThrottle):
    """Limits requests per client IP, as `get_client_ip` determines it, rather
    than DRF's default, which keys on the whole X-Forwarded-For header.
    Subclasses set `scope` and `rate`."""

    def get_cache_key(self, request, view):
        from api.utils.access.ip import get_client_ip

        ident = get_client_ip(request) or "unknown"
        return self.cache_format % {"scope": self.scope, "ident": ident}
