'use client'

import { DynamicSecretType } from '@/apollo/graphql'
import { ListRow, ListRowDetail, ListRowName } from '@/components/common/GroupedList'
import { OrgSecretMeta, OrgSecrets, ViewInAppLink } from '@/components/integrations/OrgSecrets'
import { ProviderIcon } from '@/components/syncing/ProviderIcon'
import { organisationContext } from '@/contexts/organisationContext'
import {
  ManageLeasesDialog,
  ManageLeasesDialogHandle,
} from '@/ee/components/secrets/dynamic/ManageLeasesDialog'
import { GetDynamicSecrets } from '@/graphql/queries/secrets/dynamic/getDynamicSecrets.gql'
import { userHasPermission } from '@/utils/access/permissions'
import { humanReadableDurationLong } from '@/utils/time'
import { useQuery } from '@apollo/client'
import { useContext, useEffect, useRef, useState } from 'react'
import { FaBolt } from 'react-icons/fa6'

export default function DynamicSecrets() {
  const { activeOrganisation: organisation } = useContext(organisationContext)

  const canRead = userHasPermission(organisation?.role?.permissions, 'Secrets', 'read', true)

  const { data, loading } = useQuery(GetDynamicSecrets, {
    variables: { orgId: organisation?.id },
    skip: !organisation || !canRead,
    fetchPolicy: 'cache-and-network',
  })
  const secrets: DynamicSecretType[] | undefined = data?.dynamicSecrets

  // The one whose leases are open. A new object each time, so the same one can open again
  const [managed, setManaged] = useState<{ id: string } | null>(null)
  const managedSecret = managed && secrets?.find(({ id }) => id === managed.id)
  const dialogRef = useRef<ManageLeasesDialogHandle>(null)
  useEffect(() => {
    if (managed) dialogRef.current?.openModal()
  }, [managed])

  return (
    <>
      <OrgSecrets
        title="Dynamic Secrets"
        description="View and manage dynamic secrets"
        noun="dynamic secret"
        canRead={canRead}
        secrets={secrets}
        loading={loading}
        graphic={<FaBolt />}
        renderRow={(secret) => (
          <ListRow
            onOpen={() => setManaged({ id: secret.id })}
            openLabel="View and manage leases"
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
                <span className="text-xs">
                  TTL {humanReadableDurationLong(secret.defaultTtlSeconds)}
                </span>
                <span className="text-2xs leading-5 text-neutral-500">
                  Max {humanReadableDurationLong(secret.maxTtlSeconds)}
                </span>
              </>
            }
            action={<ViewInAppLink secret={secret} secretId={secret.id} />}
          />
        )}
      />
      {managedSecret && (
        <ManageLeasesDialog
          key={managedSecret.id}
          ref={dialogRef}
          secret={managedSecret}
          hideButton
        />
      )}
    </>
  )
}
