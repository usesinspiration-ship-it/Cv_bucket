import { useState } from 'react'
import { Coins, Plus } from 'lucide-react'
import { useAuth } from '../hooks/useAuth'
import { TopUpModal } from './TopUpModal'

export function CoinBadge() {
  const { profile } = useAuth()
  const [modalOpen, setModalOpen] = useState(false)

  const credits = typeof profile?.credits === 'number' ? profile.credits : null

  return (
    <>
      <button
        type="button"
        onClick={() => setModalOpen(true)}
        className="group flex items-center gap-2 rounded-2xl border border-amber-200/80 bg-gradient-to-r from-amber-50 to-orange-50/80 p-1 pl-3 shadow-sm transition-all hover:border-amber-300 hover:shadow focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-500/20"
        title="Click to view wallet & top up coins"
        aria-label={
          credits !== null
            ? `Wallet balance: ${credits.toLocaleString()} coins. Open top-up modal`
            : 'Open wallet and top-up modal'
        }
      >
        <span className="flex items-center gap-1.5 text-xs font-extrabold text-amber-900">
          <Coins className="h-4 w-4 text-amber-600 motion-safe:animate-pulse" aria-hidden="true" />
          <span>{credits !== null ? credits.toLocaleString() : '—'}</span>
          <span className="hidden sm:inline font-bold text-amber-800/80">Coins</span>
        </span>

        <span
          className="flex h-7 w-7 items-center justify-center rounded-xl bg-amber-500 text-white shadow-sm transition-all group-hover:bg-amber-600 group-active:scale-95"
          aria-hidden="true"
        >
          <Plus className="h-3.5 w-3.5 stroke-[2.5]" />
        </span>
      </button>

      <TopUpModal isOpen={modalOpen} onClose={() => setModalOpen(false)} />
    </>
  )
}
