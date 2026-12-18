'use client'

import { animate } from 'framer-motion'
import { useEffect, useRef } from 'react'

interface CountProps {
  to: number
  from?: number
  /** Seconds. */
  duration?: number
  className?: string
}

/** Animates a number from `from` to `to`, rounded and localized. */
export const Count = ({ to, from = 0, duration = 1, className }: CountProps) => {
  const ref = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    const controls = animate(from, to, {
      duration,
      onUpdate(value) {
        if (ref.current) ref.current.textContent = Math.round(value).toLocaleString()
      },
    })
    return () => controls.stop()
  }, [from, to, duration])

  return <span ref={ref} className={className} />
}
