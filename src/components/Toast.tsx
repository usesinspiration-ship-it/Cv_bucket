import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

export type ToastType = 'success' | 'error' | 'info'

interface ToastProps {
  message: string | null
  type: ToastType
  onClose: () => void
  duration?: number
}

export function Toast({ message, type, onClose, duration = 5000 }: ToastProps) {
  const [isVisible, setIsVisible] = useState(false)
  const [isPaused, setIsPaused] = useState(false)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }

    if (!message) {
      const resetFrame = requestAnimationFrame(() => {
        setIsVisible(false)
        setIsPaused(false)
      })
      return () => cancelAnimationFrame(resetFrame)
    }

    const frameId = requestAnimationFrame(() => {
      setIsVisible(true)
    })

    if (isPaused) {
      return () => cancelAnimationFrame(frameId)
    }

    const timer = setTimeout(() => {
      setIsVisible(false)
      closeTimerRef.current = setTimeout(onClose, 300) // Wait for exit animation
    }, duration)

    return () => {
      cancelAnimationFrame(frameId)
      clearTimeout(timer)
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
    }
  }, [message, duration, isPaused, onClose])

  if (!message && !isVisible) return null

  const icons = {
    success: <CheckCircle2 className="h-5 w-5 text-emerald-500" />,
    error: <AlertCircle className="h-5 w-5 text-rose-500" />,
    info: <Info className="h-5 w-5 text-brand-500" />,
  }

  const styles = {
    success: 'border-emerald-100 bg-emerald-50/90 text-emerald-900 shadow-emerald-500/10',
    error: 'border-rose-100 bg-rose-50/90 text-rose-900 shadow-rose-500/10',
    info: 'border-brand-100 bg-brand-50/90 text-brand-900 shadow-brand-500/10',
  }

  return (
    <div
      role={type === 'error' ? 'alert' : 'status'}
      aria-live={type === 'error' ? 'assertive' : 'polite'}
      onMouseEnter={() => setIsPaused(true)}
      onMouseLeave={() => setIsPaused(false)}
      onFocus={() => setIsPaused(true)}
      onBlur={() => setIsPaused(false)}
      className={`fixed bottom-6 left-1/2 z-[60] flex w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 transform items-center gap-3 rounded-2xl border p-4 backdrop-blur-md shadow-2xl transition-all duration-300 ease-out motion-reduce:transition-none sm:min-w-[320px] ${
        isVisible ? 'translate-y-0 opacity-100 scale-100' : 'translate-y-12 opacity-0 scale-95 pointer-events-none'
      } ${styles[type]}`}
    >
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white shadow-sm" aria-hidden="true">
        {icons[type]}
      </div>
      <div className="flex-1 pr-2">
        <p className="text-xs font-extrabold uppercase tracking-widest opacity-60 mb-0.5">{type}</p>
        <p className="text-sm font-bold leading-tight">{message}</p>
      </div>
      <button
        type="button"
        aria-label="Dismiss notification"
        onClick={() => {
          setIsVisible(false)
          if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
          closeTimerRef.current = setTimeout(onClose, 300)
        }}
        className="rounded-lg p-1.5 opacity-60 hover:bg-black/5 hover:opacity-100 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500/40"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  )
}
