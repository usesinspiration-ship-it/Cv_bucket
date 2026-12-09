import type { ReactNode } from 'react'

export interface WorkspaceTabItem {
  id: string
  label: string
  description: string
  icon: ReactNode
}

interface WorkspaceTabsProps {
  tabs: WorkspaceTabItem[]
  activeTab: string
  onChange: (tabId: string) => void
}

export function WorkspaceTabs({ tabs, activeTab, onChange }: WorkspaceTabsProps) {
  return (
    <div className="glass-panel p-2">
      <div className="flex flex-col gap-2 sm:flex-row" role="tablist" aria-label="Workspace sections">
        {tabs.map((tab, index) => {
          const isActive = tab.id === activeTab

          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => onChange(tab.id)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowRight') {
                  e.preventDefault()
                  onChange(tabs[(index + 1) % tabs.length].id)
                } else if (e.key === 'ArrowLeft') {
                  e.preventDefault()
                  onChange(tabs[(index - 1 + tabs.length) % tabs.length].id)
                }
              }}
              className={`flex flex-1 items-start gap-3 rounded-[24px] px-4 py-3 text-left transition focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-brand-500/20 ${
                isActive
                  ? 'bg-brand-600 text-white shadow-lg shadow-brand-600/20'
                  : 'bg-white/70 text-slate-700 hover:bg-brand-50 hover:text-brand-800'
              }`}
            >
              <div
                className={`rounded-2xl p-2 ${
                  isActive ? 'bg-white/15 text-white' : 'bg-brand-50 text-brand-700'
                }`}
              >
                {tab.icon}
              </div>
              <div className="min-w-0">
                <div className="font-semibold">{tab.label}</div>
                <div
                  className={`mt-1 text-xs leading-5 line-clamp-1 ${
                    isActive ? 'text-white/80' : 'text-slate-500'
                  }`}
                >
                  {tab.description}
                </div>
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}
