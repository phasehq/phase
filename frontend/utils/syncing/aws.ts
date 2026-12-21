export type AwsRegion = {
  region: string
  regionName: string
}

export const awsRegions: AwsRegion[] = [
  { region: 'us-east-1', regionName: 'US East (N. Virginia)' },
  { region: 'us-east-2', regionName: 'US East (Ohio)' },
  { region: 'us-west-1', regionName: 'US West (N. California)' },
  { region: 'us-west-2', regionName: 'US West (Oregon)' },
  { region: 'af-south-1', regionName: 'Africa (Cape Town)' },
  { region: 'ap-east-1', regionName: 'Asia Pacific (Hong Kong)' },
  { region: 'ap-south-1', regionName: 'Asia Pacific (Mumbai)' },
  { region: 'ap-northeast-3', regionName: 'Asia Pacific (Osaka)' },
  { region: 'ap-northeast-2', regionName: 'Asia Pacific (Seoul)' },
  { region: 'ap-southeast-1', regionName: 'Asia Pacific (Singapore)' },
  { region: 'ap-southeast-2', regionName: 'Asia Pacific (Sydney)' },
  { region: 'ap-northeast-1', regionName: 'Asia Pacific (Tokyo)' },
  { region: 'ap-southeast-3', regionName: 'Asia Pacific (Jakarta)' },
  { region: 'ap-south-2', regionName: 'Asia Pacific (Hyderabad)' },
  { region: 'ap-southeast-4', regionName: 'Asia Pacific (Melbourne)' },
  { region: 'ca-central-1', regionName: 'Canada (Central)' },
  { region: 'ca-west-1', regionName: 'Canada West (Calgary)' },
  { region: 'eu-central-1', regionName: 'Europe (Frankfurt)' },
  { region: 'eu-west-1', regionName: 'Europe (Ireland)' },
  { region: 'eu-west-2', regionName: 'Europe (London)' },
  { region: 'eu-south-1', regionName: 'Europe (Milan)' },
  { region: 'eu-west-3', regionName: 'Europe (Paris)' },
  { region: 'eu-north-1', regionName: 'Europe (Stockholm)' },
  { region: 'eu-central-2', regionName: 'Europe (Zurich)' },
  { region: 'eu-south-2', regionName: 'Europe (Spain)' },
  { region: 'me-south-1', regionName: 'Middle East (Bahrain)' },
  { region: 'me-central-1', regionName: 'Middle East (UAE)' },
  { region: 'il-central-1', regionName: 'Israel (Tel Aviv)' },
  { region: 'sa-east-1', regionName: 'South America (São Paulo)' },
  { region: 'cn-north-1', regionName: 'China (Beijing)' },
  { region: 'cn-northwest-1', regionName: 'China (Ningxia)' },
  { region: 'us-gov-west-1', regionName: 'GovCloud (US-West)' },
  { region: 'us-gov-east-1', regionName: 'GovCloud (US-East)' },
]

// Mirrors of the backend's checks in api/utils/syncing/aws/auth.py.
export const AWS_ACCOUNT_ID_REGEX = /^\d{12}$/
export const AWS_ROLE_ARN_REGEX = /^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/
const AWS_PRINCIPAL_ARN_REGEX = /^arn:aws[a-z-]*:iam::\d{12}:(role|user)\/[\w+=,.@/-]{1,512}$/
const AWS_EXTERNAL_ID_REGEX = /^[0-9a-f]{64}$/

export type AwsIntegration = {
  id: string
  name: string
  policyName: string
  policy:
    | Record<string, unknown>
    | ((account: { partition: string; accountId: string }) => Record<string, unknown>)
}

export const awsIntegrationPolicy = (
  integration: AwsIntegration,
  partition: string,
  accountId: string
) =>
  typeof integration.policy === 'function'
    ? integration.policy({ partition, accountId })
    : integration.policy

