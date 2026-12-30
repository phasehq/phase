"""Checking Nomad credentials before a sync is set up or edited."""

from types import SimpleNamespace
from unittest.mock import patch

import pytest
import requests

from api.utils.syncing.nomad import main as nomad


def _refused(status, text):
    return requests.HTTPError(response=SimpleNamespace(status_code=status, text=text))


@pytest.mark.parametrize(
    ("answer", "valid"),
    [
        (None, True),
        (_refused(403, "Permission denied"), False),
        # A cluster without ACLs has no token to look up, and syncs with any
        (_refused(400, "ACL support disabled"), True),
        (_refused(400, "Invalid request"), False),
    ],
    ids=["token found", "token refused", "no ACLs", "bad request"],
)
def test_credentials_are_valid_where_the_cluster_takes_them(answer, valid):
    with patch.object(nomad, "get_nomad_token_info", side_effect=answer):
        assert nomad.test_nomad_creds("cred-1") is valid
