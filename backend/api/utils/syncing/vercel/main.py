import requests
import logging
import time
from graphene import ObjectType, List, ID, String
from api.utils.syncing.auth import get_credentials

logger = logging.getLogger(__name__)

VERCEL_API_BASE_URL = "https://api.vercel.com"
# Vercel lists teams and projects a page at a time
LIST_PAGE_SIZE = 100
LIST_MAX_PAGES = 50

VERCEL_RESERVED_KEYS = {
    "AWS_SECRET_KEY",
    "AWS_EXECUTION_ENV",
    "AWS_LAMBDA_LOG_GROUP_NAME",
    "AWS_LAMBDA_LOG_STREAM_NAME",
    "AWS_LAMBDA_FUNCTION_NAME",
    "AWS_LAMBDA_FUNCTION_MEMORY_SIZE",
    "AWS_LAMBDA_FUNCTION_VERSION",
    "NOW_REGION",
    "TZ",
    "LAMBDA_TASK_ROOT",
    "LAMBDA_RUNTIME_DIR",
    "PATH",
    "HOME",
}
VERCEL_COMMENT_MAX_LENGTH = 500
MAX_REPORTED_ITEMS = 10


class VercelEnvironmentType(ObjectType):
    id = ID(required=True)
    name = String(required=True)
    description = String()
    slug = String(required=True)
    type = String()  # "standard" or "custom"


class VercelProjectType(ObjectType):
    id = ID(required=True)
    name = String(required=True)
    environments = List(VercelEnvironmentType)


class VercelTeamProjectsType(ObjectType):
    id = String(required=True)
    team_name = String(required=True)
    projects = List(VercelProjectType)


def get_vercel_credentials(credential_id):
    """Get Vercel credentials from the encrypted storage."""
    credentials = get_credentials(credential_id)
    token = credentials.get("api_token")
    return token


def get_vercel_headers(token):
    """Prepare headers for Vercel API requests."""
    return {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}


def vercel_request(method, url, headers, json=None, max_retries=5):
    """Make requests to the Vercel API and handle rate limits."""
    last_response = None
    max_retries = max(1, max_retries)
    for attempt in range(max_retries):
        try:
            response = requests.request(method, url, headers=headers, json=json)
            last_response = response

            is_rate_limited = response.status_code == 429
            if not is_rate_limited:
                return response

            reset_header = response.headers.get("X-RateLimit-Reset")
            wait_seconds = 5
            if reset_header and reset_header.isdigit():
                reset_ts = int(reset_header)
                wait_seconds = reset_ts - int(time.time())
                wait_seconds = max(min(wait_seconds, 300), 1)

            logger.warning(
                f"Vercel {method} {url} rate limited (attempt {attempt + 1}/{max_retries}); "
                f"waiting {wait_seconds}s before retrying."
            )
            time.sleep(wait_seconds)
        except requests.exceptions.RequestException as e:
            logger.warning(
                f"Vercel {method} {url} request failed (attempt {attempt + 1}/{max_retries}): {e}; "
                f"retrying in 5s."
            )
            time.sleep(5)

    if last_response is None:
        raise Exception(
            f"Failed to connect to Vercel API after {max_retries} attempts: {method} {url}"
        )

    return last_response


def test_vercel_creds(credential_id):
    """Test if the Vercel credentials are valid."""
    try:
        token = get_vercel_credentials(credential_id)
        url = f"{VERCEL_API_BASE_URL}/v2/user"
        response = requests.get(url, headers=get_vercel_headers(token))
        return response.status_code == 200
    except Exception:
        return False


def delete_env_vars(token, project_id, team_id, env_var_ids):
    """Delete environment variables by ID. Returns an error message if it fails."""
    if not env_var_ids:
        return None

    url = f"{VERCEL_API_BASE_URL}/v1/projects/{project_id}/env"
    if team_id is not None:
        url += f"?teamId={team_id}"

    try:
        response = vercel_request(
            "DELETE", url, headers=get_vercel_headers(token), json={"ids": env_var_ids}
        )
    except Exception as e:
        return str(e)

    if response.status_code not in [200, 404]:
        return get_error_message(response)
    return None


def upsert_env_vars(token, project_id, team_id, payload):
    """Bulk upsert. Returns the response and the variables it reports as not saved."""
    url = f"{VERCEL_API_BASE_URL}/v10/projects/{project_id}/env?upsert=true"
    if team_id is not None:
        url += f"&teamId={team_id}"

    response = vercel_request(
        "POST", url, headers=get_vercel_headers(token), json=payload
    )
    return response, get_refused_env_vars(response)