export const AWS_SECRETS_MANAGER: AwsIntegration = {
  id: 'aws_secrets_manager',
  name: 'AWS Secrets Manager',
  policyName: 'phase-secrets-manager',
  policy: {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'PhaseSecretsManagerSync',
        Effect: 'Allow',
        Action: [
          'secretsmanager:GetSecretValue',
          'secretsmanager:DescribeSecret',
          'secretsmanager:PutSecretValue',
          'secretsmanager:ListSecrets',
          'secretsmanager:CreateSecret',
          'secretsmanager:DeleteSecret',
          'secretsmanager:TagResource',
          'secretsmanager:UpdateSecret',
        ],
        Resource: '*',
      },
    ],
  },
}

export const AWS_IAM_DYNAMIC_SECRETS: AwsIntegration = {
  id: 'aws_iam_dynamic_secrets',
  name: 'IAM dynamic secrets',
  policyName: 'phase-iam-dynamic-secrets',
  policy: {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'PhaseIamDynamicSecrets',
        Effect: 'Allow',
        Action: [
          'iam:AttachUserPolicy',
          'iam:CreateAccessKey',
          'iam:CreateUser',
          'iam:DeleteAccessKey',
          'iam:DeleteUser',
          'iam:DeleteUserPolicy',
          'iam:DetachUserPolicy',
          'iam:GetUser',
          'iam:ListAccessKeys',
          'iam:ListAttachedUserPolicies',
          'iam:ListGroupsForUser',
          'iam:ListUserPolicies',
          'iam:PutUserPolicy',
          'iam:AddUserToGroup',
          'iam:RemoveUserFromGroup',
          'iam:TagUser',
        ],
        Resource: '*',
      },
    ],
  },
}

export const AWS_PARAMETER_STORE: AwsIntegration = {
  id: 'aws_parameter_store',
  name: 'AWS Parameter Store',
  policyName: 'phase-parameter-store',
  policy: ({ partition, accountId }) => ({
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'PhaseParameterStoreList',
        Effect: 'Allow',
        Action: ['ssm:DescribeParameters', 'tag:GetResources'],
        Resource: '*',
      },
      {
        Sid: 'PhaseParameterStoreSync',
        Effect: 'Allow',
        Action: [
          'ssm:GetParameters',
          'ssm:PutParameter',
          'ssm:DeleteParameters',
          'ssm:AddTagsToResource',
          'ssm:RemoveTagsFromResource',
          'ssm:ListTagsForResource',
        ],
        Resource: `arn:${partition}:ssm:*:${accountId}:parameter/*`,
      },
      {
        Sid: 'PhaseParameterStoreKms',
        Effect: 'Allow',
        Action: ['kms:Encrypt', 'kms:Decrypt', 'kms:GenerateDataKey'],
        Resource: `arn:${partition}:kms:*:${accountId}:key/*`,
        Condition: { StringLike: { 'kms:ViaService': 'ssm.*' } },
      },
    ],
  }),
}

export const AWS_IAM_KEY_ROTATION: AwsIntegration = {
  id: 'aws_iam_key_rotation',
  name: 'IAM and SES rotation',
  policyName: 'phase-iam-key-rotation',
  policy: {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'PhaseIamKeyRotation',
        Effect: 'Allow',
        Action: [
          'iam:ListUsers',
          'iam:ListGroups',
          'iam:GetUser',
          'iam:ListUserTags',
          'iam:CreateAccessKey',
          'iam:DeleteAccessKey',
          'iam:ListAccessKeys',
          'iam:GetAccessKeyLastUsed',
          'iam:CreateUser',
          'iam:TagUser',
          'iam:DeleteUser',
          'iam:DeleteLoginProfile',
          'iam:AttachUserPolicy',
          'iam:DetachUserPolicy',
          'iam:ListAttachedUserPolicies',
          'iam:PutUserPolicy',
          'iam:DeleteUserPolicy',
          'iam:ListUserPolicies',
          'iam:AddUserToGroup',
          'iam:RemoveUserFromGroup',
          'iam:ListGroupsForUser',
        ],
        Resource: '*',
      },
    ],
  },
}

