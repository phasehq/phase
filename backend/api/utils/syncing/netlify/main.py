import re
import time
from urllib.parse import quote

import requests
from graphene import List, ObjectType, String

from api.utils.safe_requests import describe_error
from api.utils.syncing.auth import get_credentials

NETLIFY_API = "https://api.netlify.com/api/v1"
REQUEST_TIMEOUT = (5, 30)
INTERACTIVE_REQUEST_TIMEOUT = (5, 15)
MAX_RATE_LIMIT_RETRIES = 3
MAX_RATE_LIMIT_WAIT_SECONDS = 60
RETRYABLE_STATUS_CODES = (429, 502, 503, 504)
SITES_PAGE_SIZE = 50
MAX_REPORTED_ITEMS = 10

# Deploy contexts a variable can hold its own value for.
EXPLICIT_CONTEXTS = ("production", "deploy-preview", "branch-deploy", "dev", "dev-server")
SYNC_CONTEXTS = (*EXPLICIT_CONTEXTS, "branch", "all")
# Netlify only lets a secret value be set for an explicit context, never for
# local development.
SECRET_CONTEXTS = ("production", "deploy-preview", "branch-deploy", "dev-server", "branch")
# Frameworks build these into public bundles, which Netlify's secret scanning
# would fail.
PUBLIC_KEY_PREFIXES = (
    "NEXT_PUBLIC_",
    "VITE_",
    "GATSBY_",
    "REACT_APP_",
    "NUXT_PUBLIC_",
    "PUBLIC_",
    "EXPO_PUBLIC_",
    "VUE_APP_",
)
# Secret variables can't be used in post processing.
SECRET_SCOPES = ["builds", "functions", "runtime"]

ID_PATTERN = re.compile(r"^[A-Za-z0-9-]{1,64}$")
TOKEN_PATTERN = re.compile(r"^[\x21-\x7e]{1,512}$")
BRANCH_PATTERN = re.compile(r"^[^\s~^:?*\[\\\x00-\x1f\x7f]{1,254}\*?$")
KEY_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,254}$")
MAX_VALUE_LENGTH = 5000
# Read-only variables Netlify sets itself and won't let a site override.
RESERVED_KEYS = frozenset(
    {
        "NETLIFY",
        "BUILD_ID",
        "CONTEXT",
        "NETLIFY_PREVIEW_SERVER",
        "REPOSITORY_URL",
        "BRANCH",
        "HEAD",
        "COMMIT_REF",
        "CACHED_COMMIT_REF",
        "PULL_REQUEST",
        "REVIEW_ID",
        "URL",
        "DEPLOY_URL",
        "DEPLOY_PRIME_URL",
        "DEPLOY_ID",
        "SITE_NAME",
        "SITE_ID",
        "ACCOUNT_ID",
        "INCOMING_HOOK_TITLE",
        "INCOMING_HOOK_URL",
        "INCOMING_HOOK_BODY",
    }
)

CONTEXT_LABELS = {
    "all": "all deploy contexts",
    "production": "Production",
    "deploy-preview": "Deploy Previews",
    "branch-deploy": "Branch deploys",
    "dev": "Local development",
    "dev-server": "Preview Server & Agent Runners",
}


class NetlifySiteType(ObjectType):
    id = String(required=True)
    name = String(required=True)
    url = String()


class NetlifyTeamType(ObjectType):
    id = String(required=True)
    name = String(required=True)
    slug = String()
    sites = List(NetlifySiteType)


class NetlifyError(Exception):
    pass


def validate_netlify_id(value):
    value = str(value or "").strip()
    if not ID_PATTERN.fullmatch(value):
        raise ValueError("Choose a Netlify team and site.")
    return value


def validate_netlify_context(context, branch=None, secret=False):
    """The deploy context a sync writes to, and its branch for "branch"."""
    if context not in SYNC_CONTEXTS:
        raise ValueError("Choose a Netlify deploy context.")
    branch = str(branch or "").strip() or None
    if context == "branch":
        if not branch or not BRANCH_PATTERN.fullmatch(branch):
            raise ValueError("Enter the name of the branch, such as staging or release/*.")
    else:
        branch = None
    if secret and context not in SECRET_CONTEXTS:
        raise ValueError(
            "Netlify can't keep secret values for local development or for all deploy "
            "contexts. Choose another context, or turn off secret values."
        )
    return context, branch


def describe_context(context, branch=None):
    if context == "branch":
        return f"the {branch} branch"
    return CONTEXT_LABELS.get(context, context)


