import type { ReactNode } from 'react'
import { FileSearch } from 'lucide-react'

export function EmptyState({
  title,
  description,
  icon,
  action,
}: {
  title: string
  description: string
  icon?: ReactNode
  action?: ReactNode
}) {
  return (
    <div className="glass-panel flex min-h-72 flex-col items-center justify-center px-6 py-10 text-center">
      <div className="rounded-3xl bg-brand-50 p-4 text-brand-700" aria-hidden="true">
        {icon ?? <FileSearch className="h-8 w-8" />}
      </div>
      <h3 className="mt-5 font-display text-2xl font-bold text-slate-900">{title}</h3>
      <p className="mt-2 max-w-md text-sm text-slate-600">{description}</p>
      {action && <div className="mt-6">{action}</div>}
    </div>
  )
}