export const AWS_ELASTICACHE_ROTATION: AwsIntegration = {
  id: 'aws_elasticache_rotation',
  name: 'ElastiCache rotation',
  policyName: 'phase-elasticache-rotation',
  policy: {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'PhaseElastiCacheRotation',
        Effect: 'Allow',
        Action: [
          'elasticache:DescribeUsers',
          'elasticache:DescribeUserGroups',
          'elasticache:ModifyUser',
          'elasticache:CreateUser',
          'elasticache:DeleteUser',
          'elasticache:ModifyUserGroup',
          'elasticache:ListTagsForResource',
          'elasticache:AddTagsToResource',
        ],
        Resource: '*',
      },
    ],
  },
}

export const AWS_INTEGRATIONS: AwsIntegration[] = [
  AWS_SECRETS_MANAGER,
  AWS_PARAMETER_STORE,
  AWS_IAM_DYNAMIC_SECRETS,
  AWS_IAM_KEY_ROTATION,
  AWS_ELASTICACHE_ROTATION,
]

export const awsRoleNameForExternalId = (externalId: string) =>
  `phase-integration-${externalId.slice(0, 8)}`

export const awsPartition = (principalArn: string) => principalArn.split(':')[1] || 'aws'

export const awsRoleArn = (partition: string, accountId: string, roleName: string) =>
  `arn:${partition}:iam::${accountId.trim()}:role/${roleName}`

const AWS_CONSOLE_HOSTS: Record<string, string> = {
  aws: 'console.aws.amazon.com',
  'aws-us-gov': 'console.amazonaws-us-gov.com',
  'aws-cn': 'console.amazonaws.cn',
}

const awsConsole = (partition: string) =>
  `https://${AWS_CONSOLE_HOSTS[partition] ?? AWS_CONSOLE_HOSTS.aws}`

export const awsCloudShellUrl = (partition: string) => `${awsConsole(partition)}/cloudshell/home`

/** The user a rotating secret's credential belongs to, and their page in the AWS console */
export const awsRotatedUser = (
  provider: string,
  credential: { providerCredentialId?: string | null; metadata?: any }
) => {
  if (!credential.providerCredentialId) return null
  const [account, ...rest] = credential.providerCredentialId.split(':')
  const base = awsConsole(credential.metadata?.partition)
  if (provider === 'aws' || provider === 'aws_ses_smtp') {
    const [user] = rest
    const path = `/iam/home#/users/details/${encodeURIComponent(user)}?section=security_credentials`
    return { account, user, url: base + path }
  }
  if (provider === 'aws_elasticache') {
    const [region, user] = rest
    return { account, user, url: `${base}/elasticache/home?region=${region}#/users/${user}` }
  }
  return null
}

export const awsTrustPolicy = (principalArn: string, externalId: string) => ({
  Version: '2012-10-17',
  Statement: [
    {
      Effect: 'Allow',
      Principal: { AWS: principalArn },
      Action: 'sts:AssumeRole',
      Condition: { StringEquals: { 'sts:ExternalId': externalId } },
    },
  ],
})

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

export const awsSetupScript = (options: {
  accountId: string
  roleName: string
  principalArn: string
  externalId: string
  integration: AwsIntegration
}) => {
  const accountId = options.accountId.trim()
  if (!AWS_ACCOUNT_ID_REGEX.test(accountId)) throw new Error('Not an AWS account ID')
  if (!AWS_PRINCIPAL_ARN_REGEX.test(options.principalArn)) throw new Error('Not a principal ARN')
  if (!AWS_EXTERNAL_ID_REGEX.test(options.externalId)) throw new Error('Not an External ID')
  if (!/^[\w+=,.@-]{1,64}$/.test(options.roleName)) throw new Error('Not a role name')
  const trustPolicy = JSON.stringify(
    awsTrustPolicy(options.principalArn, options.externalId),
    null,
    2
  )
  const policy = JSON.stringify(
    awsIntegrationPolicy(options.integration, awsPartition(options.principalArn), accountId),
    null,
    2
  )
  return `(
set -euo pipefail
ACCOUNT_ID=${shellQuote(accountId)}
ROLE_NAME=${shellQuote(options.roleName)}
TRUST_POLICY=${shellQuote(trustPolicy)}

# Check this shell is signed in to the account the role is for.
SIGNED_IN="$(aws sts get-caller-identity --query Account --output text)"
if [ "$SIGNED_IN" != "$ACCOUNT_ID" ]; then
  echo "This shell is signed in to AWS account $SIGNED_IN, not $ACCOUNT_ID." >&2
  exit 1
fi

# Phase can assume the role only with the External ID it made for you.
if aws iam get-role --role-name "$ROLE_NAME" >/dev/null 2>&1; then
  aws iam update-assume-role-policy --role-name "$ROLE_NAME" \\
    --policy-document "$TRUST_POLICY"
else
  aws iam create-role --role-name "$ROLE_NAME" --description 'Assumed by Phase' \\
    --assume-role-policy-document "$TRUST_POLICY" >/dev/null
fi

# What Phase can do with it: ${options.integration.name}.
aws iam put-role-policy --role-name "$ROLE_NAME" \\
  --policy-name ${shellQuote(options.integration.policyName)} \\
  --policy-document ${shellQuote(policy)}

echo "Done: Phase can now assume $ROLE_NAME for ${options.integration.name}."
)
`
}

