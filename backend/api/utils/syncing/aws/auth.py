import base64
import json
import re
import secrets

from api.utils.crypto import (
    decrypt_asymmetric,
    decrypt_raw,
    encrypt_raw,
    get_server_keypair,
)
import boto3
from botocore.exceptions import BotoCoreError, ClientError
from api.services import Providers
from nacl.encoding import RawEncoder
from nacl.hash import blake2b
from backend.utils.secrets import get_secret


def get_client(AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, region):
    session = boto3.Session(
        aws_access_key_id=AWS_ACCESS_KEY_ID,
        aws_secret_access_key=AWS_SECRET_ACCESS_KEY,
        region_name=region,
    )
    return session.client("secretsmanager")


def assume_aws_role(
    role_arn,
    region=None,
    external_id=None,
    *,
    role_session_name="phase-sync-session",
    client_config=None,
    duration_seconds=None,
):
    """
    Assume an IAM role and return the temporary credentials STS issued.

    Args:
        role_arn (str): The ARN of the role to assume
        region (str, optional): AWS region
        external_id (str, optional): External ID for cross-account access
        role_session_name (str, optional): Name CloudTrail records for the session
        client_config (botocore.config.Config, optional): STS client settings
        duration_seconds (int, optional): How long the session lasts; AWS's own
            default, an hour, when left out

    Returns:
        dict: The STS ``Credentials`` block (AccessKeyId, SecretAccessKey,
        SessionToken and the Expiration datetime)
    """
    # Check for supplied AWS integration credentials for non-AWS environments.
    aws_access_key_id = get_secret('AWS_INTEGRATION_ACCESS_KEY_ID')
    aws_secret_access_key = get_secret('AWS_INTEGRATION_SECRET_ACCESS_KEY')

    client_options = {"config": client_config} if client_config is not None else {}
    if aws_access_key_id and aws_secret_access_key:
        # Use provided integration credentials
        sts_client = boto3.client(
            'sts',
            aws_access_key_id=aws_access_key_id,
            aws_secret_access_key=aws_secret_access_key,
            region_name=region,
            **client_options,
        )
    else:
        # Use instance/machine roles for when running in AWS environments.
        sts_client = boto3.client('sts', region_name=region, **client_options)

    # Build assume role parameters
    assume_role_params = {
        'RoleArn': role_arn,
        'RoleSessionName': role_session_name,
    }
    
    if external_id:
        assume_role_params['ExternalId'] = external_id
    if duration_seconds is not None:
        assume_role_params['DurationSeconds'] = duration_seconds

    # Assume the role
    response = sts_client.assume_role(**assume_role_params)

    return response['Credentials']


def get_aws_sts_session(role_arn, region=None, external_id=None):
    """Create a boto3 session that assumes a role through STS.

    Returns a session holding temporary credentials.
    """
    credentials = assume_aws_role(role_arn, region, external_id)

    # Create session with temporary credentials
    session = boto3.Session(
        aws_access_key_id=credentials['AccessKeyId'],
        aws_secret_access_key=credentials['SecretAccessKey'],
        aws_session_token=credentials['SessionToken'],
        region_name=region
    )
    
    return session


def get_aws_secrets_manager_credentials(environment_sync):
    pk, sk = get_server_keypair()

    access_key_id = decrypt_asymmetric(
        environment_sync.authentication.credentials["access_key_id"], sk.hex(), pk.hex()
    )
    secret_access_key = decrypt_asymmetric(
        environment_sync.authentication.credentials["secret_access_key"],
        sk.hex(),
        pk.hex(),
    )
    region = decrypt_asymmetric(
        environment_sync.authentication.credentials["region"], sk.hex(), pk.hex()
    )

    return {
        "access_key_id": access_key_id,
        "secret_access_key": secret_access_key,
        "region": region,
    }


def get_aws_assume_role_credentials(environment_sync):
    """
    Get AWS integration configuration from environment sync.
    
    Args:
        environment_sync: EnvironmentSync object with assume role credentials
        
    Returns:
        dict: Decrypted credentials containing role_arn, region, and external_id
    """
    pk, sk = get_server_keypair()
    
    role_arn = decrypt_asymmetric(
        environment_sync.authentication.credentials["role_arn"], sk.hex(), pk.hex()
    )
    
    region = None
    if "region" in environment_sync.authentication.credentials:
        region = decrypt_asymmetric(
            environment_sync.authentication.credentials["region"], sk.hex(), pk.hex()
        )
    
    external_id = None
    if "external_id" in environment_sync.authentication.credentials:
        external_id = decrypt_asymmetric(
            environment_sync.authentication.credentials["external_id"], sk.hex(), pk.hex()
        )
    
    return {
        "role_arn": role_arn,
        "region": region,
        "external_id": external_id,
    }


