"""Tests for connecting to the database: retries, and the answer when it stays
away."""

from unittest.mock import patch

import pytest
from django.db import OperationalError
from django.db.backends.postgresql import base as django_base
from django.test import RequestFactory

from backend import exceptions
from backend.postgresql import base

_CONNECT = "django.db.backends.postgresql.base.DatabaseWrapper.get_new_connection"
_Refused = django_base.Database.OperationalError


def _connect(attempts, clock=None):
    wrapper = base.DatabaseWrapper({"NAME": "phase"})
    with patch(_CONNECT, side_effect=attempts) as connect, patch.object(
        base.time, "sleep"
    ), patch.object(base.time, "monotonic", side_effect=clock or [0] * 10):
        try:
            return wrapper.get_new_connection({}), connect.call_count
        except _Refused as error:
            return error, connect.call_count


def test_connecting_is_tried_again_until_it_works():
    attempts = [_Refused("Connection refused"), _Refused("timeout expired"), "open"]

    assert _connect(attempts) == ("open", 3)


def test_gives_up_when_the_database_stays_away():
    error, count = _connect([_Refused("Connection refused")] * 9, clock=[0, 5, 10, 15])

    assert isinstance(error, base.DatabaseUnavailable)
    assert count == 3


def test_a_wrong_password_is_not_tried_again():
    error, count = _connect([_Refused("FATAL:  password authentication failed")] * 2)

    assert not isinstance(error, base.DatabaseUnavailable)
    assert count == 1


def _failure(cause):
    try:
        raise OperationalError("no database") from cause
    except OperationalError as error:
        return error


@pytest.mark.parametrize(
    "cause, status",
    [(base.DatabaseUnavailable("timeout expired"), 503), (_Refused("deadlock"), 500)],
)
def test_only_a_missing_connection_is_reported_as_temporary(cause, status):
    error = _failure(cause)

    api = exceptions.custom_exception_handler(error, {})
    with patch.object(exceptions.sys, "exc_info", return_value=(None, error, None)):
        other = exceptions.server_error(RequestFactory().get("/"))

    assert (api.status_code, other.status_code) == (status, status)
    assert api.headers.get("Retry-After") == ("5" if status == 503 else None)