// Mirrors validate_parameter_path in api/utils/syncing/aws/parameter_store.py.
export const awsParameterPathError = (path: string): string | null => {
  const segments = path.split('/').filter(Boolean)
  if (segments.length === 0) return 'Enter a parameter path, such as /my-service/production.'
  if (!segments.every((segment) => /^[A-Za-z0-9_.-]+$/.test(segment)))
    return 'Only letters, numbers, periods, hyphens and underscores between the slashes.'
  if (/^(aws|ssm)/i.test(segments[0]))
    return 'AWS reserves parameter paths that begin with aws or ssm.'
  if (segments.length > 14) return 'A parameter path can have at most 14 levels.'
  if (`/${segments.join('/')}`.length > 512)
    return 'A parameter path can be at most 512 characters long.'
  return null
}

// Mirrors validate_kms_key_id in api/utils/syncing/aws/parameter_store.py.
const AWS_KMS_KEY_ID =
  '(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|mrk-[0-9a-f]{32})'
const AWS_KMS_ALIAS = 'alias/[A-Za-z0-9/_-]{1,250}'
const AWS_KMS_KEY_REGEX = new RegExp(
  `^(?:${AWS_KMS_KEY_ID}|${AWS_KMS_ALIAS}|arn:aws[a-z-]*:kms:([a-z0-9-]+):\\d{12}:(?:key/${AWS_KMS_KEY_ID}|${AWS_KMS_ALIAS}))$`
)

export const awsKmsKeyError = (key: string, region: string): string | null => {
  if (!key) return null
  const match = key.match(AWS_KMS_KEY_REGEX)
  if (!match) return 'Enter a KMS key ID, key ARN, alias name (alias/my-key) or alias ARN.'
  if (match[1] && match[1] !== region)
    return `The KMS key must be in the same region as the parameters (${region}).`
  return null
}

/** Adds an integration's permissions to the role behind an existing credential. */
export const awsAddPolicyScript = (roleArn: string, integration: AwsIntegration) => {
  const match = roleArn.match(
    /^arn:(aws[a-z-]*):iam::(\d{12}):role\/(?:[\w+=,.@-]+\/)*([\w+=,.@-]{1,64})$/
  )
  if (!match) return null
  const [, partition, accountId, roleName] = match
  const policy = JSON.stringify(awsIntegrationPolicy(integration, partition, accountId), null, 2)
  return `aws iam put-role-policy --role-name ${shellQuote(roleName)} \\
  --policy-name ${shellQuote(integration.policyName)} \\
  --policy-document ${shellQuote(policy)}
`
}

export const normalizeAwsParameterPath = (path: string) =>
  `/${path.split('/').filter(Boolean).join('/')}`

export const defaultAwsParameterPath = (appName: string, envName: string) =>
  normalizeAwsParameterPath(
    `${appName}/${envName}`
      .toLowerCase()
      .replace(/[^a-z0-9_./-]+/g, '-')
      .replace(/-{2,}/g, '-')
  )
