from rest_framework.views import exception_handler
from rest_framework.exceptions import ValidationError
from django.core.exceptions import PermissionDenied
from django.http import JsonResponse
from django.views import defaults
import logging
import os
import sys
import traceback

from backend.postgresql.base import DatabaseUnavailable

logger = logging.getLogger(__name__)


def _database_unavailable(exc):
    return isinstance(getattr(exc, "__cause__", None), DatabaseUnavailable)


def _unavailable_response():
    return JsonResponse(
        {"error": "Phase is temporarily unavailable. Try again in a few seconds."},
        status=503,
        headers={"Retry-After": "5"},
    )


def server_error(request):
    """Django's handler500, which also covers middleware and plain views."""
    if _database_unavailable(sys.exc_info()[1]):
        return _unavailable_response()
    return defaults.server_error(request)


def custom_exception_handler(exc, context):
    """Convert REST framework exceptions to JSON. Anything DRF doesn't
    recognise (AttributeError, TypeError, RecursionError, etc.) is
    funnelled through here too so the public API never returns Django's
    HTML 500 debug page."""
    if os.getenv("DEBUG") == "True":
        print(traceback.format_exc())

    if _database_unavailable(exc):
        return _unavailable_response()

    if isinstance(exc, PermissionDenied):
        return JsonResponse({"error": str(exc)}, status=403)

    if isinstance(exc, ValidationError):
        if isinstance(exc.detail, dict):
            error_message = next(iter(exc.detail.values()))[0]
        elif isinstance(exc.detail, list):
            error_message = exc.detail[0]
        else:
            error_message = str(exc)
        return JsonResponse({"error": error_message}, status=403)

    response = exception_handler(exc, context)
    if response is not None:
        if "detail" in response.data:
            response.data["error"] = response.data.pop("detail")
        # DRF has already set the authenticator's own challenge; a refused
        # device proof replaces it so clients can tell the two 401s apart.
        proof_challenge = getattr(exc, "proof_challenge", None)
        if proof_challenge:
            response["WWW-Authenticate"] = proof_challenge
        return response

    # No DRF mapping → unhandled. Log the stack and return JSON 500
    # instead of letting Django render its HTML debug page (info-leak
    # and breaks the JSON contract).
    logger.exception("Unhandled exception in API view", exc_info=exc)
    return JsonResponse(
        {"error": "Internal server error."},
        status=500,
    )
