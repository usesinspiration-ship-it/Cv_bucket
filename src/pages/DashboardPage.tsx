import { AlertCircle, Coins, FileText, RefreshCw, SearchCheck, Upload, UserRoundSearch, Users } from 'lucide-react'
import { StatCard } from '../components/StatCard'
import { useDeferredValue, useEffect, useCallback, useMemo, useState, useRef } from 'react'
import { CvDetailPanel } from '../components/CvDetailPanel'
import { CvTable } from '../components/CvTable'
import { EmptyState } from '../components/EmptyState'
import { ProfileMenu } from '../components/ProfileMenu'
import { CoinBadge } from '../components/CoinBadge'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { TopUpModal } from '../components/TopUpModal'
import { SearchToolbar } from '../components/SearchToolbar'
import { UploadCard } from '../components/UploadCard'
import {
  WorkspaceTabs,
  type WorkspaceTabItem,
} from '../components/WorkspaceTabs'
import { useAuth } from '../hooks/useAuth'
import { isUnlimitedUser } from '../context/auth-context'
import { useUploadQueue } from '../hooks/useUploadQueue'
import { deleteCV, fetchCVs, getApiError, unlockCvDownload } from '../services/api'
import type { CVRecord, SearchFilters } from '../types/cv'
import { formatFileSize } from '../utils/format'
import { Toast } from '../components/Toast'
import { useToast } from '../hooks/useToast'
import { useWakeLock } from '../hooks/useWakeLock'

const initialFilters: SearchFilters = {
  query: '',
  name: '',
  skill: '',
  page: 1,
  pageSize: 10,
}

type DashboardTab = 'library' | 'upload' | 'review'

