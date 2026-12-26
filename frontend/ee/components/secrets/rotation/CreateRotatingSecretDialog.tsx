'use client'

import {
  EnvironmentType,
  KeyMapInput,
  ProviderCredentialsType,
  RotationExistingCredentialType,
  RotationProviderType,
  RotationTakeOverInput,
} from '@/apollo/graphql'
import { Button } from '@/components/common/Button'
import { Card } from '@/components/common/Card'
import { EnableSSEDialog } from '@/components/apps/EnableSSEDialog'
import GenericDialog from '@/components/common/GenericDialog'
import { Input } from '@/components/common/Input'
import { Textarea } from '@/components/common/TextArea'
import { ToggleSwitch } from '@/components/common/ToggleSwitch'
import { Tab } from '@headlessui/react'
import { ProviderCredentialPicker } from '@/components/syncing/ProviderCredentialPicker'
import { ProviderIcon } from '@/components/syncing/ProviderIcon'
import { Step, Stepper } from '@/components/onboarding/Stepper'
import { organisationContext } from '@/contexts/organisationContext'
import { CreateRotatingSecretOP } from '@/graphql/mutations/environments/secrets/rotation/createRotatingSecret.gql'
import { GetRotationExistingCredentials } from '@/graphql/queries/secrets/rotation/getRotationExistingCredentials.gql'
import { GetRotationProviders } from '@/graphql/queries/secrets/rotation/getRotationProviders.gql'
import { ImportRotationTemplate } from '@/graphql/queries/secrets/rotation/importRotationTemplate.gql'
import GetSavedCredentials from '@/graphql/queries/syncing/getSavedCredentials.gql'
import { encryptAsymmetric } from '@/utils/crypto'
import {
  coerceConfigForSubmit,
  configFieldDisplayValue,
  fieldApplies,
  findInvalidJsonField,
  pickedFieldIds,
  findMissingRequiredField,
  RotationConfigField,
  wideFieldIds,
} from '@/utils/rotation'
import { humanReadableDurationLong } from '@/utils/time'
import { useLazyQuery, useMutation, useQuery } from '@apollo/client'
import { toUpper } from 'lodash'
import clsx from 'clsx'
import {
  forwardRef,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import { flushSync } from 'react-dom'
import { FaCogs } from 'react-icons/fa'
import { FaArrowRightLong, FaFileImport } from 'react-icons/fa6'
import { MdOutlinePassword, MdSchedule } from 'react-icons/md'
import { toast } from 'react-toastify'
import { ExistingKeysDialog } from './ExistingKeysDialog'
import { FieldHelp, RotationChoicePicker, RotationResourcePicker } from './RotationConfigPicker'
import { RotationScheduleFields } from './RotationScheduleFields'

type CreateRotatingSecretDialogRef = {
  openModal: () => void
  closeModal: () => void
}

export interface CreateRotatingSecretInitialState {
  providerId: string
  authenticationId?: string | null
  config?: Record<string, unknown> | null
  keyMap?: Array<{ id: string; keyName: string }> | null
  name?: string | null
  description?: string | null
  rotationIntervalSeconds?: number | null
  revocationDelaySeconds?: number | null
}

interface CreateRotatingSecretDialogProps {
  environment: EnvironmentType
  path: string
  /** Optional prefill — seeded on dialog open. User can edit every field. */
  initialState?: CreateRotatingSecretInitialState | null
  /** Fired after a successful create + dialog close. */
  onCreated?: () => void
}

type SchemaField = RotationConfigField

const slugifyForProviderName = (input: string): string =>
  input
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()

const buildDefaultNameTemplate = (env: EnvironmentType, path: string): string => {
  const parts = ['phase']
  const app = slugifyForProviderName(env.app?.name ?? '')
  if (app) parts.push(app)
  const envSlug = slugifyForProviderName(env.name ?? '')
  if (envSlug) parts.push(envSlug)
  if (path && path !== '/') {
    const pathSlug = slugifyForProviderName(path)
    if (pathSlug) parts.push(pathSlug)
  }
  parts.push('{id}')
  return parts.join('-')
}

export const CreateRotatingSecretDialog = forwardRef<
  CreateRotatingSecretDialogRef,
  CreateRotatingSecretDialogProps
>(({ environment, path, initialState, onCreated }, ref) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const { data: providersData } = useQuery(GetRotationProviders)
  const { data: savedCredentialsData } = useQuery(GetSavedCredentials, {
    variables: { orgId: organisation?.id },
    skip: !organisation,
  })
  const [createRotatingSecret, { loading: creating }] = useMutation(CreateRotatingSecretOP, {
    context: { suppressGlobalErrorToast: true },
  })
  const [findExistingKeys, { loading: checking }] = useLazyQuery(GetRotationExistingCredentials, {
    fetchPolicy: 'network-only',
    context: { suppressGlobalErrorToast: true },
  })
  const [existingKeys, setExistingKeys] = useState<RotationExistingCredentialType[]>([])
  const [keysDialogOpen, setKeysDialogOpen] = useState(false)
  const keysDialogRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)

  const dialogRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)
  useImperativeHandle(ref, () => ({
    openModal: () => dialogRef.current?.openModal(),
    closeModal: () => dialogRef.current?.closeModal(),
  }))

  const [provider, setProvider] = useState<RotationProviderType | null>(null)
  const minInterval = provider?.minRotationIntervalSeconds ?? 60
  const [step, setStep] = useState(0)

  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [credential, setCredential] = useState<ProviderCredentialsType | null>(null)
  const [config, setConfig] = useState<Record<string, unknown>>({})
  const [keyMap, setKeyMap] = useState<KeyMapInput[]>([])
  const [intervalSeconds, setIntervalSeconds] = useState(3600)
  const [revocationDelaySeconds, setRevocationDelaySeconds] = useState(60)
  const [templateRef, setTemplateRef] = useState('')
  const [importedJson, setImportedJson] = useState<string | null>(null)
  const [jsonError, setJsonError] = useState<string | null>(null)
  const [configTab, setConfigTab] = useState(0) // 0 = Import, 1 = Manual
  const [importTemplate, { loading: importing }] = useLazyQuery(ImportRotationTemplate)

  const handleImportedJsonChange = (text: string) => {
    setImportedJson(text)
    if (!text.trim()) {
      setJsonError('JSON cannot be empty')
      return
    }
    try {
      const parsed = JSON.parse(text)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setJsonError('Top-level value must be a JSON object')
        return
      }
      setConfig(parsed as Record<string, unknown>)
      setJsonError(null)
    } catch (e) {
      setJsonError(e instanceof Error ? e.message : 'Invalid JSON')
    }
  }

  const reset = () => {
    setProvider(null)
    setStep(0)
    setName('')
    setDescription('')
    setCredential(null)
    setConfig({})
    setKeyMap([])
    setIntervalSeconds(3600)
    setRevocationDelaySeconds(60)
    setTemplateRef('')
    setImportedJson(null)
    setJsonError(null)
    setConfigTab(0)
    prefillAppliedRef.current = false
  }

  const handleImportTemplate = async () => {
    if (!provider || !credential) {
      toast.error('Select a provider and service credentials first')
      return
    }
    if (!templateRef.trim()) {
      toast.error(`Enter a ${provider.templateImport?.label ?? 'template reference'}`)
      return
    }
    try {
      const { data, error } = await importTemplate({
        variables: {
          providerId: provider.id,
          authenticationId: credential.id,
          environmentId: environment.id,
          templateRef: templateRef.trim(),
        },
        fetchPolicy: 'cache-first',
      })
      if (error) throw error
      const imported = (data?.rotationProviderImportTemplate ?? {}) as Record<string, unknown>
      if (!Object.keys(imported).length) {
        toast.warn('Template found but no importable fields were returned')
        setImportedJson(null)
        return
      }
      // Keep fields the template doesn't carry, e.g. the seeded name_template.
      const merged = { ...config, ...imported }
      setConfig(merged)
      setImportedJson(JSON.stringify(merged, null, 2))
      setJsonError(null)
      toast.success(
        `Imported ${Object.keys(imported).length} field${
          Object.keys(imported).length === 1 ? '' : 's'
        } from template`
      )
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : 'Failed to import template'
      toast.error(message)
    }
  }

  const handleCredentialChange = useCallback(
    (cred: ProviderCredentialsType) => setCredential(cred),
    []
  )

  // Tracks whether we've already applied the prefill on this dialog open.
  // Prevents later-arriving credential or provider data from reseeding the form.
  const prefillAppliedRef = useRef(false)

  // By value: a caller's fresh environment object on each render mustn't re-seed the form
  const defaultNameTemplate = buildDefaultNameTemplate(environment, path)

  useEffect(() => {
    if (!provider) return
    const outputs = (provider.outputSchema as SchemaField[]) ?? []
    const prefix = provider.keyNamePrefix
    const seededKeyMap: KeyMapInput[] = outputs.map((f) => {
      const fromPrefill = initialState?.keyMap?.find((k) => k.id === f.id)
      return {
        id: f.id,
        keyName:
          fromPrefill?.keyName ??
          (prefix ? `${prefix}_${f.id.toUpperCase()}` : ''),
      }
    })
    setKeyMap(seededKeyMap)
    const configs = (provider.configSchema as SchemaField[]) ?? []
    const initialConfig: Record<string, unknown> = {}
    configs.forEach((f) => {
      if (f.default !== undefined && f.default !== null) initialConfig[f.id] = f.default
    })
    // Seed a context-aware name template so the provider-side resource
    // name reflects the app/env/path it belongs to.
    if (configs.some((f) => f.id === 'name_template')) {
      initialConfig.name_template = defaultNameTemplate
    }
    if (initialState?.config) {
      // Prefill overrides defaults — and the target env's name_template should
      // reflect the target, not the source, so don't carry that over.
      const { name_template: _ignored, ...rest } = initialState.config as Record<
        string,
        unknown
      >
      void _ignored
      Object.assign(initialConfig, rest)
    }
    setConfig(initialConfig)
    setName(initialState?.name ?? `${provider.name} credentials`)
    if (initialState?.description) setDescription(initialState.description)
    if (initialState?.rotationIntervalSeconds)
      setIntervalSeconds(initialState.rotationIntervalSeconds)
    if (initialState?.revocationDelaySeconds !== undefined && initialState?.revocationDelaySeconds !== null)
      setRevocationDelaySeconds(initialState.revocationDelaySeconds)
  }, [provider, defaultNameTemplate, initialState])

  // Auto-select the provider when the prefill and provider data are ready.
  useEffect(() => {
    if (!initialState || prefillAppliedRef.current || !providersData) return
    const target = (providersData.rotationProviders as RotationProviderType[] | undefined)?.find(
      (p) => p.id === initialState.providerId
    )
    if (target) {
      setProvider(target)
      prefillAppliedRef.current = true
    }
  }, [initialState, providersData])

  // Auto-select the credential once GetSavedCredentials resolves.
  useEffect(() => {
    if (!initialState?.authenticationId) return
    if (credential) return
    const list = (savedCredentialsData?.savedCredentials as ProviderCredentialsType[] | undefined) ?? []
    const match = list.find((c) => c.id === initialState.authenticationId)
    if (match) setCredential(match)
  }, [initialState?.authenticationId, savedCredentialsData, credential])

  const steps: Step[] = useMemo(
    () => [
      {
        index: 0,
        name: 'Credentials',
        icon: <FaCogs />,
        title: 'Choose service credentials',
        description: `Phase uses these to create and revoke ${provider?.name} credentials`,
      },
      {
        index: 1,
        name: 'Config',
        icon: <MdOutlinePassword />,
        title: 'Provider config',
        description: `Settings for the ${provider?.name} credentials Phase creates`,
      },
      {
        index: 2,
        name: 'Schedule',
        icon: <MdSchedule />,
        title: 'Schedule & outputs',
        description: 'When to rotate, and which secrets hold the values',
      },
    ],
    [provider?.name]
  )

  const next = () => setStep((s) => Math.min(s + 1, steps.length - 1))
  const prev = () => {
    // Back from step 0 returns to the provider picker; otherwise step--.
    if (step === 0) {
      setProvider(null)
      setCredential(null)
      return
    }
    setStep((s) => Math.max(s - 1, 0))
  }

  const updateConfig = (key: string, value: unknown) => {
    setConfig((prev) => {
      const next = { ...prev, [key]: value }
      if (value === undefined) delete next[key]
      // A value picked under the old setting may not exist under the new one.
      ;((provider?.configSchema as SchemaField[] | undefined) ?? []).forEach((f) => {
        if (f.depends_on?.includes(key) && prev[key] !== value) delete next[f.picks?.field || f.id]
      })
      return next
    })
  }

  const updateConfigValues = (values: Record<string, unknown>) =>
    setConfig((prev) => ({ ...prev, ...values }))

  const renderConfigField = (field: SchemaField) => {
    if (field.resource_type && provider) {
      return (
        <RotationResourcePicker
          key={field.id}
          providerId={provider.id}
          environmentId={environment.id}
          credentialId={credential?.id}
          field={field}
          value={config[field.id]}
          onChange={(value) => updateConfig(field.id, value)}
          onPick={updateConfigValues}
          config={config}
        />
      )
    }

    if (field.choices?.length) {
      return (
        <RotationChoicePicker
          key={field.id}
          field={field}
          value={config[field.id]}
          onChange={(value) => updateConfig(field.id, value)}
        />
      )
    }

    if (field.field_type === 'bool') {
      return (
        <div key={field.id} className="flex items-center justify-between gap-3 py-1">
          <div>
            <div className="text-xs font-medium text-zinc-900 dark:text-zinc-100">
              {field.label}
            </div>
            <FieldHelp field={field} />
          </div>
          <ToggleSwitch
            value={Boolean(config[field.id])}
            onToggle={() => updateConfig(field.id, !config[field.id])}
          />
        </div>
      )
    }
    const isJson = field.field_type === 'json'
    return (
      <div key={field.id} className="space-y-1">
        {isJson || field.field_type === 'list' ? (
          <Textarea
            label={field.label}
            required={field.required}
            value={configFieldDisplayValue(field, config[field.id])}
            setValue={(val) => updateConfig(field.id, val)}
            rows={isJson ? (field.default ? 6 : 3) : undefined}
            spellCheck={false}
            className={clsx('block', isJson && 'font-mono text-2xs ph-no-capture')}
          />
        ) : (
          <Input
            type={field.field_type === 'int' ? 'number' : 'text'}
            step="any"
            label={field.label}
            required={field.required}
            value={configFieldDisplayValue(field, config[field.id])}
            setValue={(val) => updateConfig(field.id, val)}
            spellCheck={false}
            pattern={field.pattern ? `\\s*(?:${field.pattern})\\s*` : undefined}
            title={field.pattern ? field.help_text : undefined}
          />
        )}
        {/* Below the field, not a placeholder: defaults would hide a placeholder. */}
        <FieldHelp field={field} />
      </div>
    )
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (jsonError) {
      toast.error(`Fix the imported config JSON before continuing: ${jsonError}`)
      return
    }
    // Block leaving the Config step until every required schema field is set.
    if (step === 1) {
      const configFields = (provider?.configSchema as SchemaField[] | undefined) ?? []
      const missing = findMissingRequiredField(config, configFields)
      if (missing) {
        toast.error(`${missing.label} is required`)
        return
      }
      const invalidJson = findInvalidJsonField(config, configFields)
      if (invalidJson) {
        toast.error(`${invalidJson.label} must be valid JSON`)
        return
      }
      // The name template must include {id} so each mint produces a
      // unique provider-side resource name (otherwise rotations would
      // collide on the provider).
      if (configFields.some((f) => f.id === 'name_template')) {
        const template = (config.name_template as string | undefined) ?? ''
        if (!template.includes('{id}')) {
          toast.error('Name template must include {id}')
          return
        }
      }
    }
    if (step < steps.length - 1) {
      next()
      return
    }

    if (!provider) return
    if (!credential) {
      toast.error('Please select authentication credentials')
      return
    }
    if (revocationDelaySeconds >= intervalSeconds) {
      toast.error('Revocation delay must be less than the rotation interval')
      return
    }
    if (intervalSeconds < minInterval) {
      toast.error(`Rotation interval must be at least ${humanReadableDurationLong(minInterval)}`)
      return
    }

    const blankKey = keyMap.some((k) => !k.keyName?.trim())
    if (blankKey) {
      toast.error('All output keys must be assigned a secret name')
      return
    }

    const { data, error } = await findExistingKeys({
      variables: {
        providerId: provider.id,
        authenticationId: credential.id,
        environmentId: environment.id,
        config: submittedConfig(),
      },
    })
    if (error) {
      toast.error(error.message)
      return
    }
    if (data?.rotationExistingCredentials?.length) {
      setExistingKeys(data.rotationExistingCredentials)
      setKeysDialogOpen(true)
      keysDialogRef.current?.openModal()
      return
    }
    await create()
  }

  const submittedConfig = () =>
    coerceConfigForSubmit(config, (provider?.configSchema as SchemaField[] | undefined) ?? [])

  const create = async (takeOver?: RotationTakeOverInput[]) => {
    if (!provider || !credential) return
    const encryptedKeyMap = await Promise.all(
      keyMap.map(async (k) => ({
        ...k,
        keyName: k.keyName
          ? await encryptAsymmetric(k.keyName, environment.identityKey)
          : k.keyName,
      }))
    )

    try {
      await createRotatingSecret({
        variables: {
          organisationId: organisation?.id,
          environmentId: environment.id,
          name,
          description,
          path,
          provider: provider.id,
          authenticationId: credential.id,
          config: submittedConfig(),
          keyMap: encryptedKeyMap,
          rotationIntervalSeconds: intervalSeconds,
          revocationDelaySeconds: revocationDelaySeconds,
          takeOver,
        },
        // By name: the grid's rows and group headers
        refetchQueries: ['GetAppSecrets', 'GetRotatingSecrets'],
      })
      toast.success('Created rotating secret.')
      reset()
      // Flushed, so this dialog's `canClose` no longer sees the pop-up open
      flushSync(() => keysDialogRef.current?.closeModal())
      dialogRef.current?.closeModal()
      onCreated?.()
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to create rotating secret'
      toast.error(message)
      // The user's keys may have changed, so the next attempt looks again
      keysDialogRef.current?.closeModal()
    }
  }

  const ProviderMenu = () => (
    <div className="grid gap-2">
      {(providersData?.rotationProviders as RotationProviderType[] | undefined)?.map((p) => (
        <div className="cursor-pointer" key={p.id} onClick={() => setProvider(p)}>
          <Card>
            <div className="flex items-center gap-3">
              <div className="text-2xl">
                <ProviderIcon providerId={p.id} />
              </div>
              <div>
                <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  {p.name}
                </div>
                <div className="text-neutral-500 text-2xs">
                  Rotate {p.name} credentials on a schedule
                </div>
              </div>
            </div>
          </Card>
        </div>
      ))}
    </div>
  )

  const configFields = (provider?.configSchema as SchemaField[] | undefined) ?? []
  const outputFields = (provider?.outputSchema as SchemaField[] | undefined) ?? []
  const shownFields = configFields.filter(
    (field) => fieldApplies(field, config) && !pickedFieldIds(configFields).has(field.id)
  )
  const wideIds = wideFieldIds(shownFields)

  const configForm = configFields.length ? (
    <div className="grid gap-x-4 gap-y-5 sm:grid-cols-2">
      {shownFields.map((field) => (
        <div key={field.id} className={clsx('min-w-0', wideIds.has(field.id) && 'sm:col-span-2')}>
          {renderConfigField(field)}
        </div>
      ))}
    </div>
  ) : (
    <div className="text-2xs text-neutral-500">This provider has no additional configuration.</div>
  )

  return (
    <>
    <ExistingKeysDialog
      ref={keysDialogRef}
      keys={existingKeys}
      full={existingKeys.length > 1}
      nextRotation={`the first rotation, in ${humanReadableDurationLong(intervalSeconds)}`}
      confirmLabel={existingKeys.length > 1 ? 'Delete key and create' : 'Create'}
      loading={creating}
      onConfirm={create}
      onClose={() => setKeysDialogOpen(false)}
    />
    <GenericDialog
      ref={dialogRef}
      title="Set up a Rotating Secret"
      size="lg"
      pinTop
      canClose={() => !keysDialogOpen}
      onClose={reset}
    >
      {!environment.app.sseEnabled ? (
        <div className="space-y-4 pt-4">
          <div>
            <div className="text-sm font-semibold text-black dark:text-white">
              Server-side encryption (SSE)
            </div>
            <div className="text-neutral-500 text-2xs">
              Server-side encryption is required to use Rotating Secrets. Click the button below to
              enable SSE.
            </div>
          </div>
          <div className="flex justify-start">
            <EnableSSEDialog appId={environment.app.id} />
          </div>
        </div>
      ) : (
        <div className="space-y-4 pt-1">
          {provider ? (
            <div className="flex items-center gap-2 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              <ProviderIcon providerId={provider.id} />
              {provider.name}
            </div>
          ) : (
            <div className="text-neutral-500 text-sm">
              Set up Phase-managed secret rotation on a schedule within your environment.
            </div>
          )}

          {!provider && <ProviderMenu />}

          {provider && (
            <form onSubmit={handleSubmit} className="space-y-4">
              <Stepper steps={steps} activeStep={step} align="left" />

              {step === 0 && (
                <div className="space-y-4 text-sm">
                  <ProviderCredentialPicker
                    credential={credential}
                    setCredential={handleCredentialChange}
                    orgId={organisation!.id}
                    providerFilter={provider.credentialProvider ?? provider.id}
                    setDefault
                  />

                  <Input
                    label="Name"
                    required
                    placeholder={`e.g. ${provider.name} prod key`}
                    value={name}
                    setValue={setName}
                  />
                  <Input
                    label="Description"
                    placeholder="Optional"
                    value={description}
                    setValue={setDescription}
                  />
                </div>
              )}

              {step === 1 && (
                <div className="space-y-3 text-sm">
                  {provider.templateImport ? (
                    <Tab.Group selectedIndex={configTab} onChange={setConfigTab}>
                      <Tab.List className="flex gap-2 w-full border-b border-neutral-500/20">
                        {['Import config', 'Manual config'].map((label) => (
                          <Tab as={Fragment} key={label}>
                            {({ selected }) => (
                              <div
                                className={clsx(
                                  'p-2 text-xs font-medium border-b focus:outline-none cursor-pointer text-black dark:text-white',
                                  selected
                                    ? 'border-emerald-500 font-semibold'
                                    : 'border-transparent'
                                )}
                              >
                                {label}
                              </div>
                            )}
                          </Tab>
                        ))}
                      </Tab.List>

                      <Tab.Panels className="pt-3">
                        {/* Import config */}
                        <Tab.Panel className="space-y-3">
                          <div className="text-2xs text-neutral-500">
                            {provider.templateImport.helpText}
                          </div>
                          <div className="flex items-end gap-2">
                            <div className="flex-1">
                              <Input
                                className="font-mono ph-no-capture"
                                placeholder={provider.templateImport.label}
                                value={templateRef}
                                setValue={setTemplateRef}
                              />
                            </div>
                            <Button
                              variant="secondary"
                              type="button"
                              icon={FaFileImport}
                              isLoading={importing}
                              onClick={handleImportTemplate}
                            >
                              Import
                            </Button>
                          </div>
                          {importedJson !== null && (
                            <div>
                              <div className="flex items-center justify-between mb-1">
                                <div className="text-2xs font-medium text-zinc-900 dark:text-zinc-100">
                                  Imported config (will be sent to {provider.name} on each rotation)
                                </div>
                                <div
                                  className={clsx(
                                    'text-2xs',
                                    jsonError ? 'text-red-500' : 'text-emerald-500'
                                  )}
                                >
                                  {jsonError ? 'Invalid JSON' : 'Valid JSON'}
                                </div>
                              </div>
                              <Textarea
                                value={importedJson}
                                setValue={handleImportedJsonChange}
                                rows={14}
                                spellCheck={false}
                                className={clsx(
                                  'text-2xs font-mono ph-no-capture bg-zinc-100 dark:bg-zinc-800 rounded p-2 ring-1 ring-inset',
                                  jsonError
                                    ? 'ring-red-500/60 focus:ring-red-500'
                                    : 'ring-neutral-500/20 focus:ring-zinc-500'
                                )}
                              />
                              {jsonError && (
                                <div className="text-2xs text-red-500 mt-1 font-mono break-all">
                                  {jsonError}
                                </div>
                              )}
                            </div>
                          )}
                        </Tab.Panel>

                        {/* Manual config */}
                        <Tab.Panel>{configForm}</Tab.Panel>
                      </Tab.Panels>
                    </Tab.Group>
                  ) : (
                    configForm
                  )}
                </div>
              )}

              {step === 2 && (
                <div className="space-y-4 text-sm">
                  <RotationScheduleFields
                    providerName={provider.name}
                    minInterval={minInterval}
                    intervalSeconds={intervalSeconds}
                    setIntervalSeconds={setIntervalSeconds}
                    revocationDelaySeconds={revocationDelaySeconds}
                    setRevocationDelaySeconds={setRevocationDelaySeconds}
                  />

                  <div className="space-y-3 border-t border-neutral-500/40 pt-4">
                    <div>
                      <div className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                        Outputs
                      </div>
                      <div className="text-neutral-500 text-xs">
                        Name the secret that holds each value
                      </div>
                    </div>
                    {outputFields.map((field) => (
                      <div key={field.id} className="flex items-center gap-4">
                        <div className="flex-1 font-mono text-sm text-zinc-900 dark:text-zinc-100">
                          {toUpper(field.id)}
                        </div>
                        <FaArrowRightLong className="text-neutral-500" />
                        <div className="flex-1">
                          <Input
                            className="font-mono ph-no-capture"
                            placeholder={`e.g. ${provider.keyNamePrefix || 'MY'}_API_KEY`}
                            value={keyMap.find((k) => k.id === field.id)?.keyName ?? ''}
                            setValue={(val) =>
                              setKeyMap((prev) =>
                                prev.map((k) =>
                                  k.id === field.id
                                    ? { ...k, keyName: val.replace(/ /g, '_').toUpperCase() }
                                    : k
                                )
                              )
                            }
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex items-center justify-between pt-4">
                <Button variant="secondary" type="button" onClick={prev}>
                  Back
                </Button>
                <Button
                  variant="primary"
                  type="submit"
                  disabled={!credential}
                  isLoading={checking || creating}
                >
                  {step < steps.length - 1 ? 'Next' : 'Create'}
                </Button>
              </div>
            </form>
          )}
        </div>
      )}
    </GenericDialog>
    </>
  )
})

CreateRotatingSecretDialog.displayName = 'CreateRotatingSecretDialog'