def format_names(names):
    shown = ", ".join(names[:MAX_REPORTED_ITEMS])
    if len(names) > MAX_REPORTED_ITEMS:
        shown += f" and {len(names) - MAX_REPORTED_ITEMS} more"
    return shown


def get_refused_env_vars(response):
    """Variables a bulk upsert reports as not saved, mapped to Vercel's error code."""
    try:
        body = response.json()
        created = body.get("created") or []
        if isinstance(created, dict):
            created = [created]
        saved = {env.get("key") for env in created}

        refused = {}
        for failure in body.get("failed") or []:
            error = failure.get("error") or {}
            key = error.get("envVarKey") or "unknown"
            if key not in saved:
                refused[key] = str(error.get("code") or "unknown")
    except (ValueError, AttributeError, TypeError):
        return {}

    return refused


def format_refused(refused):
    return format_names([f"{key} ({code})" for key, code in refused.items()])


def get_error_message(response):
    """Vercel's own message for a failed call, without the raw body."""
    try:
        message = response.json()["error"]["message"]
    except (ValueError, KeyError, TypeError):
        message = "Unexpected response"
    return f"{message} (HTTP {response.status_code})"


def get_project_custom_environments(token, project_id, team_id=None):
    """
    Retrieve custom environments for a specific Vercel project.

    Args:
        token (str): Vercel API token
        project_id (str): Project ID
        team_id (str, optional): Team ID

    Returns:
        list: List of custom environment dictionaries
    """
    url = f"{VERCEL_API_BASE_URL}/v1/projects/{project_id}/custom-environments"
    if team_id:
        url += f"?teamId={team_id}"

    try:
        response = requests.get(url, headers=get_vercel_headers(token))

        if response.status_code != 200:
            logger.warning(
                f"Failed to fetch custom environments for project '{project_id}'"
                f"{' (team: ' + team_id + ')' if team_id else ''}: "
                f"Status code: {response.status_code}"
            )
            return []

        custom_envs = response.json().get("environments", [])
        logger.info(
            f"Found {len(custom_envs)} custom environments for project {project_id}"
        )

        return [
            {
                "id": env["id"],
                "name": env["slug"].capitalize(),
                "description": env.get("description", ""),
                "slug": env["slug"],
            }
            for env in custom_envs
        ]
    except Exception as e:
        logger.error(f"Exception fetching custom environments: {str(e)}")
        return []


def _list_pages(url, token, key):
    """
    Every item of a Vercel list, which comes a page at a time. Returns the items and
    the response that stopped the listing short, if one did.
    """
    items, seen, until = [], set(), None
    for _ in range(LIST_MAX_PAGES):
        params = {"limit": LIST_PAGE_SIZE}
        if until is not None:
            params["until"] = until
        response = requests.get(url, headers=get_vercel_headers(token), params=params)
        if response.status_code != 200:
            return items, response

        body = response.json()
        page = [item for item in body.get(key, []) if item["id"] not in seen]
        items.extend(page)
        seen.update(item["id"] for item in page)
        until = (body.get("pagination") or {}).get("next")
        # Nothing new means the same page came back
        if until is None or not page:
            break
    return items, None


def list_vercel_projects(credential_id):
    """
    List all Vercel projects accessible with the provided credentials.
    Includes personal projects as part of the "personal team" when teams are listed.
    Returns a list of dictionaries with team names and their projects.
    """
    try:
        token = get_vercel_credentials(credential_id)

        # Fetch teams
        teams, failed = _list_pages(f"{VERCEL_API_BASE_URL}/v2/teams", token, "teams")
        if failed is not None and not teams:
            raise Exception(f"Failed to list Vercel teams: {failed.text}")

        result = []

        # Fetch projects for each team
        for team in teams:
            team_id = team["id"]
            team_name = team["name"]

            # Construct the URL based on whether it's a personal team
            team_projects_url = (
                f"{VERCEL_API_BASE_URL}/v9/projects"
                if team_id is None
                else f"{VERCEL_API_BASE_URL}/v9/projects?teamId={team_id}"
            )
            team_projects, failed = _list_pages(team_projects_url, token, "projects")
            if failed is not None:
                logger.error(
                    f"Failed to list projects for team {team_name}: {failed.text}"
                )
                if not team_projects:
                    continue

            # Get available environments for each project (including custom environments)
            projects_with_envs = []
            for project in team_projects:
                project_id = project["id"]
                custom_envs = get_project_custom_environments(
                    token, project_id, team_id
                )

                # Standard environments
                environments = [
                    {
                        "id": "all",
                        "name": "All Environments",
                        "slug": "all",
                        "type": "all",
                    },
                    {
                        "id": "dev",
                        "name": "Development",
                        "slug": "development",
                        "type": "standard",
                    },
                    {
                        "id": "prev",
                        "name": "Preview",
                        "slug": "preview",
                        "type": "standard",
                    },
                    {
                        "id": "prod",
                        "name": "Production",
                        "slug": "production",
                        "type": "standard",
                    },
                ]

                # Add custom environments with full details
                for env in custom_envs:
                    environments.append(
                        {
                            "id": env["id"],
                            "name": env["name"],
                            "description": env.get("description", ""),
                            "slug": env["slug"],
                            "type": "custom",
                        }
                    )

                projects_with_envs.append(
                    {
                        "id": project["id"],
                        "name": project["name"],
                        "environments": environments,
                    }
                )

            result.append(
                {
                    "id": team_id,
                    "team_name": team_name,
                    "projects": projects_with_envs,
                }
            )

        return result

    except Exception as e:
        raise Exception(f"Error listing Vercel projects: {str(e)}")


