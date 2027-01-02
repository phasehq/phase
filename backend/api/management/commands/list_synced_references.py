from django.core.management.base import BaseCommand

from api.models import EnvironmentSync, Secret, SecretEvent
from api.utils.reference_access import ReferenceGuard, ReferenceWalk, references_in


class Command(BaseCommand):
    help = (
        "List the secrets that active syncs send and that refer to an environment "
        "that whoever added the reference can't read. Changes nothing and prints no "
        "values."
    )

    def add_arguments(self, parser):
        parser.add_argument("--org", help="Only this organisation, by name")

    def handle(self, *args, **options):
        syncs = EnvironmentSync.objects.filter(
            deleted_at=None,
            is_active=True,
            environment__deleted_at=None,
            environment__app__deleted_at=None,
        ).select_related("environment__app__organisation")
        if options["org"]:
            syncs = syncs.filter(environment__app__organisation__name=options["org"])

        found = 0
        for sync in syncs.order_by("environment__app__organisation__name", "id"):
            environment, app = sync.environment, sync.environment.app
            # One walk for everyone who added a reference, which remembers what it read
            walks = {}
            opener = ReferenceWalk(lambda _: False)
            for secret in Secret.objects.filter(
                environment=environment, path=sync.path, deleted_at=None
            ).iterator():
                value = opener.open(environment, secret.value)
                for reference in references_in(value):
                    who, account, is_service_account = self._added_by(
                        secret, reference, opener
                    )
                    if who not in walks:
                        guard = account and ReferenceGuard(account, is_service_account)
                        walks[who] = ReferenceWalk(
                            lambda target, guard=guard: str(target.id)
                            == str(environment.id)
                            or bool(guard and guard.can_read_secrets(target))
                        )
                    only_this = (f"${{{reference}}}", environment, ())
                    if walks[who].first_unreadable([only_this]) is None:
                        continue
                    found += 1
                    key = opener.open(environment, secret.key)
                    line = (
                        f"{app.organisation.name} | {app.name} | {environment.name} "
                        f"{sync.path} | {key} refers to ${{{reference}}} | added by "
                        f"{who} | sent to {sync.service} (sync {sync.id})"
                    )
                    # Names can hold anything, also line breaks and escape codes
                    self.stdout.write(
                        "".join(c if c.isprintable() else "\ufffd" for c in line)
                    )
        self.stdout.write(f"{found} found in {syncs.count()} active syncs")

    @staticmethod
    def _added_by(secret, reference, opener):
        """(who it was, the account to check or None, whether it is a service
        account), by the secret's history."""

        added = None
        for event in (
            SecretEvent.objects.filter(
                secret=secret, event_type__in=[SecretEvent.CREATE, SecretEvent.UPDATE]
            )
            .select_related("user__user", "service_account", "agent")
            .order_by("-timestamp")
            .iterator()
        ):
            if reference not in references_in(
                opener.open(secret.environment, event.value)
            ):
                break
            added = event
        if added is not None and added.user is not None:
            left = " (has left)" if added.user.deleted_at is not None else ""
            return added.user.user.email + left, added.user.user, False
        if added is not None and added.service_account is not None:
            account = added.service_account
            return f"service account {account.name} ({account.id})", account, True
        if added is not None and added.agent is not None:
            return f"Agent {added.agent.name}", None, False
        return "unknown", None, False
