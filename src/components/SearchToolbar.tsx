import { Search, SlidersHorizontal, UserRound, X } from 'lucide-react'
import type { SearchFilters } from '../types/cv'

interface SearchToolbarProps {
  filters: SearchFilters
  onChange: (patch: Partial<SearchFilters>) => void
}

export function SearchToolbar({ filters, onChange }: SearchToolbarProps) {
  const hasActiveFilters = Boolean(filters.query || filters.name || filters.skill)

  return (
    <div className="glass-panel p-6 shadow-panel border-none animate-fade-in">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-brand-50 text-brand-600" aria-hidden="true">
            <Search className="h-5 w-5" />
          </div>
          <div>
            <h3 className="text-lg font-bold text-slate-900">Search Workspace</h3>
            <p className="text-xs font-semibold text-slate-500 uppercase tracking-wider">
              Filter by keyword, name, or skill
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {filters.query && (
            <div
              role="status"
              className="inline-flex items-center gap-2 rounded-full bg-emerald-50 px-3.5 py-1.5 text-xs font-bold text-emerald-700 ring-1 ring-inset ring-emerald-600/15 shadow-sm"
              title="Matches concepts & synonyms database-natively with zero API cost"
            >
              <span className="relative flex h-2 w-2 shrink-0" aria-hidden="true">
                <span className="motion-safe:animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
              </span>
              <span>Smart FTS Active</span>
            </div>
          )}
          {hasActiveFilters && (
            <button
              type="button"
              onClick={() => onChange({ query: '', name: '', skill: '', page: 1 })}
              className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-600 transition hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/30"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              Clear filters
            </button>
          )}
        </div>
      </div>

      <div className="mt-6 grid gap-4 lg:grid-cols-[1.5fr_1fr_1fr]">
        <div className="relative group">
          <Search className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 transition-colors group-focus-within:text-brand-500" aria-hidden="true" />
          <input
            aria-label="Search within CV text"
            className="field pl-11"
            placeholder="Search within CV text..."
            value={filters.query}
            onChange={(event) =>
              onChange({
                query: event.target.value,
                page: 1,
              })
            }
          />
        </div>
        <div className="relative group">
          <UserRound className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 transition-colors group-focus-within:text-brand-500" aria-hidden="true" />
          <input
            aria-label="Filter by candidate name"
            className="field pl-11"
            placeholder="Candidate name"
            value={filters.name}
            onChange={(event) =>
              onChange({
                name: event.target.value,
                page: 1,
              })
            }
          />
        </div>
        <div className="relative group">
          <SlidersHorizontal className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 transition-colors group-focus-within:text-brand-500" aria-hidden="true" />
          <input
            aria-label="Filter by skill tag"
            className="field pl-11"
            placeholder="Skill tag (e.g. React)"
            value={filters.skill}
            onChange={(event) =>
              onChange({
                skill: event.target.value,
                page: 1,
              })
            }
          />
        </div>
      </div>
    </div>
  )
}
