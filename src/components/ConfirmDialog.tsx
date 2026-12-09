import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, Coins, Info, X } from 'lucide-react'

export interface ConfirmDialogProps {
  isOpen: boolean
  title: string
  description: string
  confirmLabel?: string
  cancelLabel?: string
  tone?: 'danger' | 'warning' | 'brand'
  hideCancel?: boolean
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmDialog({
  isOpen,
  title,
  description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'brand',
  hideCancel = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const onCancelRef = useRef(onCancel)

  useEffect(() => {
    onCancelRef.current = onCancel
  }, [onCancel])

  useEffect(() => {
    if (!isOpen) return
    previousFocusRef.current = document.activeElement as HTMLElement | null
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const focusTimer = requestAnimationFrame(() => {
      confirmBtnRef.current?.focus()
    })

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCancelRef.current()
      }
    }
    window.addEventListener('keydown', handleKeyDown)

    return () => {
      cancelAnimationFrame(focusTimer)
      window.removeEventListener('keydown', handleKeyDown)
      document.body.style.overflow = prevOverflow
      previousFocusRef.current?.focus?.()
    }
  }, [isOpen])

  if (!isOpen) return null

  const icon =
    tone === 'danger' ? (
      <AlertTriangle className="h-5 w-5 text-rose-600" aria-hidden="true" />
    ) : tone === 'warning' ? (
      <Coins className="h-5 w-5 text-amber-600" aria-hidden="true" />
    ) : (
      <Info className="h-5 w-5 text-brand-600" aria-hidden="true" />
    )

  const iconBg =
    tone === 'danger'
      ? 'bg-rose-50 ring-rose-200/70'
      : tone === 'warning'
        ? 'bg-amber-50 ring-amber-200/70'
        : 'bg-brand-50 ring-brand-200/70'

  const confirmBtnClass =
    tone === 'danger'
      ? 'inline-flex items-center justify-center rounded-2xl bg-rose-600 px-5 py-2.5 text-sm font-bold text-white shadow-lg shadow-rose-600/20 transition hover:bg-rose-700 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-rose-500/25'
      : tone === 'warning'
        ? 'inline-flex items-center justify-center rounded-2xl bg-amber-500 px-5 py-2.5 text-sm font-bold text-white shadow-lg shadow-amber-500/20 transition hover:bg-amber-600 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-500/25'
        : 'btn-primary px-5 py-2.5'

  return createPortal(
    <div
      className="fixed inset-0 z-[55] flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-sm animate-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-desc"
        className="relative w-full max-w-md rounded-3xl border border-white/60 bg-white p-6 shadow-2xl animate-scale-in sm:p-7"
      >
        <button
          type="button"
          onClick={onCancel}
          className="absolute right-4 top-4 rounded-xl p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/30"
          aria-label="Close dialog"
        >
          <X className="h-4 w-4" />
        </button>

        <div className="flex items-start gap-4 pr-6">
          <div className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl ring-1 ring-inset ${iconBg}`}>
            {icon}
          </div>
          <div>
            <h3 id="confirm-dialog-title" className="font-display text-lg font-bold text-slate-900">
              {title}
            </h3>
            <p id="confirm-dialog-desc" className="mt-2 whitespace-pre-line text-sm leading-relaxed text-slate-600">
              {description}
            </p>
          </div>
        </div>

        <div className="mt-6 flex items-center justify-end gap-3">
          {!hideCancel && (
            <button type="button" onClick={onCancel} className="btn-secondary px-4 py-2.5 text-sm">
              {cancelLabel}
            </button>
          )}
          <button ref={confirmBtnRef} type="button" onClick={onConfirm} className={confirmBtnClass}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
