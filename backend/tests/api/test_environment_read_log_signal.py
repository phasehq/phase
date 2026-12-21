"""Deleting an environment deletes its reads from the read log, which has no
foreign key for the delete to cascade through."""

from types import SimpleNamespace
from unittest.mock import patch

from django.db.models.signals import post_delete

from api import signals
from api.models import Environment


def test_the_receiver_listens_for_every_environment_delete():
    receivers = post_delete._live_receivers(Environment)
    listening = [receiver for group in receivers for receiver in group]

    assert signals._environment_post_delete in listening


def test_the_reads_go_once_the_delete_is_committed():
    # Until then a request already under way can still log one
    with patch.object(signals.transaction, "on_commit") as on_commit, patch(
        "api.utils.secret_read_log.delete_environment_read_logs"
    ) as delete:
        signals._environment_post_delete(Environment, SimpleNamespace(id="env-1"))

        delete.assert_not_called()
        (after_commit,) = on_commit.call_args.args
        after_commit()

    delete.assert_called_once_with("env-1")
    # A failure must not undo the delete, nor stop the other environments'
    assert on_commit.call_args.kwargs == {"robust": True}