def get_netlify_token(credential_id):
    token = str(get_credentials(credential_id).get("access_token") or "").strip()
    if not TOKEN_PATTERN.fullmatch(token):
        raise NetlifyError(
            "The saved Netlify access token isn't valid. Save the credentials again."
        )
    return token


def netlify_request(
    method, path, token, timeout=REQUEST_TIMEOUT, retries=MAX_RATE_LIMIT_RETRIES, **kwargs
):
    """Call the Netlify API, waiting and retrying while it rate limits."""
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    for attempt in range(retries + 1):
        response = requests.request(
            method,
            f"{NETLIFY_API}{path}",
            headers=headers,
            timeout=timeout,
            allow_redirects=False,
            **kwargs,
        )
        if response.status_code not in RETRYABLE_STATUS_CODES or attempt == retries:
            return response
        try:
            wait = int(response.headers.get("X-RateLimit-Reset", "")) - int(time.time())
        except ValueError:
            wait = 2**attempt
        time.sleep(min(max(wait, 1), MAX_RATE_LIMIT_WAIT_SECONDS))


def netlify_error_message(response, listing=False):
    """Netlify's own message for a failed call, without the raw body."""
    if response.status_code == 401:
        return "Netlify rejected the access token. Check that it's valid and hasn't expired."
    if response.status_code == 429:
        if listing:
            return "Netlify's rate limit was reached. Try again in a minute."
        return "Netlify's rate limit was reached. The sync will run again on the next change."
    message = None
    try:
        body = response.json()
        if isinstance(body, dict):
            message = body.get("message") or body.get("msg")
    except ValueError:
        pass
    if response.status_code == 403:
        if message:
            return f"Netlify refused: {message}"
        target = "its teams and sites" if listing else "this site"
        return f"Netlify denied access. Check that the token's user can manage {target}."
    if response.status_code == 404:
        return "Netlify couldn't find the site. It may have been deleted, or the token's user can't see it."
    return f"{message or 'Unexpected response'} (HTTP {response.status_code})"


def _check(response, *expected, listing=False):
    if response.status_code not in expected:
        raise NetlifyError(netlify_error_message(response, listing))
    return response


def list_netlify_sites(credential_id):
    """Teams the token's user belongs to, with each team's sites."""
    token = get_netlify_token(credential_id)
    teams = _check(
        netlify_request(
            "GET", "/accounts", token, timeout=INTERACTIVE_REQUEST_TIMEOUT, retries=0
        ),
        200,
        listing=True,
    ).json()
    result = []
    refused = None
    for team in teams:
        sites = []
        page = 1
        while True:
            response = netlify_request(
                "GET",
                f"/{quote(team['slug'], safe='')}/sites",
                token,
                timeout=INTERACTIVE_REQUEST_TIMEOUT,
                retries=0,
                params={"page": page, "per_page": SITES_PAGE_SIZE},
            )
            if response.status_code in (401, 403):
                # A team the token can't read, such as one that enforces SAML.
                refused = response
                sites = None
                break
            batch = _check(response, 200, listing=True).json()
            sites += [
                {"id": site["id"], "name": site["name"], "url": site.get("ssl_url") or site.get("url")}
                for site in batch
            ]
            if len(batch) < SITES_PAGE_SIZE:
                break
            page += 1
        if sites is None:
            continue
        result.append(
            {
                "id": team["id"],
                "name": team.get("name") or team["slug"],
                "slug": team["slug"],
                "sites": sorted(sites, key=lambda site: site["name"]),
            }
        )
    if refused is not None and not result:
        raise NetlifyError(netlify_error_message(refused, listing=True))
    return result


def get_netlify_site(credential_id, site_id):
    """A site as Netlify describes it, checked with the credential."""
    site_id = validate_netlify_id(site_id)
    token = get_netlify_token(credential_id)
    site = _check(
        netlify_request(
            "GET",
            f"/sites/{quote(site_id, safe='')}",
            token,
            timeout=INTERACTIVE_REQUEST_TIMEOUT,
            retries=0,
        ),
        200,
    ).json()
    return {
        "id": validate_netlify_id(site["id"]),
        "name": str(site.get("name") or site["id"])[:255],
        "account_id": validate_netlify_id(site["account_id"]),
        "account_name": str(site.get("account_name") or site.get("account_slug") or "")[:255],
    }


def _format_names(names):
    names = sorted(names)
    shown = ", ".join(names[:MAX_REPORTED_ITEMS])
    if len(names) > MAX_REPORTED_ITEMS:
        shown += f" and {len(names) - MAX_REPORTED_ITEMS} more"
    return shown


