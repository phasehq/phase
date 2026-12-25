import { useState } from 'react'
import {
  ConflictSelectionMap,
  EnvConflict,
  groupEnvConflicts,
  parseEnvEntries,
} from '@/utils/secrets'

/** Keys a .env file repeats with different values, and the occurrence chosen for each */
export const useEnvImportConflicts = () => {
  const [isResolving, setIsResolving] = useState(false)
  const [conflicts, setConflicts] = useState<EnvConflict[]>([])
  const [selections, setSelections] = useState<ConflictSelectionMap>({})

  /** Starts resolving if the file has conflicts; false means it can be imported as it is */
  const findConflicts = (envFileString: string): boolean => {
    const found = groupEnvConflicts(parseEnvEntries(envFileString)).filter(
      (conflict) => conflict.hasDifferentValues
    )

    setConflicts(found)
    setSelections({})
    setIsResolving(found.length > 0)
    return found.length > 0
  }

  const reset = () => {
    setIsResolving(false)
    setConflicts([])
    setSelections({})
  }

  return { isResolving, conflicts, selections, setSelections, findConflicts, reset }
}
