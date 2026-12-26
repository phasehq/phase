import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  AWS_IAM_DYNAMIC_SECRETS,
  AWS_PARAMETER_STORE,
  AWS_SECRETS_MANAGER,
  awsAddPolicyScript,
  awsCloudShellUrl,
  awsParameterPathError,
  awsPartition,
  awsRoleArn,
  awsRoleNameForExternalId,
  awsRotatedUser,
  awsSetupScript,
  awsTrustPolicy,
} from '@/utils/syncing/aws'

const PRINCIPAL = 'arn:aws:iam::499502749186:role/PhaseIntegrationTrustAnchor'
const EXTERNAL_ID = '3f9a1b2c' + 'd'.repeat(56)
const ROLE_NAME = awsRoleNameForExternalId(EXTERNAL_ID)

const setupScript = (overrides: Partial<Parameters<typeof awsSetupScript>[0]> = {}) =>
  awsSetupScript({
    accountId: '123456789012',
    roleName: ROLE_NAME,
    principalArn: PRINCIPAL,
    externalId: EXTERNAL_ID,
    integration: AWS_SECRETS_MANAGER,
    ...overrides,
  })

// Arguments end in a record separator and calls in a group separator: policies span lines.
const runScript = (script: string, env: Record<string, string> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'phase-aws-script-'))
  const log = join(dir, 'aws.log')
  const stub = `aws() {
  { for arg in "$@"; do printf '%s\\036' "$arg"; done; printf '\\035'; } >> "$AWS_LOG"
  case "$*" in
    "sts get-caller-identity"*) echo "\${SIGNED_IN:-123456789012}" ;;
    "iam get-role"*) [ -n "\${ROLE_EXISTS:-}" ] || return 254 ;;
  esac
}
`
  let stdout = ''
  let failed = false
  try {
    stdout = execFileSync('bash', ['-c', stub + script], {
      cwd: dir,
      env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '', AWS_LOG: log, ...env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    failed = true
  }
  const calls = existsSync(log)
    ? readFileSync(log, 'utf8')
        .split('\x1d')
        .filter(Boolean)
        .map((call) => call.split('\x1e').slice(0, -1))
    : []
  rmSync(dir, { recursive: true, force: true })
  return { stdout, failed, calls }
}

const policyArgument = (call: string[], flag: string) => JSON.parse(call[call.indexOf(flag) + 1])

describe('AWS setup script', () => {
  it('creates a role that trusts Phase only with its External ID', () => {
    const result = runScript(setupScript())

    expect(result.failed).toBe(false)
    const create = result.calls.find((call) => call[1] === 'create-role')!
    expect(create.slice(0, 4)).toEqual(['iam', 'create-role', '--role-name', ROLE_NAME])
    expect(policyArgument(create, '--assume-role-policy-document')).toEqual(
      awsTrustPolicy(PRINCIPAL, EXTERNAL_ID)
    )
    const policy = result.calls.find((call) => call[1] === 'put-role-policy')!
    expect(policy).toContain('phase-secrets-manager')
    expect(policyArgument(policy, '--policy-document')).toEqual(AWS_SECRETS_MANAGER.policy)
    expect(result.stdout).toContain(`Done: Phase can now assume ${ROLE_NAME}`)
  })

  it('brings an existing role back in line when run again', () => {
    const result = runScript(setupScript({ integration: AWS_IAM_DYNAMIC_SECRETS }), {
      ROLE_EXISTS: '1',
    })

    expect(result.failed).toBe(false)
    expect(result.calls.map((call) => call[1])).toEqual([
      'get-caller-identity',
      'get-role',
      'update-assume-role-policy',
      'put-role-policy',
    ])
    const policy = result.calls[3]
    expect(policy).toContain('phase-iam-dynamic-secrets')
    expect(policyArgument(policy, '--policy-document')).toEqual(AWS_IAM_DYNAMIC_SECRETS.policy)
  })

  it('limits Parameter Store access to the account the role is in', () => {
    const result = runScript(setupScript({ integration: AWS_PARAMETER_STORE }))

    const policy = policyArgument(
      result.calls.find((call) => call[1] === 'put-role-policy')!,
      '--policy-document'
    )
    expect(policy.Statement.map((statement: { Resource: string }) => statement.Resource)).toEqual([
      '*',
      'arn:aws:ssm:*:123456789012:parameter/*',
      'arn:aws:kms:*:123456789012:key/*',
    ])
    // DescribeParameters needs it to filter by the sync's tags.
    expect(policy.Statement[0].Action).toContain('tag:GetResources')
  })

  it('adds Parameter Store access to the role behind an existing credential', () => {
    const roleArn = 'arn:aws-us-gov:iam::123456789012:role/team/phase-console'
    const result = runScript(awsAddPolicyScript(roleArn, AWS_PARAMETER_STORE)!)

    expect(result.calls).toHaveLength(1)
    const [call] = result.calls
    expect(call.slice(0, 6)).toEqual([
      'iam',
      'put-role-policy',
      '--role-name',
      'phase-console',
      '--policy-name',
      'phase-parameter-store',
    ])
    expect(policyArgument(call, '--policy-document').Statement[1].Resource).toBe(
      'arn:aws-us-gov:ssm:*:123456789012:parameter/*'
    )
    expect(awsAddPolicyScript('not-a-role', AWS_PARAMETER_STORE)).toBeNull()
  })

  it('stops before changing anything in the wrong account', () => {
    const result = runScript(setupScript(), { SIGNED_IN: '999999999999' })

    expect(result.failed).toBe(true)
    expect(result.calls.map((call) => call[1])).toEqual(['get-caller-identity'])
  })

  it.each([
    ['accountId', "123456789012'; touch pwned; '"],
    ['principalArn', `${PRINCIPAL}'; touch pwned; '`],
    ['externalId', `${EXTERNAL_ID}'`],
    ['roleName', "phase'; touch pwned; '"],
  ])('refuses a %s that is not what Phase makes', (field, value) => {
    expect(() => setupScript({ [field]: value })).toThrow()
  })
})

describe('AWS parameter paths', () => {
  it.each([
    ['/my-service/production', null],
    ['my/aws/service', null],
    ['/aws-tools/production', 'reserves'],
    ['/SSMx', 'reserves'],
    ['/a b', 'Only letters'],
    ['/', 'Enter a parameter path'],
  ])('%s', (path, error) => {
    const result = awsParameterPathError(path)
    if (error === null) expect(result).toBeNull()
    else expect(result).toContain(error)
  })
})

describe('AWS role ARNs and links', () => {
  it('names one role per External ID', () => {
    expect(ROLE_NAME).toBe('phase-integration-3f9a1b2c')
    expect(awsRoleArn('aws', ' 123456789012 ', ROLE_NAME)).toBe(
      'arn:aws:iam::123456789012:role/phase-integration-3f9a1b2c'
    )
  })

  it('keeps the role in the partition of the identity that assumes it', () => {
    const govCloud = 'arn:aws-us-gov:iam::123456789012:role/phase-console'
    expect(awsPartition(PRINCIPAL)).toBe('aws')
    expect(awsPartition(govCloud)).toBe('aws-us-gov')
    expect(awsCloudShellUrl('aws')).toBe('https://console.aws.amazon.com/cloudshell/home')
    expect(awsCloudShellUrl('aws-us-gov')).toBe(
      'https://console.amazonaws-us-gov.com/cloudshell/home'
    )
  })

  it("links to a rotated user's page", () => {
    const link = (provider: string, providerCredentialId: string, partition?: string) =>
      awsRotatedUser(provider, { providerCredentialId, metadata: { partition } })?.url
    expect(link('aws', '123456789012:ci@acme:AKIA1')).toBe(
      'https://console.aws.amazon.com/iam/home#/users/details/ci%40acme?section=security_credentials'
    )
    expect(link('aws_ses_smtp', '123456789012:mailer:AKIA1', 'aws-us-gov')).toBe(
      'https://console.amazonaws-us-gov.com/iam/home#/users/details/mailer?section=security_credentials'
    )
    expect(link('aws_elasticache', '123456789012:eu-west-1:app:9f3c')).toBe(
      'https://console.aws.amazon.com/elasticache/home?region=eu-west-1#/users/app'
    )
    expect(link('openai', 'proj_1:user-1')).toBeUndefined()
  })
})
