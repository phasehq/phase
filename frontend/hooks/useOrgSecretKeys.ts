import { useApolloClient } from '@apollo/client'
import { useContext, useEffect, useRef, useState } from 'react'
import { OrganisationKeyring, unwrapEnvSecretsForUser } from '@/utils/crypto'
import { decryptAsymmetric } from '@/utils/crypto/general'
import GetOrgSecretKeys from '@/graphql/queries/secrets/getOrgSecretKeys.gql'
import { KeyringContext } from '@/contexts/keyringContext'
import { organisationContext } from '@/contexts/organisationContext'
import { OrgApp, secretIdKey } from '@/utils/secretReferences'

// The pass decrypts every key name in the org on the main thread: it hands the thread back
// this often, so the page keeps painting and taking input meanwhile
const SLICE_MS = 12

// Decrypted once per query result. The editor mounts again for every app, and Apollo hands back
// the same result object until the query is fetched again. Held by the keyring: gone when it locks
const decryptedResults = new WeakMap<OrganisationKeyring, WeakMap<object, OrgApp[]>>()

/**
 * Fetches and decrypts all secret keys across all apps in the org.
 * Returns structured data for cross-app reference autocomplete and validation.
 * Caches the result so decryption only happens once per session.
 */
export function useOrgSecretKeys(): {
  orgApps: OrgApp[]
  loading: boolean
  /** The apps have been read: until then, and if the read fails, there is nothing to tell */
  known: boolean
} {
  const client = useApolloClient()
  const { keyring } = useContext(KeyringContext)
  const { activeOrganisation: organisation } = useContext(organisationContext)
  const cacheRef = useRef<OrgApp[] | null>(null)
  const [orgApps, setOrgApps] = useState<OrgApp[]>([])
  const [loading, setLoading] = useState(false)
  const [known, setKnown] = useState(false)

  useEffect(() => {
    if (!organisation?.id || !keyring) return

    let cancelled = false

    const fetchAndDecrypt = async () => {
      if (cacheRef.current) {
        setOrgApps(cacheRef.current)
        setKnown(true)
        return
      }

      setLoading(true)
      const apps: OrgApp[] = []
      let read = false

      let sliceStart = performance.now()
      const breathe = async () => {
        if (performance.now() - sliceStart < SLICE_MS) return
        await new Promise((resolve) => setTimeout(resolve, 0))
        sliceStart = performance.now()
      }

      try {
        const { data } = await client.query({
          query: GetOrgSecretKeys,
          variables: { organisationId: organisation.id },
          fetchPolicy: 'cache-first',
        })

        const decrypted = decryptedResults.get(keyring)?.get(data)
        if (decrypted) {
          if (cancelled) return
          cacheRef.current = decrypted
          setOrgApps(decrypted)
          setKnown(true)
          setLoading(false)
          return
        }

        for (const app of data.apps ?? []) {
          const envNames: string[] = []
          const envIds: Record<string, string> = {}
          const envSecretKeys: Record<string, string[]> = {}
          const envRootKeysMap: Record<string, Set<string>> = {}
          const folderKeysMap: Record<string, Set<string>> = {}
          const envFolderKeysMap: Record<string, Record<string, Set<string>>> = {}
          const secretIdLookupMap: Record<string, string> = {}

          for (const env of app.environments ?? []) {
            envNames.push(env.name)
            envIds[env.name.toLowerCase()] = env.id

            try {
              const { publicKey, privateKey } = await unwrapEnvSecretsForUser(
                env.wrappedSeed,
                env.wrappedSalt,
                keyring
              )

              const keys: string[] = []
              for (const secret of env.secrets ?? []) {
                await breathe()
                if (cancelled) return
                try {
                  const decryptedKey = await decryptAsymmetric(
                    secret.key,
                    privateKey,
                    publicKey
                  )
                  keys.push(decryptedKey)

                  // Map secret to its ID for navigation URLs
                  secretIdLookupMap[secretIdKey(env.name, secret.path || '/', decryptedKey)] = secret.id

                  // Group by folder path for folder-qualified references. The path keeps its
                  // case: a reference resolves only if it spells the folder as it is stored
                  const secretPath = (secret.path || '/').replace(/^\/+/, '').replace(/\/+$/, '')
                  if (secretPath) {
                    if (!folderKeysMap[secretPath]) {
                      folderKeysMap[secretPath] = new Set()
                    }
                    folderKeysMap[secretPath].add(decryptedKey)

                    // Also track per-env folder keys
                    const envKey = env.name.toLowerCase()
                    if (!envFolderKeysMap[envKey]) envFolderKeysMap[envKey] = {}
                    if (!envFolderKeysMap[envKey][secretPath]) {
                      envFolderKeysMap[envKey][secretPath] = new Set()
                    }
                    envFolderKeysMap[envKey][secretPath].add(decryptedKey)
                  } else {
                    // Root-level key
                    const envKey = env.name.toLowerCase()
                    if (!envRootKeysMap[envKey]) {
                      envRootKeysMap[envKey] = new Set()
                    }
                    envRootKeysMap[envKey].add(decryptedKey)
                  }
                } catch {
                  // Skip secrets we can't decrypt (no access)
                }
              }

              envSecretKeys[env.name.toLowerCase()] = keys
            } catch {
              // No decrypt access — leave undefined so validation can distinguish
              // "no visibility" (skip) from "empty env" (strict check)
            }
          }

          const folderKeys: Record<string, string[]> = {}
          for (const [path, keySet] of Object.entries(folderKeysMap)) {
            folderKeys[path] = [...keySet]
          }

          const envRootKeys: Record<string, string[]> = {}
          for (const [envKey, keySet] of Object.entries(envRootKeysMap)) {
            envRootKeys[envKey] = [...keySet]
          }

          const envFolderKeys: Record<string, Record<string, string[]>> = {}
          for (const [envName, folders] of Object.entries(envFolderKeysMap)) {
            envFolderKeys[envName] = {}
            for (const [path, keySet] of Object.entries(folders)) {
              envFolderKeys[envName][path] = [...keySet]
            }
          }

          apps.push({ id: app.id, name: app.name, envNames, envIds, envSecretKeys, envRootKeys, folderKeys, envFolderKeys, secretIdLookup: secretIdLookupMap })
        }
        read = true
        if (!decryptedResults.has(keyring)) decryptedResults.set(keyring, new WeakMap())
        decryptedResults.get(keyring)!.set(data, apps)
      } catch (error) {
        console.error('Failed to fetch org secret keys for reference autocomplete', error)
      }

      if (cancelled) return
      if (read) cacheRef.current = apps
      setOrgApps(apps)
      setKnown(read)
      setLoading(false)
    }

    fetchAndDecrypt()

    return () => {
      cancelled = true
    }
  }, [organisation?.id, keyring, client])

  return { orgApps, loading, known }
}
