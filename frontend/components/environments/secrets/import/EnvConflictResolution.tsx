import { Fragment, useState } from 'react'
import { Menu, RadioGroup, Transition } from '@headlessui/react'
import {
  FaArrowDown,
  FaArrowUp,
  FaChevronDown,
  FaChevronRight,
  FaCircle,
  FaDotCircle,
  FaUndo,
} from 'react-icons/fa'
import clsx from 'clsx'
import { Button } from '@/components/common/Button'
import ProgressBar from '@/components/common/ProgressBar'
import {
  ConflictSelectionMap,
  EnvConflict,
  selectFirstOccurrences,
  selectLastOccurrences,
} from '@/utils/secrets'

interface EnvConflictResolutionProps {
  conflicts: EnvConflict[]
  selections: ConflictSelectionMap
  onSelectionsChange: (selections: ConflictSelectionMap) => void
  onBack: () => void
  onContinue: () => void
}

const EnvConflictResolution = ({
  conflicts,
  selections,
  onSelectionsChange,
  onBack,
  onContinue,
}: EnvConflictResolutionProps) => {
  const [openConflictKey, setOpenConflictKey] = useState<string | null>(conflicts[0]?.key ?? null)
  const resolvedCount = conflicts.filter((conflict) => Boolean(selections[conflict.key])).length
  const remainingCount = conflicts.length - resolvedCount
  const allResolved = remainingCount === 0

  const resolveAll = (allSelections: ConflictSelectionMap) => {
    onSelectionsChange(allSelections)
    setOpenConflictKey(null)
  }

  const resetSelections = () => {
    onSelectionsChange({})
    setOpenConflictKey(conflicts[0]?.key ?? null)
  }

  const selectOccurrence = (conflictKey: string, occurrenceId: string) => {
    const nextSelections = { ...selections, [conflictKey]: occurrenceId }
    onSelectionsChange(nextSelections)

    const currentIndex = conflicts.findIndex((conflict) => conflict.key === conflictKey)
    const nextConflict = [
      ...conflicts.slice(currentIndex + 1),
      ...conflicts.slice(0, currentIndex),
    ].find((conflict) => !nextSelections[conflict.key])
    setOpenConflictKey(nextConflict?.key ?? null)
  }

  return (
    <div className="space-y-4 pt-1">
      <p className="text-sm text-neutral-500">Review duplicated keys before importing.</p>

      <div className="space-y-2">
        <div className="text-sm font-medium text-zinc-800 dark:text-zinc-200">
          {remainingCount} {remainingCount === 1 ? 'conflict' : 'conflicts'} remaining
        </div>
        <ProgressBar
          percentage={(resolvedCount / conflicts.length) * 100}
          color="bg-emerald-500"
          size="sm"
        />
        <div className="text-xs text-neutral-500">
          Resolved {resolvedCount} of {conflicts.length}
        </div>
      </div>

      <section aria-labelledby="conflicts-to-resolve-heading">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h4
            id="conflicts-to-resolve-heading"
            className="text-sm font-medium text-zinc-700 dark:text-zinc-300"
          >
            Conflicts to resolve ({conflicts.length})
          </h4>
          <Menu as="div" className="relative shrink-0">
            {({ open }) => (
              <>
                <Menu.Button as={Fragment}>
                  <Button
                    variant="secondary"
                    icon={FaChevronDown}
                    iconPosition="right"
                    classString={clsx('[&>svg]:transition-transform', open && '[&>svg]:rotate-180')}
                  >
                    Resolve all conflicts
                  </Button>
                </Menu.Button>
                <Transition
                  as="div"
                  enter="transition duration-100 ease-out"
                  enterFrom="transform scale-95 opacity-0"
                  enterTo="transform scale-100 opacity-100"
                  leave="transition duration-75 ease-in"
                  leaveFrom="transform scale-100 opacity-100"
                  leaveTo="transform scale-95 opacity-0"
                  className="absolute right-0 top-full z-20 mt-1 origin-top-right"
                >
                  <Menu.Items className="w-64 rounded-md bg-zinc-200 p-1.5 text-sm shadow-xl ring-1 ring-inset ring-neutral-500/20 focus:outline-none dark:bg-zinc-800">
                    <Menu.Item>
                      {({ active }) => (
                        <button
                          type="button"
                          onClick={() => resolveAll(selectFirstOccurrences(conflicts))}
                          className={clsx(
                            'flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-neutral-600 dark:text-neutral-300',
                            active && 'bg-zinc-100 dark:bg-zinc-700'
                          )}
                        >
                          <FaArrowUp /> Keep first occurrence for all
                        </button>
                      )}
                    </Menu.Item>
                    <Menu.Item>
                      {({ active }) => (
                        <button
                          type="button"
                          onClick={() => resolveAll(selectLastOccurrences(conflicts))}
                          className={clsx(
                            'flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-neutral-600 dark:text-neutral-300',
                            active && 'bg-zinc-100 dark:bg-zinc-700'
                          )}
                        >
                          <FaArrowDown /> Keep last occurrence for all
                        </button>
                      )}
                    </Menu.Item>
                    <Menu.Item>
                      {({ active }) => (
                        <button
                          type="button"
                          onClick={resetSelections}
                          className={clsx(
                            'flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-red-600 dark:text-red-400',
                            active && 'bg-zinc-100 dark:bg-zinc-700'
                          )}
                        >
                          <FaUndo /> Clear all conflict choices
                        </button>
                      )}
                    </Menu.Item>
                  </Menu.Items>
                </Transition>
              </>
            )}
          </Menu>
        </div>
        <div className="max-h-[48vh] space-y-2 overflow-y-auto pr-1 ph-no-capture">
          {conflicts.map((conflict) => {
            const isOpen = openConflictKey === conflict.key
            const selected = conflict.occurrences.find(
              (occurrence) => occurrence.id === selections[conflict.key]
            )

            return (
              <div
                key={conflict.key}
                className="overflow-hidden rounded-lg border border-neutral-500/30 bg-neutral-200/50 dark:bg-neutral-800/40"
              >
                <button
                  type="button"
                  className="flex w-full items-center justify-between gap-3 p-3 text-left transition ease hover:bg-neutral-500/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-500/40"
                  onClick={() => setOpenConflictKey(isOpen ? null : conflict.key)}
                  aria-expanded={isOpen}
                  aria-controls={`conflict-${conflict.key}`}
                >
                  <div className="min-w-0">
                    <div className="break-all font-mono text-xs font-medium text-zinc-800 dark:text-zinc-200">
                      {conflict.key}
                    </div>
                    <div className="text-xs text-neutral-500">
                      {selected
                        ? 'A value has been selected'
                        : `Found ${conflict.occurrences.length} times with different values`}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span
                      className={clsx(
                        'rounded-full px-2 py-1 text-xs ring-1 ring-inset',
                        selected
                          ? 'bg-emerald-400/10 text-emerald-600 ring-emerald-400/20 dark:text-emerald-400'
                          : 'bg-amber-400/10 text-amber-600 ring-amber-400/20 dark:text-amber-400'
                      )}
                    >
                      {selected ? 'Resolved' : 'Needs review'}
                    </span>
                    <FaChevronRight
                      className={clsx(
                        'text-neutral-500 transition-transform',
                        isOpen && 'rotate-90'
                      )}
                    />
                  </div>
                </button>

                {/* Closing and opening take the same time, so the dialog's height holds steady */}
                <div
                  id={`conflict-${conflict.key}`}
                  inert={!isOpen}
                  className={clsx(
                    'grid transition-[grid-template-rows] duration-200 ease-out',
                    isOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
                  )}
                >
                  <div className="min-h-0 overflow-hidden">
                    <div className="border-t border-neutral-500/20 px-3 py-2">
                      <RadioGroup
                        value={selections[conflict.key] ?? null}
                        onChange={(id: string | null) => id && selectOccurrence(conflict.key, id)}
                      >
                        <RadioGroup.Label className="mb-1 block text-xs text-neutral-500">
                          Select a value<span className="sr-only"> for {conflict.key}</span>
                        </RadioGroup.Label>
                        <div className="overflow-hidden rounded-md border border-neutral-500/30 divide-y divide-neutral-500/20">
                          {conflict.occurrences.map((occurrence) => {
                            const isSelected = selections[conflict.key] === occurrence.id

                            return (
                              <div
                                key={occurrence.id}
                                className={clsx(
                                  'flex items-center transition-colors',
                                  isSelected
                                    ? 'bg-emerald-400/10'
                                    : 'bg-neutral-100 dark:bg-neutral-900'
                                )}
                              >
                                <RadioGroup.Option value={occurrence.id} as={Fragment}>
                                  {({ active, checked }) => (
                                    <div
                                      className={clsx(
                                        'flex min-w-0 flex-1 cursor-pointer items-center gap-3 px-3 py-1.5',
                                        active && 'ring-2 ring-inset ring-emerald-500/40'
                                      )}
                                    >
                                      {checked ? (
                                        <FaDotCircle className="shrink-0 text-emerald-500" />
                                      ) : (
                                        <FaCircle className="shrink-0 text-neutral-400" />
                                      )}
                                      <div className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-xs text-zinc-700 dark:text-zinc-300">
                                        {occurrence.value || '(empty value)'}
                                      </div>
                                    </div>
                                  )}
                                </RadioGroup.Option>
                              </div>
                            )
                          })}
                        </div>
                      </RadioGroup>
                    </div>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      </section>

      <div className="flex items-center justify-between gap-2 border-t border-neutral-500/30 pt-3">
        <Button variant="secondary" onClick={onBack}>
          Back
        </Button>
        <Button
          variant={allResolved ? 'primary' : 'secondary'}
          onClick={onContinue}
          disabled={!allResolved}
        >
          {allResolved
            ? 'Continue to preview'
            : `Resolve ${remainingCount} remaining ${remainingCount === 1 ? 'conflict' : 'conflicts'}`}
        </Button>
      </div>
    </div>
  )
}

export default EnvConflictResolution
