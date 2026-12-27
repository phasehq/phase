"""Source fetch semantics: the commit-safety watermark.

Events are timestamped inside the writing transaction — a slow transaction
can commit an older-timestamped event after a newer one was fetched and
shipped, landing it permanently behind the cursor. `fetch` therefore only
returns events older than SHIP_WATERMARK_SECONDS.
"""

from datetime import timedelta
from unittest.mock import MagicMock, call, patch
from uuid import uuid4

from django.utils import timezone

from ee.integrations.logs.streams import sources as sources_mod


def test_fetch_applies_commit_watermark():
    source = sources_mod.OrgAuditLogSource()
    qs = MagicMock()
    qs.filter.return_value.order_by.return_value.__getitem__.return_value = []

    with patch.object(sources_mod.OrgAuditLogSource, "_queryset", return_value=qs):
        result = source.fetch(
            MagicMock(), {"ts": timezone.now().isoformat(), "id": ""}, 10
        )

    assert result == []
    watermark = qs.filter.call_args.kwargs["timestamp__lt"]
    age = (timezone.now() - watermark).total_seconds()
    assert (
        sources_mod.SHIP_WATERMARK_SECONDS - 5
        <= age
        <= sources_mod.SHIP_WATERMARK_SECONDS + 5
    )


def test_cursor_filter_carries_redundant_sargable_lower_bound():
    """The timestamp__gte bound is semantically redundant with the OR arms
    but load-bearing: Postgres derives no lower scan bound across an OR, so
    dropping it reverts the tail query to an O(org-history) ordered scan.
    Behaviorally invisible by design — pinned structurally instead."""
    q = sources_mod.LogSource()._cursor_filter(
        {"ts": "2026-07-30T12:00:00+00:00", "id": "e-5"}
    )
    assert "timestamp__gte" in str(q)


class _Rows:
    """Stands in for a queryset over rows that are given. `seen` collects
    the filters every queryset derived from it was given."""

    def __init__(self, rows, seen=None):
        self.rows = list(rows)
        self.seen = [] if seen is None else seen

    def filter(self, *conditions, **lookups):
        self.seen.append((conditions, lookups))
        return self

    def order_by(self, *fields):
        assert fields == ("timestamp", "id")
        ordered = sorted(self.rows, key=lambda row: (row.timestamp, str(row.id)))
        return _Rows(ordered, self.seen)

    def values_list(self, field, flat):
        return _Rows([getattr(row, field) for row in self.rows], self.seen)

    def first(self):
        return self.rows[0] if self.rows else None

    def count(self):
        return len(self.rows)

    def __getitem__(self, limit):
        return _Rows(self.rows[limit], self.seen)

    def __iter__(self):
        return iter(self.rows)


