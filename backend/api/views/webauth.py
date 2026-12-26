"""The three endpoints the Phase CLI uses for a relayed login.

    POST webauth/v2/                        open a login request
    GET  webauth/v2/<sessionId>/            poll it
    POST webauth/v2/<sessionId>/complete/   say the token arrived

The CLI has no credentials yet, so these take anonymous traffic. They are
plain views on purpose: no authentication, no session, no CSRF check, and
nothing runs except what is written here. They read and write the cache only,
never the database. Nothing from a request is logged.
"""

import json
import logging

from django.http import JsonResponse
from django.utils.decorators import method_decorator
from django.views import View
from django.views.decorators.csrf import csrf_exempt

from api.utils import webauth
from api.utils.access.ip import get_client_ip

logger = logging.getLogger(__name__)


def _json(data, status=200, retry_after=None):
    response = JsonResponse(data, status=status)
    # Poll secrets and sealed tokens must not sit in any cache on the way.
    response["Cache-Control"] = "no-store"
    if retry_after is not None:
        response["Retry-After"] = str(retry_after)
    return response


def _bad_request(message):
    return _json({"error": message}, status=400)


def _not_found():
    # One answer for unknown, expired, malformed and wrong secret.
    return _json({"error": "Login request not found."}, status=404)


def _too_many(limited):
    return _json(
        {"error": f"Too many requests. Try again in {limited.retry_after} seconds."},
        status=429,
        retry_after=limited.retry_after,
    )


def _unavailable(error):
    # The kind of failure only: its text could carry request data.
    logger.warning("Login request store unavailable: %s", type(error).__name__)
    return _json(
        {"error": "Login requests are unavailable right now. Try again shortly."},
        status=503,
    )


def _declared_length(request):
    """The body length the caller declared. Without a usable Content-Length
    the server reads no body at all, so that counts as zero."""
    try:
        return int(request.META.get("CONTENT_LENGTH") or 0)
    except ValueError:
        return 0


class _WebAuthView(View):
    def http_method_not_allowed(self, request, *args, **kwargs):
        response = _json({"error": "Method not allowed."}, status=405)
        response["Allow"] = ", ".join(self._allowed_methods())
        return response


@method_decorator(csrf_exempt, name="dispatch")
class WebAuthOpenView(_WebAuthView):
    """Open a login request. The order of the checks is part of the contract
    with the CLI; a request that fails any of them stores nothing."""

    def post(self, request):
        # 1. JSON only, and small. The size is refused from the declared
        #    length, before the body is read.
        if request.content_type != "application/json":
            return _json(
                {"error": "Send the request as application/json."}, status=415
            )
        too_large = _json(
            {
                "error": "The request body can be at most "
                f"{webauth.MAX_OPEN_BODY_BYTES} bytes."
            },
            status=413,
        )
        if _declared_length(request) > webauth.MAX_OPEN_BODY_BYTES:
            return too_large

        # 2. Per-address limit.
        ip_address = get_client_ip(request)
        try:
            webauth.limit(
                "open", webauth.address_key(ip_address), webauth.OPENS_PER_ADDRESS
            )
        except webauth.RateLimited as limited:
            return _too_many(limited)
        except Exception as error:
            return _unavailable(error)

        # 3 and 4. Shape, then the device signature.
        try:
            raw = request.body
        except Exception:
            return _bad_request("The request body could not be read.")
        if len(raw) > webauth.MAX_OPEN_BODY_BYTES:
            return too_large
        try:
            body = json.loads(raw)
        except (ValueError, RecursionError):
            return _bad_request("The request body must be JSON.")
        try:
            fields = webauth.validate_open_request(body)
        except webauth.InvalidRequest as invalid:
            return _bad_request(str(invalid))

        # 5 and 6. Instance-wide ceiling, then store.
        try:
            webauth.limit_instance_opens()
            session, poll_secret = webauth.open_session(fields, ip_address)
        except webauth.RateLimited as limited:
            return _too_many(limited)
        except Exception as error:
            return _unavailable(error)

        return _json(
            {
                "sessionId": session["id"],
                # Shown this once. Only its digest is kept.
                "pollSecret": poll_secret,
                "expiresAt": webauth.as_datetime(session["expiresAt"]).isoformat(),
                "pollInterval": webauth.POLL_INTERVAL_SECONDS,
            },
            status=201,
        )


def _session_for_caller(request, session_id):
    """The live request when the caller holds its poll secret, after counting
    the call: against the request when the secret is right, against the
    caller's address when it is not. None when there is nothing to show."""
    session = webauth.session_for_poll(
        session_id, request.headers.get(webauth.POLL_SECRET_HEADER)
    )
    if session is None:
        webauth.limit(
            "miss",
            webauth.address_key(get_client_ip(request)),
            webauth.MISSES_PER_ADDRESS,
        )
        return None
    webauth.limit("poll", session["id"], webauth.POLLS_PER_REQUEST)
    return session


@method_decorator(csrf_exempt, name="dispatch")
class WebAuthPollView(_WebAuthView):
    """Poll a login request. Only the CLI that opened it holds the secret."""

    def get(self, request, session_id):
        try:
            session = _session_for_caller(request, session_id)
            if session is None:
                return _not_found()
            status, payload = webauth.session_state(session["id"])
        except webauth.RateLimited as limited:
            return _too_many(limited)
        except Exception as error:
            return _unavailable(error)
        return _json({"status": status, "wrappedPayload": payload})


@method_decorator(csrf_exempt, name="dispatch")
class WebAuthCompleteView(_WebAuthView):
    """The CLI has the token: remove the request. The answer is the same
    whether or not there was anything to remove."""

    def post(self, request, session_id):
        try:
            session = _session_for_caller(request, session_id)
            if session is not None:
                webauth.complete_session(session["id"])
        except webauth.RateLimited as limited:
            return _too_many(limited)
        except Exception as error:
            # Everything kept for a request expires on its own.
            logger.warning(
                "Login request store unavailable: %s", type(error).__name__
            )
        return _json({"ok": True})