def validate_aws_assume_role_auth(region=None):
    """
    Check if AWS integration credentials are available for assume role functionality.
    This validates that the Phase instance can perform STS assume role operations.
    
    Returns:
        dict: Validation result with status and message
    """
    try:
        # Check for supplied AWS integration credentials for non-AWS environments.
        aws_access_key_id = get_secret('AWS_INTEGRATION_ACCESS_KEY_ID')
        aws_secret_access_key = get_secret('AWS_INTEGRATION_SECRET_ACCESS_KEY')
        
        if aws_access_key_id and aws_secret_access_key:
            # Validate the integration credentials by making a simple STS call
            sts_client = boto3.client(
                'sts',
                aws_access_key_id=aws_access_key_id,
                aws_secret_access_key=aws_secret_access_key,
                region_name=region or 'us-east-1'  # STS is available in all regions
            )
            
            # Make a simple call to validate credentials
            response = sts_client.get_caller_identity()
            
            return {
                'valid': True,
                'message': 'AWS integration credentials are available and valid',
                'method': 'integration_credentials'
            }
        else:
            # Try using instance/machine roles
            try:
                sts_client = boto3.client('sts', region_name=region or 'us-east-1')
                response = sts_client.get_caller_identity()
                
                return {
                    'valid': True,
                    'message': 'AWS machine/instance roles are available',
                    'method': 'machine_roles'
                }
            except Exception as machine_role_error:
                return {
                    'valid': False,
                    'message': 'AWS credentials or machine/instance roles required to assume a role have not been configured.',
                    'method': 'none',
                    'error': str(machine_role_error)
                }
    
    except Exception as e:
        return {
            'valid': False,
            'message': f'AWS credential validation failed: {str(e)}',
            'method': 'error',
            'error': str(e)
        }


def validate_aws_assume_role_credentials(role_arn, region=None, external_id=None):
    """
    Validate that we can successfully assume the specified role.
    
    Args:
        role_arn (str): The ARN of the role to assume
        region (str, optional): AWS region
        external_id (str, optional): External ID for cross-account access
    
    Returns:
        dict: Validation result with status and message
    """
    try:
        # First check if we have the base credentials to perform assume role
        auth_validation = validate_aws_assume_role_auth(region)
        if not auth_validation['valid']:
            return auth_validation
        
        # Check for supplied AWS integration credentials for non-AWS environments.
        aws_access_key_id = get_secret('AWS_INTEGRATION_ACCESS_KEY_ID')
        aws_secret_access_key = get_secret('AWS_INTEGRATION_SECRET_ACCESS_KEY')
        
        if aws_access_key_id and aws_secret_access_key:
            # Use provided integration credentials
            sts_client = boto3.client(
                'sts',
                aws_access_key_id=aws_access_key_id,
                aws_secret_access_key=aws_secret_access_key,
                region_name=region or 'us-east-1'
            )
        else:
            # Use instance/machine roles
            sts_client = boto3.client('sts', region_name=region or 'us-east-1')
        
        # Build assume role parameters
        assume_role_params = {
            'RoleArn': role_arn,
            'RoleSessionName': 'phase-validation-session'
        }
        
        if external_id:
            assume_role_params['ExternalId'] = external_id
        
        # Try to assume the role
        response = sts_client.assume_role(**assume_role_params)
        
        return {
            'valid': True,
            'message': 'Successfully validated AssumeRole credentials',
            'assumed_role_arn': response['AssumedRoleUser']['Arn']
        }
        
    except Exception as e:
        error_message = str(e)
        
        # Provide more specific error messages based on common failure scenarios
        if 'AccessDenied' in error_message:
            return {
                'valid': False,
                'message': 'Access denied when assuming the role. Check that the role trust policy allows the Phase integration credentials to assume this role.',
                'error': error_message
            }
        elif 'InvalidUserID.NotFound' in error_message:
            return {
                'valid': False,
                'message': 'The specified role ARN was not found. Check that the role ARN is correct.',
                'error': error_message
            }
        elif 'external id' in error_message.lower():
            return {
                'valid': False,
                'message': 'External ID validation failed. Check that the external ID matches the role trust policy.',
                'error': error_message
            }
        else:
            return {
                'valid': False,
                'message': f'Role assumption failed: {error_message}',
                'error': error_message
            }


EXTERNAL_ID_PATTERN = re.compile(r"^[0-9a-f]{64}$")
EXTERNAL_ID_PACKAGE_CONTEXT = b"phase:aws:external-id-package:v1"
ROLE_ARN_PATTERN = re.compile(r"^arn:aws[a-z-]*:iam::\d{12}:role/[\w+=,.@/-]{1,512}$")

EXTERNAL_ID_NOT_CHECKED_MESSAGE = (
    "Phase can assume this role without its External ID, so other Phase "
    "organisations could use it too. Make the role's trust policy require "
    "this credential's External ID (sts:ExternalId with StringEquals) and try "
    "again. A trust policy change can take a few seconds to apply."
)

