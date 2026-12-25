"""Django's Postgres backend, except that opening a connection is tried again
for a while, so a database restart or failover delays requests instead of
failing them. Only connecting is retried: nothing has been sent by then."""

import logging
import time

from django.db.backends.postgresql import base

logger = logging.getLogger(__name__)

# Below the 30 seconds Phase's clients wait for an answer
RETRY_FOR_SECONDS = 15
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
    def get_new_connection(self, conn_params):
        started = time.monotonic()
        attempts = 0
        while True:
            try:
                return super().get_new_connection(conn_params)
            except base.Database.OperationalError as error:
                if any(text in str(error) for text in PERMANENT_ERRORS):
                    raise
                if time.monotonic() - started >= RETRY_FOR_SECONDS:
                    raise DatabaseUnavailable(*error.args) from error
                if not attempts:
                    logger.warning("Can't connect to the database, retrying: %s", error)
            attempts += 1
            time.sleep(PAUSE_SECONDS)
