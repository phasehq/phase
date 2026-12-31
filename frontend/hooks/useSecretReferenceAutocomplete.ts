import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { SecretReferenceContext } from '@/contexts/secretReferenceContext'
import {
  ActiveReferenceToken,
  ReferenceContext,
  ReferenceOrigin,
  ReferenceSuggestion,
  getActiveReferenceToken,
  computeSuggestions,
  buildInsertionText,
  getSuggestionUrl,
} from '@/utils/secretReferences'
import { normalizeKeyName, suggestKeyNames } from '@/utils/secretKeySuggestions'

type AutocompleteField = HTMLTextAreaElement | HTMLInputElement

/** What a field completes: where the text being completed is, what to offer, how to insert it */
type SuggestionSource<Token> = {
  /** The text being completed at the cursor, or null when there is nothing to complete */
  tokenAt: (value: string, cursorPos: number) => Token | null
  suggest: (
    token: Token,
    context: ReferenceContext,
    origin: ReferenceOrigin
  ) => ReferenceSuggestion[]
  insert: (
    suggestion: ReferenceSuggestion,
    token: Token,
    value: string
  ) => { newValue: string; newCursorPos: number }
  /** Where Ctrl+Enter opens a suggestion, if anywhere */
  urlOf?: (
    suggestion: ReferenceSuggestion,
    token: Token,
    context: ReferenceContext,
    origin: ReferenceOrigin
  ) => string | null
  /** Typing alone opens the list: focus and cursor moves leave it closed */
  onTypingOnly?: boolean
}

const referenceSource: SuggestionSource<ActiveReferenceToken> = {
  tokenAt: getActiveReferenceToken,
  suggest: computeSuggestions,
  insert: buildInsertionText,
  urlOf: getSuggestionUrl,
}

// A key input holds one name: all of it is completed, and a pick replaces it
const keyNameSource: SuggestionSource<string> = {
  tokenAt: (value) => (value === '' ? null : value),
  suggest: (typed, context, origin) => {
    const index = context.keyNames?.() ?? []
    if (index.length === 0) return []
    return suggestKeyNames(index, typed, context.takenKeysAt?.(origin.path ?? '/'))
  },
  insert: (suggestion) => {
    const newValue = normalizeKeyName(suggestion.insertText)
    return { newValue, newCursorPos: newValue.length }
  },
  onTypingOnly: true,
}

interface UseSuggestionsOptions<Token> {
  source: SuggestionSource<Token>
  value: string
  enabled: boolean
  fieldRef: React.RefObject<AutocompleteField | null>
  onChange: (newValue: string) => void
  origin: ReferenceOrigin
}