export function DashboardPage() {
  const { user, profile, setCredits, refreshProfile } = useAuth()
  const hasUnlimitedAccess = isUnlimitedUser(profile)
  const [items, setItems] = useState<CVRecord[]>([])
  const [total, setTotal] = useState(0)
  const [selectedCv, setSelectedCv] = useState<CVRecord | null>(null)
  const [filters, setFilters] = useState<SearchFilters>(initialFilters)
  const deferredQuery = useDeferredValue(filters.query)
  const deferredName = useDeferredValue(filters.name)
  const deferredSkill = useDeferredValue(filters.skill)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [downloadingCvId, setDownloadingCvId] = useState<string | null>(null)
  const [activeTab, setActiveTabState] = useState<DashboardTab>(() => {
    try {
      const params = new URLSearchParams(window.location.search)
      const tabParam = params.get('tab')
      if (tabParam === 'upload' || tabParam === 'library' || tabParam === 'review') {
        return tabParam as DashboardTab
      }
    } catch {
      // Ignore URL/history errors
    }
    return 'library'
  })

  const setActiveTab = useCallback((tab: DashboardTab) => {
    setActiveTabState(tab)
    try {
      const url = new URL(window.location.href)
      url.searchParams.set('tab', tab)
      window.history.replaceState({}, '', url.toString())
    } catch {
      // Ignore URL/history errors
    }
  }, [])

  // Prevent browser default behavior of opening dropped files when dropped outside dropzones
  useEffect(() => {
    const handleDragOver = (e: DragEvent) => {
      e.preventDefault()
    }
    const handleDrop = (e: DragEvent) => {
      e.preventDefault()
    }
    window.addEventListener('dragover', handleDragOver)
    window.addEventListener('drop', handleDrop)
    return () => {
      window.removeEventListener('dragover', handleDragOver)
      window.removeEventListener('drop', handleDrop)
    }
  }, [])

  const [totalStorageBytes, setTotalStorageBytes] = useState(0)
  const [globalTotal, setGlobalTotal] = useState(0)
  const [isLimited, setIsLimited] = useState(false)
  const [pendingEdit, setPendingEdit] = useState(false)
  const cooldownUntilRef = useRef(0)
  const [syncing, setSyncing] = useState(false)
  const [localHistory, setLocalHistory] = useState<{ fileName: string, fileSize: number, timestamp: string }[]>(() => {
    try {
      const saved = localStorage.getItem('cv_upload_history')
      return saved ? JSON.parse(saved) : []
    } catch {
      return []
    }
  })
  const { toast, showToast, hideToast } = useToast()
  const [topUpModalOpen, setTopUpModalOpen] = useState(false)
  const [confirmState, setConfirmState] = useState<{
    title: string
    description: string
    confirmLabel: string
    tone: 'danger' | 'warning' | 'brand'
    hideCancel?: boolean
    onConfirm: () => void
  } | null>(null)
  const abortControllerRef = useRef<AbortController | null>(null)
  const loadSeqRef = useRef(0)

  const loadCVs = useCallback(async (signal?: AbortSignal, refresh = false) => {
    if (!user) {
      return
    }

    if (Date.now() < cooldownUntilRef.current) {
      setSyncing(false)
      return
    }

    const seq = ++loadSeqRef.current
    setLoading(true)
    setError('')

    try {
      const token = await user.getIdToken()
      const response = await fetchCVs(
        {
          query: deferredQuery,
          name: deferredName,
          skill: deferredSkill,
          page: filters.page,
          pageSize: filters.pageSize,
        },
        token,
        signal,
        refresh,
      )
      if (seq !== loadSeqRef.current) return

      const items = response?.items ?? []
      setItems(items)
      setTotal(response?.total ?? 0)
      setTotalStorageBytes(response?.totalStorageBytes ?? 0)
      setGlobalTotal(response?.globalTotal ?? response?.total ?? 0)
      setIsLimited(!!response?.isLimited)
      setSelectedCv((current) =>
        items.find((item) => item.id === current?.id) ??
        items[0] ??
        null,
      )
    } catch (loadError) {
      if (seq !== loadSeqRef.current) return
      const msg = getApiError(loadError)
      if (msg === 'STALE_REQUEST') return

      setError(msg)

      // If it's a quota error, trigger 30s cooldown
      if (msg.includes('Quota Exhausted')) {
        cooldownUntilRef.current = Date.now() + 30000
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false)
        setSyncing(false)
      }
    }
  }, [deferredName, deferredQuery, deferredSkill, filters.page, filters.pageSize, user])

  // Initialize the bulk upload queue hook
  const uploadQueue = useUploadQueue(
    useCallback((cv: CVRecord) => {
      // 1. Add to local upload history registry
      const newRecord = {
        fileName: cv.fileName,
        fileSize: cv.fileSize,
        timestamp: new Date().toISOString(),
      }
      setLocalHistory((prev) => {
        const next = [newRecord, ...prev].slice(0, 50)
        localStorage.setItem('cv_upload_history', JSON.stringify(next))
        return next
      })

      // 2. Optimistic UI update for immediate list feedback
      setItems((current) => [cv, ...current].slice(0, filters.pageSize))
      setTotal((current) => current + 1)
      setTotalStorageBytes((current) => current + cv.fileSize)
      setSelectedCv(cv)

      // 3. Update coin balance (+1 coin earned for standard roles only)
      if (!hasUnlimitedAccess) {
        const serverCredits = (cv as CVRecord & { currentCredits?: number }).currentCredits
        if (typeof serverCredits === 'number') {
          setCredits(serverCredits)
        } else {
          setCredits((prev) => prev + 1)
        }
        showToast(`Uploaded "${cv.fileName}"! +1 Coin earned.`, 'success')
      } else {
        showToast(`Uploaded "${cv.fileName}"!`, 'success')
      }
    }, [filters.pageSize, hasUnlimitedAccess, setCredits, showToast])
  )

  // Trigger a full index refresh when the upload queue finishes all items
  const prevIsUploadingRef = useRef(false)
  useEffect(() => {
    if (prevIsUploadingRef.current && !uploadQueue.isUploading) {
      // Session processing completed or cancelled
      void refreshProfile()
      void loadCVs(undefined, true)
    }
    prevIsUploadingRef.current = uploadQueue.isUploading
  }, [uploadQueue.isUploading, loadCVs, refreshProfile])
  
  // Prevent sleep during uploads
  useWakeLock(uploadQueue.isUploading)

  async function handleManualSync() {
    if (syncing) return
    abortControllerRef.current?.abort()
    abortControllerRef.current = new AbortController()
    setSyncing(true)
    await loadCVs(abortControllerRef.current.signal, true)
  }

  useEffect(() => {
    // Cancel any in-flight requests before starting a new one
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
    }
    abortControllerRef.current = new AbortController()

    // Don't even try to load if we are in a quota cooldown
    if (Date.now() < cooldownUntilRef.current) {
      setSyncing(false)
      return
    }

    const handle = window.setTimeout(() => {
      void loadCVs(abortControllerRef.current?.signal)
    }, 250)

    return () => {
      window.clearTimeout(handle)
      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
      }
    }
  }, [loadCVs])

  useEffect(() => {
    // Warn user before leaving during upload
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (uploadQueue.isUploading) {
        e.preventDefault()
        e.returnValue = ''
      }
    }

    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [uploadQueue.isUploading])

  useEffect(() => {
    const titles: Record<DashboardTab, string> = {
      library: 'CV Library • Jobusiness',
      upload: 'Bulk Upload • Jobusiness',
      review: selectedCv ? `${selectedCv.name} • Jobusiness` : 'Review CV • Jobusiness',
    }
    document.title = titles[activeTab]
  }, [activeTab, selectedCv])

  async function executeDelete(cv: CVRecord, isOwner: boolean) {
    if (!user) return
    try {
      const token = await user.getIdToken()
      const res = await deleteCV(cv.id, token)

      if (!hasUnlimitedAccess) {
        if (res?.currentCredits !== undefined) {
          setCredits(res.currentCredits)
        } else if (isOwner) {
          setCredits((prev) => Math.max(0, prev - 1))
        }
      }

      setItems((current) => current.filter((item) => item.id !== cv.id))
      setTotal((current) => Math.max(0, current - 1))
      setTotalStorageBytes((current) => Math.max(0, current - cv.fileSize))
      setSelectedCv((current) => (current?.id === cv.id ? null : current))
      showToast(
        isOwner && !hasUnlimitedAccess
          ? `Deleted "${cv.fileName}". 1 coin deducted.`
          : `Deleted "${cv.fileName}".`,
        'info'
      )
    } catch (deleteError) {
      const msg = getApiError(deleteError)
      setError(msg)
      showToast(msg, 'error')
    }
  }

  function handleDelete(cv: CVRecord) {
    if (!user) return

    const currentCredits = profile?.credits ?? 0
    const isOwner = Boolean(cv.isOwner || cv.userId === user.uid)

    if (!hasUnlimitedAccess && isOwner && currentCredits < 1) {
      setConfirmState({
        title: 'Insufficient Coins to Delete',
        description: `Cannot delete "${cv.fileName}". You have 0 coins remaining, and 1 coin is required to revoke the upload reward.`,
        confirmLabel: 'Top Up Coins',
        tone: 'warning',
        onConfirm: () => {
          setConfirmState(null)
          setTopUpModalOpen(true)
        },
      })
      return
    }

    setConfirmState({
      title: `Delete "${cv.fileName}"?`,
      description:
        isOwner && !hasUnlimitedAccess
          ? `1 coin awarded for uploading this CV will be deducted from your balance (current: ${currentCredits} coins).`
          : 'This will permanently remove the CV from the library.',
      confirmLabel: 'Delete CV',
      tone: 'danger',
      onConfirm: () => {
        setConfirmState(null)
        void executeDelete(cv, isOwner)
      },
    })
  }

  async function handleQuickEdit(cv: CVRecord) {
    setSelectedCv(cv)
    setPendingEdit(true)
    setActiveTab('review')
  }

  async function executeDownloadCv(cv: CVRecord) {
    if (!user || downloadingCvId) return
    setDownloadingCvId(cv.id)
    try {
      const token = await user.getIdToken()
      const res = await unlockCvDownload(cv.id, token)
      if (!hasUnlimitedAccess) {
        setCredits(res.currentCredits)
      }
      const updated: CVRecord = {
        ...cv,
        downloadUrl: res.downloadUrl,
        canDownload: true,
        canView: true,
        hasUnlockedDownload: true,
        hasUnlockedView: true,
      }
      setItems((curr) => curr.map((item) => (item.id === cv.id ? updated : item)))
      if (selectedCv?.id === cv.id) {
        setSelectedCv(updated)
      }
      if (res.downloadUrl) {
        window.open(res.downloadUrl, '_blank')
      }
      showToast(
        hasUnlimitedAccess || res.alreadyUnlocked
          ? 'Opening CV PDF.'
          : 'CV unlocked for download! (-5 Coins)',
        'success'
      )
    } catch (downloadErr) {
      const msg = getApiError(downloadErr)
      setError(msg)
      showToast(msg, 'error')
    } finally {
      setDownloadingCvId(null)
    }
  }

  function handleDownloadCv(cv: CVRecord) {
    if (!user || downloadingCvId) return
    const isOwner = Boolean(cv.isOwner || cv.userId === user.uid)
    const canDownload = Boolean(hasUnlimitedAccess || isOwner || cv.canDownload || cv.hasUnlockedDownload)

    if (canDownload && cv.downloadUrl) {
      window.open(cv.downloadUrl, '_blank')
      return
    }

    if (!canDownload) {
      const currentCredits = profile?.credits ?? 0
      if (currentCredits < 5) {
        setConfirmState({
          title: 'Insufficient Coins',
          description: `Downloading "${cv.fileName}" requires 5 coins (current balance: ${currentCredits} coins).`,
          confirmLabel: 'Top Up Coins',
          tone: 'warning',
          onConfirm: () => {
            setConfirmState(null)
            setTopUpModalOpen(true)
          },
        })
        return
      }

      setConfirmState({
        title: `Download "${cv.fileName || 'this CV'}"?`,
        description:
          'Unlocking this CV PDF costs 5 coins (the uploader receives 1 coin). Once unlocked, you can re-download it unlimited times for free.',
        confirmLabel: 'Unlock & Download (5 Coins)',
        tone: 'warning',
        onConfirm: () => {
          setConfirmState(null)
          void executeDownloadCv(cv)
        },
      })
      return
    }

    void executeDownloadCv(cv)
  }

  const totalPages = Math.max(1, Math.ceil(total / filters.pageSize))

  const tabs = useMemo<WorkspaceTabItem[]>(
    () => [
      {
        id: 'library',
        label: 'Library',
        description: 'Search and browse CVs',
        icon: <SearchCheck className="h-4 w-4" />,
      },
      {
        id: 'upload',
        label: 'Upload',
        description: 'Add a new PDF',
        icon: <Upload className="h-4 w-4" />,
      },
      {
        id: 'review',
        label: 'Review',
        description: 'Inspect selected CV',
        icon: <UserRoundSearch className="h-4 w-4" />,
      },
    ],
    [],
  )

  return (
    <main className="min-h-screen px-4 py-6 sm:px-6 lg:px-8">
      <div className="mx-auto max-w-[1600px] space-y-5">
        <header className="glass-panel border-none p-5 shadow-panel animate-fade-in">
          <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex items-center gap-4">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-600 text-white shadow-lg shadow-brand-600/20">
                <FileText className="h-6 w-6" aria-hidden="true" />
              </div>
              <div>
                <h1 className="font-display text-3xl font-bold tracking-tight text-slate-900">
                  Jobusiness
                </h1>
                <p className="text-xs font-bold uppercase tracking-widest text-slate-500">
                  Candidate Intelligence Workspace
                </p>
              </div>
            </div>

            <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
              <div className="flex items-center gap-3">
                {!hasUnlimitedAccess && <CoinBadge />}
                <button
                  type="button"
                  onClick={handleManualSync}
                  className="btn-secondary h-11 px-4"
                  disabled={loading || syncing}
                >
                  <RefreshCw className={`h-4 w-4 ${loading || syncing ? 'animate-spin' : ''}`} aria-hidden="true" />
                  {syncing ? 'Syncing...' : 'Sync Data'}
                </button>
              </div>
              <div className="h-10 w-px bg-slate-200 hidden sm:block mx-1" />
              <ProfileMenu />
            </div>
          </div>
        </header>

        <section
          className={`grid gap-4 sm:grid-cols-2 animate-slide-up ${
            hasUnlimitedAccess ? 'lg:grid-cols-3' : 'lg:grid-cols-4'
          }`}
        >
          <StatCard
            label="Total Resumes"
            value={globalTotal.toLocaleString()}
            sublabel="Indexed"
            icon={<Users className="h-5 w-5" />}
          />
          <StatCard
            label="Matching Results"
            value={total.toLocaleString()}
            sublabel={filters.query || filters.name || filters.skill ? 'Filtered' : 'All'}
            icon={<SearchCheck className="h-5 w-5" />}
            tone="brand"
          />
          {!hasUnlimitedAccess && (
            <StatCard
              label="Available Coins"
              value={typeof profile?.credits === 'number' ? profile.credits.toLocaleString() : '—'}
              sublabel="Wallet"
              icon={<Coins className="h-5 w-5" />}
              tone="accent"
            />
          )}
          <StatCard
            label="Storage Used"
            value={formatFileSize(totalStorageBytes)}
            icon={<Upload className="h-5 w-5" />}
            tone="neutral"
          />
        </section>

        <WorkspaceTabs
          tabs={tabs}
          activeTab={activeTab}
          onChange={(tabId) => {
            const nextTab = tabId as DashboardTab
            setActiveTab(nextTab)
            if (nextTab !== 'review') {
              setPendingEdit(false)
            }
          }}
        />

        {error ? (
          <div role="alert" className="glass-panel flex items-start gap-3 border-rose-200 bg-rose-50/80 p-4 text-sm font-medium text-rose-700">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
        ) : null}

        {activeTab === 'upload' ? (
          <section className="mx-auto max-w-4xl">
            <UploadCard
              queue={uploadQueue.queue}
              isPaused={uploadQueue.isPaused}
              isUploading={uploadQueue.isUploading}
              stats={uploadQueue.stats}
              addFiles={uploadQueue.addFiles}
              pause={uploadQueue.pause}
              resume={uploadQueue.resume}
              cancel={uploadQueue.cancel}
              retryFailed={uploadQueue.retryFailed}
              history={localHistory}
              onClearHistory={() => {
                setLocalHistory([])
                localStorage.removeItem('cv_upload_history')
              }}
            />
          </section>
        ) : null}

        {activeTab === 'library' ? (
          <section className="space-y-4">
            <SearchToolbar
              filters={filters}
              onChange={(patch) =>
                setFilters((current) => ({
                  ...current,
                  ...patch,
                }))
              }
            />

            <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
              <div className="space-y-4">
                <div className="glass-panel flex flex-wrap items-center justify-between gap-4 border-none p-6 shadow-panel">
                  <div className="flex items-center gap-4">
                    <div className="h-10 w-1 rounded-full bg-brand-500" />
                    <div>
                      <h3 className="text-lg font-black text-slate-900">Candidate Library</h3>
                      <p className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-400">
                        {loading ? (
                          'Refreshing index...'
                        ) : isLimited ? (
                          <>
                            Showing {total.toLocaleString()} of {globalTotal.toLocaleString()} profiles
                            <span className="inline-flex items-center rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-700">
                              View Limited
                            </span>
                          </>
                        ) : (
                          `${total.toLocaleString()} profiles available`
                        )}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('upload')}
                    className="btn-primary h-11 px-6 text-xs uppercase tracking-widest"
                  >
                    <Upload className="h-4 w-4" />
                    Bulk Upload
                  </button>
                </div>

                {loading ? (
                  <div className="glass-panel flex min-h-72 items-center justify-center" role="status" aria-label="Loading resumes">
                    <div className="h-12 w-12 animate-spin rounded-full border-4 border-brand-100 border-t-brand-500 motion-reduce:animate-none" />
                  </div>
                ) : items.length > 0 ? (
                  <>
                    <CvTable
                      items={items}
                      selectedId={selectedCv?.id}
                      query={filters.query}
                      onSelect={(cv) => {
                        setSelectedCv(cv)
                        if (window.innerWidth < 1280) {
                          setActiveTab('review')
                        }
                      }}
                      onDoubleClick={(cv) => {
                        setSelectedCv(cv)
                        setActiveTab('review')
                      }}
                      onDelete={handleDelete}
                      onEdit={handleQuickEdit}
                      onDownload={handleDownloadCv}
                      downloadingCvId={downloadingCvId}
                    />
                    <div className="glass-panel flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
                      <p className="text-slate-500">
                        Page {filters.page} of {totalPages}
                      </p>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          className="btn-secondary"
                          disabled={filters.page <= 1}
                          onClick={() =>
                            setFilters((current) => ({
                              ...current,
                              page: current.page - 1,
                            }))
                          }
                        >
                          Previous
                        </button>
                        <button
                          type="button"
                          className="btn-secondary"
                          disabled={filters.page >= totalPages}
                          onClick={() =>
                            setFilters((current) => ({
                              ...current,
                              page: current.page + 1,
                            }))
                          }
                        >
                          Next
                        </button>
                      </div>
                    </div>
                  </>
                ) : (
                  <EmptyState
                    title="No CVs found"
                    description="Upload a CV or adjust the search filters."
                  />
                )}
              </div>

              <div className="hidden xl:block">
                <CvDetailPanel
                  cv={selectedCv}
                  autoEdit={pendingEdit}
                  onUpdate={(updated) => {
                    setItems((current) =>
                      current.map((item) => (item.id === updated.id ? updated : item)),
                    )
                    setSelectedCv(updated)
                    setPendingEdit(false)
                  }}
                  onCancel={() => setPendingEdit(false)}
                />
              </div>
            </div>
          </section>
        ) : null}

        {activeTab === 'review' ? (
          <section className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_220px]">
            <CvDetailPanel
              cv={selectedCv}
              autoEdit={pendingEdit}
              onUpdate={(updated) => {
                setItems((current) =>
                  current.map((item) => (item.id === updated.id ? updated : item)),
                )
                setSelectedCv(updated)
                setPendingEdit(false)
              }}
              onCancel={() => setPendingEdit(false)}
            />
            <div className="space-y-4">
              <div className="glass-panel p-4">
                <p className="text-sm font-semibold text-slate-900">Actions</p>
                <div className="mt-3 space-y-2">
                  <button
                    type="button"
                    onClick={() => setActiveTab('library')}
                    className="btn-secondary w-full justify-center"
                  >
                    Back to library
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('upload')}
                    className="btn-secondary w-full justify-center"
                  >
                    Upload new CV
                  </button>
                </div>
              </div>
            </div>
          </section>
        ) : null}

        <Toast
          message={toast?.message ?? null}
          type={toast?.type ?? 'info'}
          onClose={hideToast}
        />

        <ConfirmDialog
          isOpen={Boolean(confirmState)}
          title={confirmState?.title ?? ''}
          description={confirmState?.description ?? ''}
          confirmLabel={confirmState?.confirmLabel}
          tone={confirmState?.tone}
          hideCancel={confirmState?.hideCancel}
          onConfirm={() => confirmState?.onConfirm()}
          onCancel={() => setConfirmState(null)}
        />

        {!hasUnlimitedAccess && (
          <TopUpModal isOpen={topUpModalOpen} onClose={() => setTopUpModalOpen(false)} />
        )}
      </div>
    </main>
  )
}
