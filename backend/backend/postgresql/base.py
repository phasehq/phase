"""Django's Postgres backend, except that opening a connection is tried again
for a while, so a database restart or failover delays requests instead of
failing them. Only connecting is retried: nothing has been sent by then."""

import logging
import time

from django.db import Error
from django.db.backends.postgresql import base

logger = logging.getLogger(__name__)

# How long requests wait for a database that is away, below the 30 seconds
# Phase's clients wait. After that they fail at once, which keeps workers free.
WAIT_SECONDS = 20
PAUSE_SECONDS = 0.5

# Refusals that another attempt won't change
PERMANENT_ERRORS = (
    "password authentication failed",
    "does not exist",
    "no pg_hba.conf entry",
)


class DatabaseUnavailable(base.Database.OperationalError):
    """No connection could be opened."""


class DatabaseWrapper(base.DatabaseWrapper):
    # Time of this process's first failure since it last connected
    away_since = None

    def get_new_connection(self, conn_params):
        while True:
            try:
                connection = super().get_new_connection(conn_params)
            except base.Database.OperationalError as error:
                # After a lost commit the request may have been saved, so it must
                # not be told to try again
                if isinstance(error.__context__, Error) or any(
                    text in str(error) for text in PERMANENT_ERRORS
                ):
                    raise
                now = time.monotonic()
                if DatabaseWrapper.away_since is None:
                    DatabaseWrapper.away_since = now
                    logger.warning("Can't connect to the database, retrying: %s", error)
                if now - DatabaseWrapper.away_since >= WAIT_SECONDS:
                    raise DatabaseUnavailable(*error.args) from error
            else:
                DatabaseWrapper.away_since = None
                return connection
            time.sleep(PAUSE_SECONDS)
