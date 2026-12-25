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


@pytest.fixture(autouse=True)
def _database_was_there(monkeypatch):
    monkeypatch.setattr(base.DatabaseWrapper, "away_since", None)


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


def test_requests_wait_only_at_the_start_of_an_outage():
    down = [_Refused("Connection refused")] * 9

    error, count = _connect(down, clock=[0, 10, 20])
    assert isinstance(error, base.DatabaseUnavailable)
    assert count == 3

    error, count = _connect(down, clock=[25])
    assert isinstance(error, base.DatabaseUnavailable)
    assert count == 1

    assert _connect(["open"]) == ("open", 1)
    assert _connect([*down[:2], "open"], clock=[100, 110]) == ("open", 3)


@pytest.mark.parametrize(
    "earlier, attempts", [(OperationalError("lost commit"), 1), (AttributeError(), 3)]
)
def test_a_lost_commit_is_not_reported_as_temporary(earlier, attempts):
    try:
        raise earlier
    except type(earlier):
        error, count = _connect([_Refused("Connection refused")] * 3, clock=[0, 10, 20])

    assert count == attempts
    assert isinstance(error, base.DatabaseUnavailable) == (attempts > 1)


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