def get_existing_env_vars(token, project_id, team_id, target_environment):
    """
    Retrieve environment variables for a specific Vercel project and environment.
    Only returns variables that EXCLUSIVELY target the specified environment.

    Args:
        token (str): Vercel API token
        project_id (str): Project ID
        team_id (str): Team ID
        target_environment (str): Specific environment to filter by (REQUIRED)

    Returns:
        dict: Dictionary mapping variable keys to their metadata (id, git_branch)
    """
    url = f"{VERCEL_API_BASE_URL}/v9/projects/{project_id}/env"
    if team_id is not None:
        url += f"?teamId={team_id}"

    response = vercel_request("GET", url, headers=get_vercel_headers(token))
    if response.status_code != 200:
        raise Exception(
            f"Error retrieving environment variables: {get_error_message(response)}"
        )

    envs = response.json().get("envs", [])
    filtered_envs = []

    # Get custom environments to map slugs to IDs for proper filtering
    custom_envs = get_project_custom_environments(token, project_id, team_id)
    custom_env_map = {env["slug"]: env["id"] for env in custom_envs}

    for env in envs:
        env_targets = set(env.get("target", []))
        custom_env_ids = set(env.get("customEnvironmentIds", []))

        if target_environment in custom_env_map:
            # For custom environments, check customEnvironmentIds field
            custom_env_id = custom_env_map[target_environment]

            # Variable should ONLY target this custom environment
            if (
                len(custom_env_ids) == 1
                and custom_env_id in custom_env_ids
                and len(env_targets) == 0
            ):
                filtered_envs.append(env)
        else:
            # For standard environments, only include if it EXCLUSIVELY targets this environment
            if (
                len(env_targets) == 1
                and target_environment in env_targets
                and len(custom_env_ids) == 0
            ):
                filtered_envs.append(env)

    logger.info(
        f"Found {len(filtered_envs)} variables exclusively targeting environment: {target_environment}"
    )

    existing_env_vars = {}
    for env in filtered_envs:
        git_branch = env.get("gitBranch")
        if git_branch and env["key"] in existing_env_vars:
            continue
        existing_env_vars[env["key"]] = {"id": env["id"], "git_branch": git_branch}

    return existing_env_vars