ROLE_ARN_OUTSIDE_ASSUME_ROLE_MESSAGE = (
    "This credential names a role but isn't an AWS Assume Role credential, so "
    "Phase won't assume the role. Set it up again as AWS Assume Role."
)


def role_arn_outside_assume_role(credential):
    return (
        credential is not None
        and "role_arn" in (credential.credentials or {})
        and credential.provider != Providers.AWS_ASSUME_ROLE["id"]
    )


class AWSExternalIdError(Exception):
    pass


def generate_external_id():
    return secrets.token_hex(32)


def _external_id_package_key():
    _, server_secret_key = get_server_keypair()
    return blake2b(
        EXTERNAL_ID_PACKAGE_CONTEXT,
        key=server_secret_key,
        digest_size=32,
        encoder=RawEncoder,
    )


def seal_external_id(organisation_id, external_id):
    payload = {"external_id": external_id, "organisation_id": str(organisation_id)}
    sealed = encrypt_raw(json.dumps(payload), _external_id_package_key())
    return base64.urlsafe_b64encode(bytes(sealed)).decode()


def open_external_id(package, organisation_id):
    try:
        payload = json.loads(
            decrypt_raw(base64.urlsafe_b64decode(package), _external_id_package_key())
        )
        external_id = payload["external_id"]
        package_organisation = payload["organisation_id"]
    except (TypeError, ValueError, KeyError):
        raise AWSExternalIdError(
            "This External ID wasn't made by this Phase instance. Start the setup again."
        )
    if package_organisation != str(organisation_id):
        raise AWSExternalIdError(
            "This External ID belongs to a different organisation. Start the setup again."
        )
    if not EXTERNAL_ID_PATTERN.match(str(external_id)):
        raise AWSExternalIdError(
            "This External ID wasn't made by this Phase instance. Start the setup again."
        )
    return external_id


def _phase_sts_client(region=None):
    region = region or boto3.session.Session().region_name or "us-east-1"
    aws_access_key_id = get_secret("AWS_INTEGRATION_ACCESS_KEY_ID")
    aws_secret_access_key = get_secret("AWS_INTEGRATION_SECRET_ACCESS_KEY")
    if aws_access_key_id and aws_secret_access_key:
        return boto3.client(
            "sts",
            aws_access_key_id=aws_access_key_id,
            aws_secret_access_key=aws_secret_access_key,
            region_name=region,
        )
    return boto3.client("sts", region_name=region)


_ASSUMED_ROLE_ARN = re.compile(
    r"^arn:(aws[a-z-]*):sts::(\d{12}):assumed-role/([\w+=,.@-]{1,64})/[^/]+$"
)
_IAM_USER_ARN = re.compile(r"^arn:aws[a-z-]*:iam::\d{12}:user/[\w+=,.@/-]{1,512}$")


def trusted_principal_arn(caller_arn):
    """A role session's role, or an IAM user; None for anything else."""
    match = _ASSUMED_ROLE_ARN.match(caller_arn or "")
    if match:
        partition, account, role = match.groups()
        return f"arn:{partition}:iam::{account}:role/{role}"
    if _IAM_USER_ARN.match(caller_arn or ""):
        return caller_arn
    return None


_principal_arn = {}


def phase_principal_arn():
    if "arn" not in _principal_arn:
        try:
            caller = _phase_sts_client().get_caller_identity()
        except (BotoCoreError, ClientError):
            return None
        arn = trusted_principal_arn(caller.get("Arn"))
        if not arn:
            return None
        _principal_arn["arn"] = arn
    return _principal_arn["arn"]


def role_ignores_external_id(role_arn, region=None):
    client = _phase_sts_client(region)
    for external_id in (None, generate_external_id()):
        params = {"RoleArn": role_arn, "RoleSessionName": "phase-external-id-check"}
        if external_id:
            params["ExternalId"] = external_id
        try:
            client.assume_role(**params)
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") == "AccessDenied":
                continue
            raise AWSExternalIdError(
                f"Phase couldn't check this role's trust policy: {error}"
            )
        except BotoCoreError as error:
            raise AWSExternalIdError(
                f"Phase couldn't reach AWS to check this role's trust policy: {error}"
            )
        return True
    return False


def verify_aws_role(role_arn, region, external_id):
    if not ROLE_ARN_PATTERN.match(role_arn or ""):
        return {
            "valid": False,
            "message": "Enter a role ARN such as arn:aws:iam::123456789012:role/phase-integration.",
        }
    result = validate_aws_assume_role_credentials(role_arn, region, external_id)
    if not result.get("valid"):
        return result
    try:
        if role_ignores_external_id(role_arn, region):
            return {
                "valid": False,
                "message": EXTERNAL_ID_NOT_CHECKED_MESSAGE,
                "role_ignores_external_id": True,
            }
    except AWSExternalIdError as error:
        return {"valid": False, "message": str(error)}
    return result
