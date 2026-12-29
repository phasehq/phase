import GetCoolifyApplications from '@/graphql/queries/syncing/coolify/getApplications.gql'
import CreateNewCoolifySync from '@/graphql/mutations/syncing/coolify/CreateCoolifySync.gql'
import { useLazyQuery } from '@apollo/client'
import { FormEvent, useContext, useState } from 'react'
import { CoolifyApplicationType, ProviderCredentialsType } from '@/apollo/graphql'
import { Description, Field, Label } from '@headlessui/react'
import { toast } from 'react-toastify'
import { organisationContext } from '@/contexts/organisationContext'
import { Alert } from '@/components/common/Alert'
import { Checkbox } from '@/components/common/Checkbox'
import { ToggleSwitch } from '@/components/common/ToggleSwitch'
import { ProviderCredentialPicker } from '../ProviderCredentialPicker'
import type { SyncFormProps } from '../SyncForm'
import {
  Required,
  SYNC_LABEL,
  SyncCombobox,
  SyncCredentialBar,
  SyncFlowDivider,
  SyncFormFooter,
  SyncFormLoading,
  SyncFormSection,
  SyncSourceFields,
} from '../SyncFormParts'
import {
  FRESH_LOOKUP,
  consentNeeded,
  isUnchanged,
  storedOptions,
  SyncSettings,
  useOpenOnSettings,
  useSaveSync,
  useSyncSource,
} from '../useSyncForm'

export const CreateCoolifySync = ({ appId, closeModal, sync }: SyncFormProps) => {
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const stored = storedOptions(sync)

  const source = useSyncSource(appId, sync)
  const { save, saving } = useSaveSync({
    appId,
    sync,
    createMutation: CreateNewCoolifySync,
    closeModal,
  })

  const [getCoolifyApplications, { loading }] = useLazyQuery(GetCoolifyApplications, FRESH_LOOKUP)

  const [credential, setCredential] = useState<ProviderCredentialsType | null>(
    sync?.authentication ?? null
  )
  const [credentialsValid, setCredentialsValid] = useState(false)

  const [applications, setApplications] = useState<CoolifyApplicationType[]>([])
  const [application, setApplication] = useState<CoolifyApplicationType | null>(null)
  const [syncPreview, setSyncPreview] = useState<boolean>(stored.sync_preview ?? false)
  // Unticked when editing too: an edit that sends the sync elsewhere is agreed to again
  const [consentGiven, setConsentGiven] = useState(false)

  const checkCredentials = async () => {
    if (!credential) {
      toast.error('Please select a credential to use for this sync')
      return
    }
    const { data } = await getCoolifyApplications({ variables: { credentialId: credential.id } })
    const available: CoolifyApplicationType[] | undefined = data?.coolifyApplications
    if (!available) return

    const applicationUuid = application ? application.id : stored.application_uuid
    setApplications(available)
    setApplication(available.find((a) => a.id === applicationUuid) ?? null)
    setCredentialsValid(true)
  }

  const opening = useOpenOnSettings(sync, checkCredentials)

  const changeCredentials = () => {
    setCredentialsValid(false)
    setConsentGiven(false)
  }

  const toggleSyncPreview = () => {
    setSyncPreview(!syncPreview)
    // The consent text changes with this toggle, so ask again
    setConsentGiven(false)
  }

  const settings: SyncSettings = [
    [application?.id, stored.application_uuid],
    [syncPreview, stored.sync_preview ?? false],
  ]
  const asksConsent = consentNeeded(sync, credential, settings)

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()

    if (!credentialsValid) return checkCredentials()

    if (!credential || !source.env) {
      toast.error('Please select an environment to sync')
    } else if (!application) {
      toast.error('Please select a Coolify application')
    } else if (asksConsent && !consentGiven) {
      toast.error('Please confirm that you understand what this sync does')
    } else {
      await save(
        {
          envId: source.env.id,
          path: source.path,
          credentialId: credential.id,
          applicationUuid: application.id,
          applicationName: application.name,
          syncPreview,
        },
        settings
      )
    }
  }

  if (opening) return <SyncFormLoading />

  const unchanged = isUnchanged(sync, source, credential, settings)

  const consentPoints = [
    `Phase will delete ${syncPreview ? 'production and preview' : 'production'} variables in this Coolify application that aren't in this environment and path, including ones created in Coolify. Deleted variables can't be restored`,
    'Coolify trims leading and trailing whitespace from values and stores empty values as null',
  ]

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {!credentialsValid ? (
        <div className="space-y-2">
          <ProviderCredentialPicker
            credential={credential}
            setCredential={setCredential}
            orgId={organisation!.id}
            providerFilter="coolify"
            setDefault={!sync}
            disabled={loading}
          />
          <p className="text-xs text-neutral-500">
            The Coolify API must be enabled, and the API token needs read and write access.
          </p>
        </div>
      ) : (
        <>
          <SyncCredentialBar credential={credential} onChange={changeCredentials} />

          <SyncSourceFields appId={appId} source={source} />

          <SyncFlowDivider />

          <SyncFormSection title="Destination">
            <div className="grid gap-4 sm:grid-cols-2">
              <SyncCombobox
                label="Application"
                items={applications}
                value={application}
                onChange={setApplication}
                itemKey={(a) => a.id}
                itemLabel={(a) => a.name}
                itemDetail={(a) => a.fqdn || a.id}
              />
              <Field className="space-y-1.5">
                <Label className={SYNC_LABEL}>Sync preview deployments</Label>
                <div className="flex items-start gap-3">
                  <ToggleSwitch value={syncPreview} onToggle={toggleSyncPreview} />
                  <Description className="text-2xs text-neutral-500">
                    Also overwrite the preview copy of each variable, so pull request previews get
                    these values too.
                  </Description>
                </div>
              </Field>
            </div>
            <p className="text-xs text-neutral-500">
              Coolify doesn&apos;t redeploy on sync. New values apply on the application&apos;s next
              deployment.
            </p>
          </SyncFormSection>

          {asksConsent && (
            <Alert variant="warning" size="sm">
              <label className="flex cursor-pointer items-start gap-2">
                <span className="mt-1 shrink-0">
                  <Checkbox checked={consentGiven} onChange={setConsentGiven} size="sm" />
                </span>
                <span className="block space-y-1">
                  <span className="block">
                    I understand that:
                    <Required />
                  </span>
                  {consentPoints.map((point) => (
                    <span key={point} className="flex gap-2 pl-1">
                      <span aria-hidden>•</span>
                      {point}
                    </span>
                  ))}
                </span>
              </label>
            </Alert>
          )}
        </>
      )}

      <SyncFormFooter
        onSettings={credentialsValid}
        editing={Boolean(sync)}
        unchanged={unchanged}
        loading={loading || saving}
      />
    </form>
  )
}
