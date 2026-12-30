/** Where a Vault sync puts its secrets, whether or not the engine is written with a slash after it */
export const vaultSecretsPath = (engine: string, path: string) =>
  `${engine.trim().replace(/\/+$/, '')}/data/${path.trim().replace(/^\/+/, '')}`
