import { ProviderType } from '@/apollo/graphql'
import GetSavedCredentials from '@/graphql/queries/syncing/getSavedCredentials.gql'
import SaveNewProviderCreds from '@/graphql/mutations/syncing/saveNewProviderCreds.gql'
import GenerateAwsExternalId from '@/graphql/mutations/syncing/aws/generateAwsExternalId.gql'
import ValidateAWSAssumeRoleCredentials from '@/graphql/queries/syncing/aws/validateAssumeRoleCredentials.gql'
import { useState, useEffect, useContext, useRef, Fragment } from 'react'
import { Button } from '../../common/Button'
import { useMutation, useLazyQuery } from '@apollo/client'
import { Input } from '../../common/Input'
import { organisationContext } from '@/contexts/organisationContext'
import { toast } from 'react-toastify'
import { encryptProviderCredentials } from '@/utils/syncing/general'
import { encryptAsymmetric } from '@/utils/crypto'
import { ProviderIcon } from '../ProviderIcon'
import { AWSRegionPicker } from './AWSRegionPicker'
import {
  AWS_ACCOUNT_ID_REGEX,
  AWS_INTEGRATIONS,
  AWS_ROLE_ARN_REGEX,
  awsCloudShellUrl,
  awsPartition,
  awsRegions,
  awsRoleArn,
  awsRoleNameForExternalId,
  awsSetupScript,
} from '@/utils/syncing/aws'
import Link from 'next/link'
import { Tab } from '@headlessui/react'
import clsx from 'clsx'
import { Alert } from '../../common/Alert'
import CopyButton from '../../common/CopyButton'
import Spinner from '../../common/Spinner'
import { GCPScriptTabs } from '../GCP/GCPScriptTabs'
import { FaCopy, FaExternalLinkAlt } from 'react-icons/fa'
import { MdMenuBook } from 'react-icons/md'

interface CredentialState {
  [key: string]: string
}

interface ValidationResult {
  valid: boolean
  message: string
  error?: string
  assumedRoleArn?: string
  roleIgnoresExternalId?: boolean | null
}

type ExternalId = { externalId: string; sealedExternalId: string; principalArn: string | null }