function useSuggestions<Token>({
  source,
  value,
  enabled,
  fieldRef,
  onChange,
  origin,
}: UseSuggestionsOptions<Token>) {
  const context = useContext(SecretReferenceContext)
  const [isOpen, setIsOpen] = useState(false)
  const [suggestions, setSuggestions] = useState<ReferenceSuggestion[]>([])
  const [activeIndex, setActiveIndex] = useState(0)
  const isFocusedRef = useRef(false)

  // Store pending cursor position to set after React renders the new value
  const pendingCursorPos = useRef<number | null>(null)

  // Use a ref for context so the rAF callback always reads the latest
  const contextRef = useRef<ReferenceContext>(context)
  contextRef.current = context

  const originRef = useRef<ReferenceOrigin>(origin)
  originRef.current = origin

  const updateSuggestions = useCallback(() => {
    if (!enabled || !isFocusedRef.current) {
      setIsOpen(false)
      return
    }

    const field = fieldRef.current
    if (!field) {
      setIsOpen(false)
      return
    }

    const token = source.tokenAt(value, field.selectionStart ?? value.length)

    if (token === null) {
      setIsOpen(false)
      return
    }

    const newSuggestions = source.suggest(token, contextRef.current, originRef.current)

    if (newSuggestions.length === 0) {
      setIsOpen(false)
      return
    }

    setSuggestions(newSuggestions)
    setActiveIndex(0)
    setIsOpen(true)
  }, [source, value, enabled, fieldRef])

  // The rAF after a change runs once the new value has rendered
  const updateSuggestionsRef = useRef(updateSuggestions)
  updateSuggestionsRef.current = updateSuggestions

  // Re-compute suggestions when context data changes (e.g., orgApps loads asynchronously)
  useEffect(() => {
    if (isOpen) {
      updateSuggestions()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [context])

  const acceptSuggestion = useCallback(
    (index: number) => {
      const suggestion = suggestions[index]
      if (!suggestion) return

      const field = fieldRef.current
      if (!field) return

      const token = source.tokenAt(value, field.selectionStart ?? value.length)
      if (token === null) return

      const { newValue, newCursorPos } = source.insert(suggestion, token, value)
      onChange(newValue)
      pendingCursorPos.current = newCursorPos

      // A suggestion that doesn't close the reference keeps the dropdown open: the effect
      // below recalculates once the new value and cursor are in place
      if (suggestion.closesReference) setIsOpen(false)
    },
    [source, suggestions, fieldRef, value, onChange]
  )

  // Set cursor position after value updates
  useEffect(() => {
    if (pendingCursorPos.current !== null) {
      const pos = pendingCursorPos.current
      pendingCursorPos.current = null

      requestAnimationFrame(() => {
        const field = fieldRef.current
        if (field) {
          field.selectionStart = pos
          field.selectionEnd = pos
          field.focus()
        }
      })
    }
  }, [value, fieldRef])

  const navigateToSuggestion = useCallback(
    (index: number) => {
      const suggestion = suggestions[index]
      if (!suggestion || !source.urlOf) return

      const field = fieldRef.current
      if (!field) return

      const token = source.tokenAt(value, field.selectionStart ?? value.length)
      if (token === null) return

      const url = source.urlOf(suggestion, token, contextRef.current, originRef.current)
      if (url) {
        window.open(url, '_blank')
      }
    },
    [source, suggestions, fieldRef, value]
  )

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<AutocompleteField>) => {
      if (!isOpen) return

      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault()
          setActiveIndex((prev) => (prev + 1) % suggestions.length)
          break

        case 'ArrowUp':
          e.preventDefault()
          setActiveIndex((prev) => (prev - 1 + suggestions.length) % suggestions.length)
          break

        case 'Enter':
        case 'Tab':
          e.preventDefault()
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && source.urlOf) {
            navigateToSuggestion(activeIndex)
          } else {
            acceptSuggestion(activeIndex)
          }
          break

        case 'Escape':
          setIsOpen(false)
          break
      }
    },
    [source, isOpen, suggestions.length, activeIndex, acceptSuggestion, navigateToSuggestion]
  )

  // Called when cursor position changes (click, arrow keys when dropdown is closed)
  const handleSelect = useCallback(() => {
    if (!source.onTypingOnly) updateSuggestions()
  }, [source, updateSuggestions])

  // Called after value changes
  const handleChange = useCallback(() => {
    requestAnimationFrame(() => {
      updateSuggestionsRef.current()
    })
  }, [])

  const handleBlur = useCallback(() => {
    isFocusedRef.current = false
    setIsOpen(false)
  }, [])

  const handleFocus = useCallback(() => {
    isFocusedRef.current = true
    if (source.onTypingOnly) return
    // Re-evaluate suggestions when the field regains focus
    requestAnimationFrame(() => {
      updateSuggestionsRef.current()
    })
  }, [source])

  const close = useCallback(() => {
    setIsOpen(false)
  }, [])

  return {
    isOpen,
    suggestions,
    activeIndex,
    handleKeyDown,
    handleSelect,
    handleChange,
    handleBlur,
    handleFocus,
    acceptSuggestion,
    navigateToSuggestion,
    close,
  }
}

interface UseSecretReferenceAutocompleteOptions {
  value: string
  isRevealed: boolean
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  onChange: (newValue: string) => void
  currentSecretKey?: string
  /** The env and folder of the value: a local reference resolves there */
  envId?: string
  path?: string
}

/** `${…}` reference suggestions for a value field */
export function useSecretReferenceAutocomplete({
  value,
  isRevealed,
  textareaRef,
  onChange,
  currentSecretKey,
  envId,
  path,
}: UseSecretReferenceAutocompleteOptions) {
  return useSuggestions({
    source: referenceSource,
    value,
    enabled: isRevealed,
    fieldRef: textareaRef,
    onChange,
    origin: { key: currentSecretKey, envId, path },
  })
}

interface UseSecretKeyAutocompleteOptions {
  value: string
  enabled: boolean
  inputRef: React.RefObject<HTMLInputElement | null>
  onChange: (newKey: string) => void
  /** The folder the key is in: names already there are not offered */
  path?: string
}

/** Key-name suggestions for a key input, from the names the org's other apps use */
export function useSecretKeyAutocomplete({
  value,
  enabled,
  inputRef,
  onChange,
  path,
}: UseSecretKeyAutocompleteOptions) {
  return useSuggestions({
    source: keyNameSource,
    value,
    enabled,
    fieldRef: inputRef,
    onChange,
    origin: { key: value, path },
  })
}