def sync_vercel_secrets(
    secrets,
    credential_id,
    project_id,
    team_id,
    environment="production",
    secret_type="encrypted",
):
    """
    Sync secrets to a specific Vercel project environment.
    For 'all' environments, creates separate variables for each environment to avoid cross-environment deletion issues.

    Args:
        secrets (list of tuple): List of (key, value, comment) tuples to sync
        credential_id (str): The ID of the stored credentials
        project_id (str): The Vercel project ID
        team_id (str): The Vercel project team ID
        environment (str): Target environment (development/preview/production/all/custom-env-slug)
        secret_type (str): Type of secret (plain/encrypted/sensitive)

    Returns:
        tuple: (bool, dict) indicating success/failure and a message
    """
    try:
        token = get_vercel_credentials(credential_id)

        # Get custom environments mapping for proper target identification
        custom_envs = get_project_custom_environments(token, project_id, team_id)
        custom_env_map = {env["slug"]: env["id"] for env in custom_envs}

        # Validate environment exists before proceeding
        if (
            environment not in ["all", "production", "preview", "development"]
            and environment not in custom_env_map
        ):
            available_envs = ["all", "production", "preview", "development"] + list(
                custom_env_map.keys()
            )
            raise Exception(
                f"Environment '{environment}' not found. Available environments: {available_envs}"
            )

        skipped_keys = sorted(key for key, _, _ in secrets if key in VERCEL_RESERVED_KEYS)
        secrets = [secret for secret in secrets if secret[0] not in VERCEL_RESERVED_KEYS]
        secrets_to_keep = {secret[0] for secret in secrets}

        logger.info(f"Syncing {len(secrets)} secrets to environment: {environment}")

        # Determine target environments to sync to
        if environment == "all":
            target_environments = ["production", "preview", "development"] + list(
                custom_env_map.keys()
            )
            logger.info(
                f"Syncing to all environments individually: {target_environments}"
            )
        else:
            target_environments = [environment]

        all_success = True
        messages = []

        # Process each target environment separately
        for target_env in target_environments:
            logger.info(f"Processing environment: {target_env}")

            # Get existing environment variables for this specific environment
            existing_env_vars = get_existing_env_vars(
                token, project_id, team_id, target_environment=target_env
            )

            logger.info(
                f"Found {len(existing_env_vars)} existing variables for environment: {target_env}"
            )

            # Prepare payload for this specific environment
            payload = []
            updated_count = 0

            for key, value, comment in secrets:
                if key in existing_env_vars:
                    updated_count += 1

                # Create environment variable with proper targeting for this specific environment
                env_var = {
                    "key": key,
                    "value": value,
                    "type": secret_type,
                }

                if comment:
                    env_var["comment"] = comment[:VERCEL_COMMENT_MAX_LENGTH]

                # Always create single-environment variables
                if target_env in custom_env_map:
                    # For custom environments, use customEnvironmentIds
                    env_var["customEnvironmentIds"] = [custom_env_map[target_env]]
                else:
                    # For standard environments, use target array
                    env_var["target"] = [target_env]

                payload.append(env_var)

            refused = {}

            # Bulk create environment variables for this environment
            if payload:
                logger.info(
                    f"Syncing {len(payload)} variables to environment: {target_env}"
                )

                response, refused = upsert_env_vars(
                    token, project_id, team_id, payload
                )

                # Vercel won't write over some variables, such as an integration's
                blocked = [
                    existing_env_vars[key]["id"]
                    for key, code in refused.items()
                    if code.upper() == "ENV_CONFLICT"
                    and key in existing_env_vars
                    and not existing_env_vars[key]["git_branch"]
                ]
                if blocked:
                    error = delete_env_vars(token, project_id, team_id, blocked)
                    if not error:
                        response, refused = upsert_env_vars(
                            token, project_id, team_id, payload
                        )

                if response.status_code not in [200, 201]:
                    all_success = False
                    reason = (
                        f"Vercel refused {format_refused(refused)}"
                        if refused
                        else get_error_message(response)
                    )
                    logger.error(
                        f"Failed to sync secrets to {target_env}: HTTP {response.status_code}"
                    )
                    messages.append(f"Failed to sync secrets to {target_env}: {reason}")
                    continue

            # Handle deletion of variables not in the source for this specific environment
            unused = [
                env_var["id"]
                for key, env_var in existing_env_vars.items()
                if key not in secrets_to_keep
            ]
            if unused:
                logger.info(
                    f"Deleting {len(unused)} unused variables from environment: {target_env}"
                )
            removal_error = delete_env_vars(token, project_id, team_id, unused)

            if refused:
                all_success = False
                logger.error(
                    f"Failed to sync {len(refused)} of {len(payload)} secrets to {target_env}"
                )
                messages.append(
                    f"Failed to sync {len(refused)} of {len(payload)} secrets to {target_env}: Vercel refused {format_refused(refused)}"
                )
            elif payload:
                success_msg = f"Successfully synced to {target_env}: {len(payload)} total, {updated_count} updated, {0 if removal_error else len(unused)} deleted"
                logger.info(success_msg)
                messages.append(success_msg)
            else:
                messages.append(f"No secrets to sync for environment: {target_env}")

            if removal_error:
                all_success = False
                logger.error(
                    f"Failed to remove unused variables from {target_env}: {removal_error}"
                )
                messages.append(
                    f"Failed to remove unused variables from {target_env}: {removal_error}"
                )

        message = "\n".join(messages)
        if skipped_keys:
            message += f"\nSkipped keys reserved by Vercel: {format_names(skipped_keys)}"

        return all_success, {"message": message}

    except Exception as e:
        error_msg = f"Failed to sync secrets: {str(e)}"
        logger.error(error_msg)
        return False, {"message": error_msg}