class TestSecretReadLogSource:
    source = sources_mod.SecretReadLogSource()
    now = timezone.now()
    cursor = {"ts": (now - timedelta(hours=1)).isoformat(), "id": ""}

    def _fetch(self, minutes_ago):
        from api.models import SecretReadEvent
        from api.utils.secret_read_log import event_id

        when = self.now - timedelta(minutes=minutes_ago)
        return SecretReadEvent(id=event_id(when), timestamp=when)

    def _per_secret(self, minutes_ago):
        from api.models import SecretEvent

        when = self.now - timedelta(minutes=minutes_ago)
        return SecretEvent(id=str(uuid4()), timestamp=when, event_type="R")

    def _source(self, fetches=(), per_secret=()):
        """The source over these rows, the read log's sets stood in for."""
        self.fetches, self.per_secret = _Rows(fetches), _Rows(per_secret)
        return (
            patch.object(self.source, "_fetches", return_value=self.fetches),
            patch.object(self.source, "_per_secret", return_value=self.per_secret),
            patch("api.utils.secret_read_log.read_sets", return_value={}),
        )

    def test_it_is_registered(self):
        assert sources_mod.get_source("secret_reads") is sources_mod.SOURCES["secret_reads"]
        assert isinstance(sources_mod.SOURCES["secret_reads"], sources_mod.SecretReadLogSource)

    def test_a_stream_that_has_shipped_none_starts_before_every_id_of_each_kind(self):
        # The stored cursor of a new stream has "" for an id, which is no UUID
        fetches, per_secret, _ = self._source()
        with fetches, per_secret:
            self.source._after(MagicMock(), self.cursor)

        ((of_fetches,), _), ((of_per_secret,), _) = self.fetches.seen + self.per_secret.seen
        assert "('id__gt', UUID('00000000-0000-0000-0000-000000000000'))" in str(of_fetches)
        assert "('id__gt', '')" in str(of_per_secret)

    def test_it_resumes_after_the_last_id_shipped(self):
        event = self._fetch(5)
        cursor = self.source.cursor_of(event)
        q = self.source._cursor_filter(cursor)

        assert cursor["id"] == str(event.id)
        assert f"('id__gt', '{event.id}')" in str(q)
        assert "timestamp__gte" in str(q)

    def test_cursor_ids_compare_as_text_in_the_order_the_database_sorts_them(self):
        # The engine compares the cursor ids it stores as text
        from api.utils.secret_read_log import event_id

        ids = sorted(
            event_id(self.now + timedelta(microseconds=n % 7)) for n in range(200)
        )

        assert [str(i) for i in ids] == sorted(str(i) for i in ids)

    def test_both_kinds_of_read_are_merged_by_time_up_to_the_limit(self):
        # A fetch logged per secret, between two logged as one event each
        early, late = self._fetch(30), self._fetch(10)
        between = [self._per_secret(20), self._per_secret(20)]
        fetches, per_secret, read_sets = self._source([late, early], between)
        with fetches, per_secret, read_sets:
            everything = self.source.fetch(MagicMock(), self.cursor, 500)
            first_three = self.source.fetch(MagicMock(), self.cursor, 3)

        assert everything == [early, *sorted(between, key=lambda e: e.id), late]
        assert first_three == everything[:3]

    def test_only_what_is_older_than_the_watermark_ships(self):
        fetches, per_secret, read_sets = self._source()
        with fetches, per_secret, read_sets:
            self.source.fetch(MagicMock(), self.cursor, 10)

        for rows in (self.fetches, self.per_secret):
            watermark = rows.seen[-1][1]["timestamp__lt"]
            age = (timezone.now() - watermark).total_seconds()
            assert abs(age - sources_mod.SHIP_WATERMARK_SECONDS) < 5

    def test_the_secrets_of_a_chunk_are_loaded_in_one_query_for_its_fetches(self):
        first, second = self._fetch(30), self._fetch(10)
        one_secret = self._per_secret(20)
        fetches, per_secret, _ = self._source([first, second], [one_secret])
        with fetches, per_secret, patch(
            "api.utils.secret_read_log.read_sets", return_value={"key-a": (["s-1"], [3])}
        ) as read_sets, patch(
            "api.utils.secret_read_log.set_key", side_effect=["key-a", "key-b"]
        ):
            self.source.fetch(MagicMock(), self.cursor, 500)

        read_sets.assert_called_once_with([first, second])
        assert (first.secret_ids, first.secret_versions) == (["s-1"], [3])
        assert (second.secret_ids, second.secret_versions) == ([], [])
        assert not hasattr(one_secret, "secret_ids")

    def test_a_retry_of_a_range_gets_both_kinds_and_their_secrets(self):
        fetch, one_secret = self._fetch(10), self._per_secret(20)
        fetches, per_secret, _ = self._source([fetch], [one_secret])
        with fetches, per_secret, patch(
            "api.utils.secret_read_log.read_sets", return_value={}
        ) as read_sets:
            found = self.source.fetch_range(MagicMock(), self.now, self.now)

        assert found == [one_secret, fetch]
        read_sets.assert_called_once_with([fetch])

    def test_what_is_waiting_counts_both_kinds(self):
        fetches, per_secret, _ = self._source(
            [self._fetch(30)], [self._per_secret(40), self._per_secret(20)]
        )
        with fetches, per_secret:
            count = self.source.count_before(MagicMock(), self.cursor, self.now)
            oldest = self.source.oldest_pending_timestamp(MagicMock(), self.cursor)

        assert count == 3
        assert oldest == self.now - timedelta(minutes=40)

    def test_nothing_waiting_has_no_oldest(self):
        fetches, per_secret, _ = self._source()
        with fetches, per_secret:
            assert self.source.oldest_pending_timestamp(MagicMock(), self.cursor) is None

    def test_each_kind_ships_in_its_own_shape(self):
        organisation = MagicMock()
        fetch, one_secret = self._fetch(10), self._per_secret(20)
        with patch.object(
            sources_mod, "secret_read_event_to_envelope", return_value="a fetch"
        ) as as_fetch, patch.object(
            sources_mod, "secret_event_to_envelope", return_value="one secret"
        ) as as_one_secret:
            shipped = [
                self.source.serialize(fetch, organisation),
                self.source.serialize(one_secret, organisation),
            ]

        assert shipped == ["a fetch", "one secret"]
        as_fetch.assert_called_once_with(fetch, organisation)
        as_one_secret.assert_called_once_with(one_secret, organisation)

    def test_it_reads_only_the_organisations_environments(self):
        model = MagicMock()
        organisation = MagicMock()
        with patch.object(sources_mod.apps, "get_model", return_value=model):
            self.source._fetches(organisation)
            self.source._per_secret(organisation)

        assert model.objects.filter.call_args_list == [
            call(environment__app__organisation=organisation)
        ] * 2
        events = model.objects.filter.return_value.select_related.return_value
        events.filter.assert_called_once_with(event_type=model.READ)

    def test_each_kind_is_loaded_with_the_relations_its_model_has(self):
        # An Agent's read is a secret event: the read log has no Agent columns
        from api.models import Organisation

        organisation = Organisation(id=uuid4())
        fetches = str(self.source._fetches(organisation).query)
        per_secret = str(self.source._per_secret(organisation).query)

        assert "api_agent" not in fetches
        for table in ("api_agent", "api_agenttoken", "api_agentworkflow"):
            assert f'JOIN "{table}"' in per_secret


def test_the_secrets_source_loads_the_agent_that_made_each_event():
    from api.models import Organisation

    events = sources_mod.SecretEventLogSource()._queryset(Organisation(id=uuid4()))

    for table in ("api_agent", "api_agenttoken", "api_agentworkflow"):
        assert f'JOIN "{table}"' in str(events.query)


def test_the_secrets_source_ships_no_reads():
    # They are the reads source's, wherever they were logged
    model = MagicMock()
    with patch.object(sources_mod.apps, "get_model", return_value=model):
        sources_mod.SecretEventLogSource()._queryset(MagicMock())

    events = model.objects.filter.return_value.select_related.return_value
    events.exclude.assert_called_once_with(event_type=model.READ)