def _value_entry(context, branch, value):
    entry = {"context": context, "value": value}
    if context == "branch":
        entry["context_parameter"] = branch
    return entry


def _find_value(var, context, branch):
    for value in var.get("values") or []:
        if value.get("context") == context and (
            context != "branch" or value.get("context_parameter") == branch
        ):
            return value
    return None


def _plan(secrets, secret):
    """Phase keys to (value, whether it's a Netlify secret), and the keys
    Netlify would refuse."""
    desired, invalid, too_long, reserved = {}, [], [], []
    for key, value, _comment, secret_type in secrets:
        if key in RESERVED_KEYS:
            reserved.append(key)
        elif not KEY_PATTERN.fullmatch(key):
            invalid.append(key)
        elif len(value) > MAX_VALUE_LENGTH:
            too_long.append(key)
        else:
            desired[key] = (
                value,
                secret
                and secret_type in ("secret", "sealed")
                and not key.startswith(PUBLIC_KEY_PREFIXES),
            )
    return desired, invalid, too_long, reserved


class _KeyFailed(Exception):
    pass


class _SyncRun:
    def __init__(self, token, account_id, site_id, context, branch):
        self.token = token
        self.base = f"/accounts/{quote(account_id, safe='')}/env"
        self.params = {"site_id": site_id}
        self.context = context
        self.branch = branch
        self.created = 0
        self.updated = 0
        self.unchanged = 0
        self.deleted = 0
        self.errors = []

    def call(self, method, path="", expected=(200,), **kwargs):
        response = netlify_request(
            method, f"{self.base}{path}", self.token, params=self.params, **kwargs
        )
        if response.status_code in expected:
            return response
        status = response.status_code
        if (
            method == "GET"
            or status in (401, 429)
            or status >= 500
            or (status == 404 and not path)
        ):
            raise NetlifyError(netlify_error_message(response))
        raise _KeyFailed(netlify_error_message(response))

    def variables(self):
        return {var["key"]: var for var in self.call("GET").json()}

    def _path(self, key):
        return f"/{quote(key, safe='')}"

    def create(self, key, value, secret):
        variable = {"key": key, "values": [_value_entry(self.context, self.branch, value)]}
        if secret:
            variable.update(is_secret=True, scopes=SECRET_SCOPES)
        self.call("POST", expected=(200, 201), json=[variable])
        self.created += 1

    def set_value(self, key, value):
        self.call(
            "PATCH",
            self._path(key),
            expected=(200, 201),
            json=_value_entry(self.context, self.branch, value),
        )

    def replace(self, var, values, **changes):
        body = {"key": var["key"], "values": values, "is_secret": bool(var.get("is_secret"))}
        if var.get("scopes"):
            body["scopes"] = var["scopes"]
        body.update(changes)
        self.call("PUT", self._path(var["key"]), json=body)

    def push(self, key, value, secret, var):
        if var is None:
            self.create(key, value, secret)
            return

        values = var.get("values") or []
        all_value = _find_value(var, "all", None)

        if self.context == "all":
            if any(v.get("context") != "all" for v in values):
                self.errors.append(
                    f"{key}: has its own value for some deploy contexts in Netlify, left unchanged"
                )
                return
            if all_value and not var.get("is_secret") and all_value.get("value") == value:
                self.unchanged += 1
                return
            self.replace(var, [_value_entry("all", None, value)])
            self.updated += 1
            return

        if secret and not var.get("is_secret"):
            own = _find_value(var, self.context, self.branch)
            dev = [v for v in values if v.get("context") == "dev"]
            others = [v for v in values if v is not own and v.get("context") != "dev"]
            if others:
                self.errors.append(
                    f"{key}: exists in Netlify without the secret flag and has values for "
                    "other deploy contexts, left unchanged. Mark it secret in Netlify, or "
                    "delete it there."
                )
                return
            scopes = [s for s in (var.get("scopes") or SECRET_SCOPES) if s in SECRET_SCOPES]
            if not scopes:
                self.errors.append(
                    f"{key}: is only used in post processing, which Netlify doesn't allow "
                    "for secret values, left unchanged"
                )
                return
            self.replace(
                var,
                [*(_value_entry("dev", None, v.get("value", "")) for v in dev)]
                + [_value_entry(self.context, self.branch, value)],
                is_secret=True,
                scopes=scopes,
            )
            self.updated += 1
            return

        if all_value:
            expanded = {
                (context, None): all_value.get("value", "") for context in EXPLICIT_CONTEXTS
            }
            for v in values:
                if v.get("context") != "all":
                    expanded[(v.get("context"), v.get("context_parameter"))] = v.get("value", "")
            expanded[(self.context, self.branch)] = value
            self.replace(
                var,
                [
                    _value_entry(context, parameter, entry_value)
                    for (context, parameter), entry_value in expanded.items()
                ],
            )
            self.updated += 1
            return

        current = _find_value(var, self.context, self.branch)
        readable = not var.get("is_secret") or self.context == "dev"
        if current and readable and current.get("value") == value:
            self.unchanged += 1
            return
        self.set_value(key, value)
        if current:
            self.updated += 1
        else:
            self.created += 1

    def deletable(self, var):
        """This sync's value of a variable, which goes when its key leaves Phase."""
        if self.context == "all":
            values = var.get("values") or []
            return values[0] if len(values) == 1 and values[0].get("context") == "all" else None
        return _find_value(var, self.context, self.branch)

    def delete(self, var, value):
        if len(var.get("values") or []) == 1:
            self.call("DELETE", self._path(var["key"]), expected=(200, 204, 404))
        else:
            self.call(
                "DELETE",
                f"{self._path(var['key'])}/value/{quote(str(value['id']), safe='')}",
                expected=(200, 204, 404),
            )
        self.deleted += 1

    def summary(self, destination):
        return (
            f"{destination}: {self.created} created, {self.updated} updated, "
            f"{self.unchanged} unchanged, {self.deleted} deleted."
        )


