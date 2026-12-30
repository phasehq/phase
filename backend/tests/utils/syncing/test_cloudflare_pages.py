"""Cloudflare Pages: listing every page of an account's projects."""

from unittest.mock import MagicMock, patch

import pytest

from api.utils.syncing.cloudflare.pages import list_cloudflare_pages


def _project(number):
    return {"id": f"id-{number}", "name": f"site-{number}"}


def _response(projects, status=200, **result_info):
    response = MagicMock(status_code=status)
    response.json.return_value = {"result": projects, "result_info": result_info}
    return response


def _pages(get):
    return [call.kwargs["params"]["page"] for call in get.call_args_list]


@patch("api.utils.syncing.cloudflare.pages.requests.get")
def test_lists_the_projects_of_every_page(get):
    get.side_effect = [
        _response([_project(1), _project(2)], page=1, per_page=2),
        _response([_project(3), _project(4)], page=2, per_page=2),
        _response([_project(5)], page=3, per_page=2),
    ]

    projects = list_cloudflare_pages("account", "token")

    assert [project["name"] for project in projects] == [
        f"site-{number}" for number in range(1, 6)
    ]
    assert projects[0] == {
        "name": "site-1",
        "deployment_id": "id-1",
        "environments": ["production", "preview"],
    }
    assert _pages(get) == [1, 2, 3]
    assert get.call_args.args[0].endswith("/accounts/account/pages/projects")


@patch("api.utils.syncing.cloudflare.pages.requests.get")
def test_stops_at_the_last_page_cloudflare_counts(get):
    get.side_effect = [
        _response([_project(1), _project(2)], page=1, per_page=2, total_pages=2),
        _response([_project(3), _project(4)], page=2, per_page=2, total_pages=2),
    ]

    assert len(list_cloudflare_pages("account", "token")) == 4
    assert _pages(get) == [1, 2]


@patch("api.utils.syncing.cloudflare.pages.requests.get")
def test_asks_once_more_when_cloudflare_does_not_say_how_long_a_page_is(get):
    get.side_effect = [_response([_project(1)]), _response([])]

    assert len(list_cloudflare_pages("account", "token")) == 1
    assert _pages(get) == [1, 2]


@patch("api.utils.syncing.cloudflare.pages.requests.get")
def test_lists_each_project_once_if_the_page_asked_for_is_ignored(get):
    get.return_value = _response([_project(1), _project(2)])

    assert len(list_cloudflare_pages("account", "token")) == 2
    assert _pages(get) == [1, 2]


@pytest.mark.parametrize(
    ("status", "message"),
    [(401, "Incorrect credentials"), (403, "Incorrect credentials"), (500, "verify")],
)
@patch("api.utils.syncing.cloudflare.pages.requests.get")
def test_says_why_a_page_could_not_be_listed(get, status, message):
    get.side_effect = [
        _response([_project(1), _project(2)], page=1, per_page=2),
        _response([], status=status),
    ]

    with pytest.raises(Exception, match=message):
        list_cloudflare_pages("account", "token")
