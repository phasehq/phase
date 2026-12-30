import json
from unittest.mock import Mock, patch

from api.utils.syncing.railway.main import sync_railway_secrets


def test_a_refused_sync_logs_railways_errors_as_json():
    errors = [{"message": "Not Authorized", "path": None}]
    with patch(
        "api.utils.syncing.railway.main.get_credentials",
        return_value={"api_token": "token"},
    ), patch(
        "api.utils.syncing.railway.main.requests.post",
        return_value=Mock(status_code=200, json=lambda: {"errors": errors}),
    ):
        success, result = sync_railway_secrets(
            [("KEY", "value", "")], "credential", "project", "environment"
        )

    assert success is False
    # The console formats the JSON it finds in a run's log
    prefix, _, logged = result["message"].partition(": ")
    assert prefix == "Error syncing secrets"
    assert json.loads(logged) == errors