def sync_netlify_secrets(
    secrets,
    credential_id,
    account_id,
    site_id,
    context,
    branch=None,
    secret=False,
    site_name=None,
):
    """Make one deploy context of a Netlify site match Phase.

    Values this context has for keys that aren't in Phase are deleted. Other
    contexts' values and team-level shared variables are left alone. Netlify
    applies the changes on the site's next deploy.
    """
    try:
        account_id = validate_netlify_id(account_id)
        site_id = validate_netlify_id(site_id)
        context, branch = validate_netlify_context(context, branch, secret)
    except ValueError as e:
        return False, {"message": str(e)}

    destination = f"Netlify {site_name or site_id} ({describe_context(context, branch)})"
    desired, invalid, too_long, reserved = _plan(secrets, secret)
    if invalid or too_long:
        lines = ["Nothing was synced."]
        if invalid:
            lines.append(
                "Netlify variable names must start with a letter and contain only "
                f"letters, numbers and underscores. Rename: {_format_names(invalid)}"
            )
        if too_long:
            lines.append(
                f"Netlify caps a value at {MAX_VALUE_LENGTH} characters. Too long: "
                f"{_format_names(too_long)}"
            )
        return False, {"message": "\n".join(lines)}

    run = None
    try:
        run = _SyncRun(get_netlify_token(credential_id), account_id, site_id, context, branch)
        existing = run.variables()
        gone = {
            key: value
            for key, var in existing.items()
            if key not in desired
            and key not in reserved
            and KEY_PATTERN.fullmatch(key)
            and (value := run.deletable(var)) is not None
        }
        if not desired and gone:
            return False, {
                "message": (
                    f"{destination}: nothing was synced. There are no secrets in this "
                    f"environment and path, and syncing would delete {len(gone)} Netlify "
                    "value(s). Check the path, or remove the variables in Netlify first."
                )
            }

        for key, (value, is_secret) in desired.items():
            try:
                run.push(key, value, is_secret, existing.get(key))
            except _KeyFailed as e:
                run.errors.append(f"{key}: {e}")

        for key, value in gone.items():
            try:
                run.delete(existing[key], value)
            except _KeyFailed as e:
                run.errors.append(f"{key}: {e}")
    except NetlifyError as e:
        message = f"{destination}: {e}"
        if run and (run.created or run.updated or run.deleted):
            message += f"\nStopped part-way. Before that, {run.summary('this sync')}"
        return False, {"message": message}
    except requests.RequestException as e:
        return False, {"message": f"{destination}: couldn't reach Netlify ({describe_error(e)})."}

    lines = [run.summary(destination)]
    if reserved:
        lines.append(
            "Netlify sets these itself and doesn't let a site override them, so they "
            f"were skipped: {_format_names(reserved)}"
        )
    if run.errors:
        lines.append(f"{len(run.errors)} variable(s) failed:")
        lines.extend(f"- {error}" for error in run.errors[:MAX_REPORTED_ITEMS])
        if len(run.errors) > MAX_REPORTED_ITEMS:
            lines.append(f"- and {len(run.errors) - MAX_REPORTED_ITEMS} more")
    return not run.errors, {"message": "\n".join(lines)}