export const SetupAWSAuth = (props: {
  provider: ProviderType
  serverPublicKey: string
  initialName?: string
  /** The provider names the exact credential type, not any AWS credential. */
  exactProvider?: boolean
  purpose?: 'connection'
  onComplete: (credential?: {
    id: string
    name: string
    providerId: string
    revision: string
  }) => void
  onBack: () => void
}) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)

  const [tabIndex, setTabIndex] = useState(
    props.exactProvider && props.provider.id === 'aws' ? 1 : 0
  )
  const [name, setName] = useState<string>(props.initialName || 'AWS credentials')
  const nameIsCustom = useRef(Boolean(props.initialName))
  const [credentials, setCredentials] = useState<CredentialState>({})
  const [credentialsValidation, setCredentialsValidation] = useState<ValidationResult | null>(null)

  const [externalId, setExternalId] = useState<ExternalId | null>(null)
  const [externalIdError, setExternalIdError] = useState<string | null>(null)
  const [accountId, setAccountId] = useState('')
  const [roleArn, setRoleArn] = useState('')
  const [roleArnIsCustom, setRoleArnIsCustom] = useState(false)
  const [busy, setBusy] = useState(false)

  const [saveNewCreds] = useMutation(SaveNewProviderCreds)
  const [generateExternalId] = useMutation(GenerateAwsExternalId)
  const [validateCredentials] = useLazyQuery(ValidateAWSAssumeRoleCredentials)

  useEffect(() => {
    const initialCredentials: CredentialState = {}

    if (tabIndex === 0) {
      if (!nameIsCustom.current) setName('AWS Assume Role credentials')
    } else {
      // Access Keys tab - initialize access key fields
      initialCredentials['access_key_id'] = ''
      initialCredentials['secret_access_key'] = ''
      if (!nameIsCustom.current) setName('AWS Access Keys credentials')
    }
    setCredentialsValidation(null)

    setCredentials((previous) => ({
      ...initialCredentials,
      region: previous['region'] ?? awsRegions[0].region,
    }))
  }, [tabIndex])

  const externalIdRequested = useRef(false)
  useEffect(() => {
    if (!organisation || tabIndex !== 0 || externalIdRequested.current) return
    externalIdRequested.current = true
    generateExternalId({ variables: { organisationId: organisation.id } })
      .then(({ data }) => {
        setExternalId(data?.generateAwsExternalId?.externalId ?? null)
        setExternalIdError(null)
      })
      .catch((error) => setExternalIdError(error.message))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [organisation?.id, tabIndex])

  const accountIdIsValid = AWS_ACCOUNT_ID_REGEX.test(accountId.trim())
  const principalArn = externalId?.principalArn ?? null
  const partition = principalArn ? awsPartition(principalArn) : 'aws'
  const roleName = externalId && principalArn ? awsRoleNameForExternalId(externalId.externalId) : ''

  useEffect(() => {
    if (roleArnIsCustom || !roleName) return
    setRoleArn(accountIdIsValid ? awsRoleArn(partition, accountId, roleName) : '')
  }, [accountId, accountIdIsValid, partition, roleName, roleArnIsCustom])

  const roleArnIsValid = AWS_ROLE_ARN_REGEX.test(roleArn.trim())

  const handleCredentialChange = (key: string, value: string) => {
    setCredentials({ ...credentials, [key]: value })
  }

  const save = async (providerId: string, encryptedCredentials: string) => {
    const result = await saveNewCreds({
      variables: {
        orgId: organisation!.id,
        provider: providerId,
        name,
        credentials: encryptedCredentials,
        purpose: props.purpose,
      },
      refetchQueries: [
        {
          query: GetSavedCredentials,
          variables: {
            orgId: organisation!.id,
            purpose: props.purpose,
          },
        },
      ],
    })

    toast.success(`Saved ${name}`)
    const created = result.data?.createProviderCredentials?.credential
    props.onComplete(
      created?.id && created.revision
        ? { id: created.id, name, providerId, revision: created.revision }
        : undefined
    )
  }

  const assumeRoleCredentials = async () =>
    JSON.stringify({
      role_arn: await encryptAsymmetric(roleArn.trim(), props.serverPublicKey),
      region: await encryptAsymmetric(credentials['region'], props.serverPublicKey),
      sealed_external_id: externalId!.sealedExternalId,
    })

  const handleSubmit = async (e: { preventDefault: () => void }) => {
    e.preventDefault()

    if (tabIndex === 1) {
      const encryptedCredentials = JSON.stringify(
        await encryptProviderCredentials(
          {
            expectedCredentials: ['access_key_id', 'secret_access_key', 'region'],
            optionalCredentials: [],
          },
          credentials,
          props.serverPublicKey
        )
      )
      await save('aws', encryptedCredentials)
      return
    }

    if (busy || !externalId || !roleArnIsValid) return
    setBusy(true)
    try {
      const { data } = await validateCredentials({
        variables: {
          organisationId: organisation!.id,
          roleArn: roleArn.trim(),
          region: credentials['region'],
          sealedExternalId: externalId.sealedExternalId,
        },
        fetchPolicy: 'network-only',
      })
      const result: ValidationResult = data?.validateAwsAssumeRoleCredentials ?? {
        valid: false,
        message: 'Could not verify this role.',
      }
      setCredentialsValidation(result)
      if (result.valid) await save('aws_assume_role', await assumeRoleCredentials())
    } catch (error: any) {
      toast.error(error?.message ?? 'Failed to save credentials')
    } finally {
      setBusy(false)
    }
  }

  const docsLink = 'https://docs.phase.dev/integrations/platforms/aws-secrets-manager'

  const scriptTabs = AWS_INTEGRATIONS.map((integration) => ({
    name: integration.name,
    script:
      externalId && principalArn && accountIdIsValid
        ? awsSetupScript({
            accountId,
            roleName,
            principalArn,
            externalId: externalId.externalId,
            integration,
          })
        : null,
  }))

  const scriptPlaceholder = !externalId ? (
    <div className="flex justify-center">
      <Spinner size="sm" />
    </div>
  ) : !principalArn ? (
    "Phase can't write the script without its own AWS identity."
  ) : (
    'Enter your AWS account ID above to generate the setup script.'
  )

  return (
    <form className="space-y-6" onSubmit={handleSubmit}>
      <div className="border-b border-neutral-500/20 pb-4 flex items-center justify-between">
        <div className="flex items-center gap-2 text-lg">
          <ProviderIcon providerId="aws" />
          <span className="font-semibold text-black dark:text-white">AWS</span>
        </div>
        <Link href={docsLink} target="_blank">
          <Button type="button" variant="outline">
            <MdMenuBook className="my-1 shrink-0" />
            Docs
          </Button>
        </Link>
      </div>

      <Tab.Group selectedIndex={tabIndex} onChange={(index) => setTabIndex(index)}>
        <Tab.List className="flex gap-2 w-full border-b border-neutral-500/20">
          <Tab as={Fragment}>
            {({ selected }) => (
              <div
                className={clsx(
                  'p-2 text-xs font-medium border-b focus:outline-none text-black dark:text-white',
                  selected
                    ? 'border-emerald-500 font-semibold text-emerald-500'
                    : ' border-transparent cursor-pointer'
                )}
              >
                Assume Role
              </div>
            )}
          </Tab>

          <Tab as={Fragment}>
            {({ selected }) => (
              <div
                className={clsx(
                  'p-2 text-xs font-medium border-b focus:outline-none text-black dark:text-white',
                  selected
                    ? 'border-emerald-500 font-semibold text-emerald-500'
                    : ' border-transparent cursor-pointer'
                )}
              >
                Access Keys
              </div>
            )}
          </Tab>
        </Tab.List>
      </Tab.Group>

      <div className="text-neutral-500 space-y-4">
        {tabIndex === 0 ? (
          <>
            <p>
              Phase assumes a role in your AWS account, with an External ID it made for this
              organisation.
            </p>

            {externalId && !principalArn && (
              <Alert variant="warning" icon={true}>
                <div className="text-sm">
                  Phase couldn&apos;t look up its own AWS identity, so it can&apos;t assume a role.
                  On a self-hosted instance, set up the AWS integration first.
                </div>
              </Alert>
            )}
          </>
        ) : (
          <p>Use AWS Access Keys and Secret Access Keys for authentication.</p>
        )}
      </div>

      {tabIndex === 0 ? (
        // Assume Role fields
        externalIdError ? (
          <Alert variant="danger" icon>
            {externalIdError}
          </Alert>
        ) : (
          <>
            <div className="space-y-3">
              <div className="font-medium text-black dark:text-white">
                1. Enter your AWS account ID
              </div>
              <div className="space-y-2">
                <div className="flex items-baseline gap-x-3">
                  <label htmlFor="aws-account-id" className="shrink-0 text-neutral-500 text-xs">
                    Account ID
                    <span className="text-red-500 ml-1">*</span>
                  </label>
                  <p className="min-w-0 text-neutral-500 text-2xs">
                    The 12 digits in the account menu at the top right of the AWS console.
                  </p>
                </div>
                <Input
                  id="aws-account-id"
                  value={accountId}
                  setValue={(value) => {
                    setAccountId(value)
                    setCredentialsValidation(null)
                  }}
                  placeholder="123456789012"
                  inputMode="numeric"
                />
              </div>
              {accountId && !accountIdIsValid && (
                <p className="text-red-500 text-xs">Enter the 12-digit AWS account ID.</p>
              )}
            </div>

            <div className="space-y-3">
              <div className="font-medium text-black dark:text-white">
                2. Create the role for Phase
              </div>
              <GCPScriptTabs tabs={scriptTabs} placeholder={scriptPlaceholder} />
              {principalArn && (
                <p className="text-neutral-500 text-xs">
                  Run this in{' '}
                  <a
                    href={awsCloudShellUrl(partition)}
                    target="_blank"
                    rel="noreferrer"
                    className="text-emerald-500 inline-flex items-center gap-1"
                  >
                    AWS CloudShell <FaExternalLinkAlt className="text-2xs" />
                  </a>{' '}
                  or any bash shell signed in to the account. It creates the role{' '}
                  <code>{roleName}</code> and gives Phase what the integration needs. It&apos;s safe
                  to run again, and running another tab adds that integration to the same role. Keep
                  this form open until it&apos;s saved: each visit makes a new External ID.
                </p>
              )}
              <div
                className={`flex flex-wrap items-center gap-2 text-2xs text-neutral-500 ${externalId ? '' : 'invisible'}`}
              >
                <span>
                  {principalArn ? (
                    <>
                      Setting it up another way? Trust <code>{principalArn}</code> with this
                      External ID, then enter the role ARN below:
                    </>
                  ) : (
                    'Set the role up with this External ID, then enter its ARN below:'
                  )}
                </span>
                <code className="break-all">{externalId?.externalId}</code>
                <CopyButton
                  value={externalId?.externalId ?? ''}
                  buttonVariant="secondary"
                  title="Copy External ID"
                >
                  <span className="flex items-center gap-1 text-2xs">
                    <FaCopy /> Copy External ID
                  </span>
                </CopyButton>
              </div>
            </div>

            <Input
              value={roleArn}
              setValue={(value) => {
                setRoleArn(value)
                setRoleArnIsCustom(true)
                setCredentialsValidation(null)
              }}
              label="Role ARN"
              placeholder="arn:aws:iam::123456789012:role/phase-integration"
              required
              secret={false}
            />

            {credentialsValidation && !credentialsValidation.valid && (
              <Alert variant="danger" icon={true} size="sm">
                <div className="space-y-1">
                  <div className="font-medium">AWS didn&apos;t accept this role yet</div>
                  <div className="text-xs">{credentialsValidation.message}</div>
                  {!credentialsValidation.roleIgnoresExternalId && (
                    <div className="text-xs">
                      A new role can take a few seconds to work, so you can try again shortly.
                    </div>
                  )}
                </div>
              </Alert>
            )}
          </>
        )
      ) : (
        // Access Keys fields
        <>
          <Input
            value={credentials['access_key_id'] || ''}
            setValue={(value) => handleCredentialChange('access_key_id', value)}
            label="ACCESS KEY ID"
            placeholder="AKIAIOSFODNN7EXAMPLE"
            required
            secret={false}
          />
          <Input
            value={credentials['secret_access_key'] || ''}
            setValue={(value) => handleCredentialChange('secret_access_key', value)}
            label="SECRET ACCESS KEY"
            placeholder="wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
            required
            secret={true}
          />
        </>
      )}

      <AWSRegionPicker
        value={credentials['region']}
        onChange={(region) => handleCredentialChange('region', region)}
      />

      <Input
        required
        value={name}
        setValue={(value) => {
          setName(value)
          nameIsCustom.current = true
        }}
        label="Name"
      />

      <div className="flex justify-between gap-2">
        <Button variant="secondary" type="button" onClick={props.onBack}>
          Back
        </Button>

        {tabIndex === 0 ? (
          <Button
            variant="primary"
            type="submit"
            isLoading={busy}
            disabled={busy || !externalId || !roleArnIsValid}
          >
            Verify and save
          </Button>
        ) : (
          <Button variant="primary" type="submit">
            Save
          </Button>
        )}
      </div>
    </form>
  )
}
