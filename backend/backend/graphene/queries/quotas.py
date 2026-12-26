from api.utils.access.permissions import user_is_org_member
from api.models import (
    ActivatedPhaseLicense,
    Agent,
    App,
    Organisation,
)
from django.conf import settings
from backend.quotas import PLAN_CONFIG, get_org_seats_used

CLOUD_HOSTED = settings.APP_HOST == "cloud"


def resolve_organisation_plan(self, info, organisation_id):
    if user_is_org_member(info.context.user, organisation_id):

        organisation = Organisation.objects.get(id=organisation_id)

        # Copy: the counts below are per organisation, and PLAN_CONFIG is shared.
        plan = dict(PLAN_CONFIG[organisation.plan])

        plan["seats_used"] = get_org_seats_used(organisation)

        if not CLOUD_HOSTED and organisation.plan == Organisation.FREE_PLAN:
            seat_limit = None

        else:
            from ee.billing.utils import get_org_seat_limit

            seat_limit = get_org_seat_limit(organisation)

        plan["seat_limit"] = seat_limit

        plan["app_count"] = App.objects.filter(
            organisation=organisation, deleted_at=None
        ).count()

        plan["agent_count"] = Agent.objects.filter(
            organisation=organisation, deleted_at=None
        ).count()

        plan["viewer_has_created_agent"] = Agent.objects.filter(
            organisation=organisation, created_by__user=info.context.user
        ).exists()

        return plan
