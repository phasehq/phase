'use client'

import { ApiRotatingSecretHealthChoices, RotatingSecretType } from '@/apollo/graphql'
import { ListRow, ListRowDetail, ListRowName } from '@/components/common/GroupedList'
import { OrgSecretLocation, OrgSecretMeta, OrgSecrets } from '@/components/integrations/OrgSecrets'
import { ProviderIcon } from '@/components/syncing/ProviderIcon'
import { organisationContext } from '@/contexts/organisationContext'
import { ManageRotatingSecretDialog } from '@/ee/components/secrets/rotation/ManageRotatingSecretDialog'
import { RotationStatusBadge } from '@/ee/components/secrets/rotation/RotationStatusBadge'
import { useRotationStatus } from '@/ee/components/secrets/rotation/useRotationStatus'
import { GetOrganisationRotatingSecrets } from '@/graphql/queries/secrets/rotation/getOrgRotatingSecrets.gql'
import { userHasPermission } from '@/utils/access/permissions'
import { humanReadableDurationLong } from '@/utils/time'
import { useQuery } from '@apollo/client'
import clsx from 'clsx'
import { useContext, useEffect, useRef, useState } from 'react'
import { FaArrowsRotate } from 'react-icons/fa6'

const Health = ApiRotatingSecretHealthChoices

/** What needs saying about a set of them, worst first. A failed one is also paused */
const rotationsDetail = (secrets: RotatingSecretType[]) => {
  const failed = secrets.filter(({ health }) => health === Health.Failed).length
  const degraded = secrets.filter(({ health }) => health === Health.Degraded).length
  const paused = secrets.filter(
    ({ health, isActive }) => !isActive && health === Health.Healthy
  ).length
  return [
    failed > 0 && `${failed} failed`,
    degraded > 0 && `${degraded} degraded`,
    paused > 0 && `${paused} paused`,
  ]
    .filter(Boolean)
    .join(' · ')
}

const RotatingSecretRow = ({
  secret,
  onOpen,
}: {
  secret: RotatingSecretType
  onOpen: () => void
}) => {
  const status = useRotationStatus(secret)

  return (
    <ListRow
      onOpen={onOpen}
      openLabel="Manage rotating secret"
      dimmed={!secret.isActive && secret.health === Health.Healthy}
      icon={<ProviderIcon providerId={secret.provider} />}
      title={
        <>
          <ListRowName>{secret.name}</ListRowName>
          {secret.description && (
            <ListRowDetail>
              <span className="text-xs text-neutral-500">{secret.description}</span>
            </ListRowDetail>
          )}
        </>
      }
      meta={<OrgSecretMeta secret={secret} />}
      aside={
        <>
          <span className="flex items-center gap-1.5 text-xs">
            <RotationStatusBadge
              health={secret.health}
              isActive={secret.isActive}
              showLabel={!status}
            />
            {status && <span className={clsx(status.tone)}>{status.label}</span>}
          </span>
          <span className="text-2xs leading-5 text-neutral-500">
            Every {humanReadableDurationLong(secret.rotationIntervalSeconds)}
          </span>
        </>
      }
    />
  )
}

export default function RotatingSecrets() {
  const { activeOrganisation: organisation } = useContext(organisationContext)

  const canRead = userHasPermission(
    organisation?.role?.permissions,
    'RotatingSecrets',
    'read',
    true
  )

  const { data, loading } = useQuery(GetOrganisationRotatingSecrets, {
    variables: { orgId: organisation?.id },
    skip: !organisation || !canRead,
    fetchPolicy: 'cache-and-network',
    pollInterval: 30_000,
  })
  const secrets: RotatingSecretType[] | undefined = data?.rotatingSecrets

  // The one being managed. A new object each time, so the same one can open again
  const [managed, setManaged] = useState<{ id: string } | null>(null)
  // Its dialog fetches the credentials and events, which the list leaves out
  const managedSecret = managed && secrets?.find(({ id }) => id === managed.id)
  const dialogRef = useRef<{ openModal: () => void; closeModal: () => void }>(null)
  useEffect(() => {
    if (managed) dialogRef.current?.openModal()
  }, [managed])

  return (
    <>
      <OrgSecrets
        title="Rotating Secrets"
        description="View and manage rotating secrets"
        noun="rotating secret"
        canRead={canRead}
        secrets={secrets}
        loading={loading}
        detailOf={rotationsDetail}
        graphic={<FaArrowsRotate />}
        renderRow={(secret) => (
          <RotatingSecretRow secret={secret} onOpen={() => setManaged({ id: secret.id })} />
        )}
      />
      {managedSecret && (
        <ManageRotatingSecretDialog
          key={managedSecret.id}
          ref={dialogRef}
          rotatingSecret={managedSecret}
          refetchQueries={['GetRotatingSecrets', 'GetOrganisationRotatingSecrets']}
          location={<OrgSecretLocation secret={managedSecret} />}
        />
      )}
    </>
  )
}
