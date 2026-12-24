import clsx from 'clsx'
import React, { useEffect, useState, forwardRef } from 'react'
import { FaEyeSlash, FaEye, FaLock } from 'react-icons/fa'

interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  value: string
  setValue: (value: string) => void
  label?: string
  placeholder?: string
  secret?: boolean
  /** A stored value that is never shown: nothing to reveal until a new one is typed. */
  sealed?: boolean
  labelClassName?: string
}

// Use forwardRef to allow refs to be passed to the component
export const Input = forwardRef<HTMLInputElement, InputProps>((props, ref) => {
  const { value, setValue, label, secret, sealed, labelClassName, ...restProps } = props

  const [showValue, setShowValue] = useState<boolean>(false)
  const nothingToReveal = !!sealed && !value

  useEffect(() => {
    if (nothingToReveal) setShowValue(false)
  }, [nothingToReveal])

  return (
    <div className="space-y-2 w-full">
      {label && (
        <label
          className={clsx('block text-neutral-500 text-xs mb-2', labelClassName)}
          htmlFor={restProps.id}
        >
          {label}
          {restProps.required && <span className="text-red-500 ml-1">*</span>}
        </label>
      )}
      <div className="flex justify-between w-full bg-zinc-100 dark:bg-zinc-800 ring-1 ring-inset ring-neutral-500/40  focus-within:ring-1 focus-within:ring-inset focus-within:ring-emerald-500 rounded-md p-px">
        <input
          {...restProps}
          ref={ref}
          type={showValue || !secret ? restProps.type || 'text' : 'password'}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className={clsx(
            'custom w-full text-zinc-800 dark:text-white bg-zinc-100 dark:bg-zinc-800 rounded-md',
            secret ? 'ph-no-capture' : '',
            restProps.readOnly || restProps.disabled ? 'opacity-60 cursor-not-allowed' : '',
            restProps.className
          )}
        />
        {secret && nothingToReveal && (
          <span
            role="img"
            aria-label="Sealed value"
            title="Sealed. Phase never shows this value. Type a new one to replace it."
            className="flex cursor-not-allowed items-center px-3 text-neutral-500"
          >
            <FaLock aria-hidden="true" />
          </span>
        )}
        {secret && !nothingToReveal && (
          <button
            className="bg-zinc-100 dark:bg-zinc-800 px-3 text-neutral-500 rounded-md"
            type="button"
            onClick={() => setShowValue(!showValue)}
            tabIndex={-1}
          >
            {showValue ? <FaEyeSlash /> : <FaEye />}
          </button>
        )}
      </div>
    </div>
  )
})

// Provide a display name for better debugging in React DevTools
Input.displayName = 'Input'
