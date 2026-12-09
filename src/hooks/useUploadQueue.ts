import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import axios from 'axios'
import { useAuth } from './useAuth'
import { checkDuplicates, uploadCV, getApiError } from '../services/api'
import { computeFileHash } from '../utils/hash'
import { playSuccessSound, playErrorSound } from '../utils/audio'
import type { CVRecord } from '../types/cv'

export interface QueueItem {
  id: string
  file: File
  hash?: string
  status: 'prescreening' | 'pending' | 'hashing' | 'checking' | 'uploading' | 'success' | 'failed' | 'skipped'
  progress: number
  retries: number
  error?: string
}

export interface QueueStats {
  total: number
  completed: number
  failed: number
  skipped: number
  processing: number
  pending: number
}

const CONCURRENCY_LIMIT = 3
const MAX_RETRIES = 3
const HASH_BATCH_SIZE = 10

export function useUploadQueue(onUploadSuccess?: (cv: CVRecord) => void) {
  const { user } = useAuth()
  const [queue, setQueue] = useState<QueueItem[]>([])
  const [isPaused, setIsPaused] = useState(false)
  const [isUploading, setIsUploading] = useState(false)
  const [isPreScreening, setIsPreScreening] = useState(false)

  // Ref locks to avoid stale state in asynchronous recursion loop
  const queueRef = useRef<QueueItem[]>([])
  const isPausedRef = useRef(false)
  const activeCountRef = useRef(0)
  const abortControllersRef = useRef<Record<string, AbortController>>({})
  const retryTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({})
  const claimedIdsRef = useRef<Set<string>>(new Set())
  const prescreenSessionRef = useRef(0)
  const prescreenAbortRef = useRef<AbortController | null>(null)
  const processNextRef = useRef<() => Promise<void>>(() => Promise.resolve())

  // Update refs when state changes
  useEffect(() => {
    queueRef.current = queue
  }, [queue])

  useEffect(() => {
    isPausedRef.current = isPaused
  }, [isPaused])

  // Sync isUploading state based on active processes (including retry backoffs)
  useEffect(() => {
    const active = queue.some(
      (item) =>
        ['prescreening', 'hashing', 'checking', 'uploading'].includes(item.status) ||
        (!isPaused && item.status === 'pending' && item.retries > 0)
    )
    setIsUploading(active || activeCountRef.current > 0 || isPreScreening)
  }, [queue, isPreScreening, isPaused])

  // Clear timers and controllers on unmount
  useEffect(() => {
    return () => {
      prescreenSessionRef.current += 1
      prescreenAbortRef.current?.abort()
      Object.values(abortControllersRef.current).forEach((ctrl) => ctrl.abort())
      Object.values(retryTimersRef.current).forEach((timer) => clearTimeout(timer))
    }
  }, [])

  // Helper to update a single item's state in state list
  const updateItem = useCallback((id: string, patch: Partial<QueueItem>) => {
    setQueue((prev) =>
      prev.map((item) => (item.id === id ? { ...item, ...patch } : item))
    )
  }, [])

  const isAuthError = (err: unknown): boolean => {
    if (axios.isAxiosError(err) && err.response?.status === 401) return true
    const msg = getApiError(err)
    return msg.includes('Invalid or expired Firebase token')
  }

  // The core asynchronous execution loop
  const processNext = useCallback(async () => {
    if (isPausedRef.current || !user) return

    const pendingItem = queueRef.current.find(
      (item) => item.status === 'pending' && !claimedIdsRef.current.has(item.id)
    )

    // Stop if we hit concurrency limit or have no pending items
    if (activeCountRef.current >= CONCURRENCY_LIMIT || !pendingItem) {
      return
    }

    const { id, file, retries } = pendingItem
    claimedIdsRef.current.add(id)
    activeCountRef.current += 1

    try {
      if (isPausedRef.current) {
        claimedIdsRef.current.delete(id)
        activeCountRef.current -= 1
        updateItem(id, { status: 'pending' })
        return
      }

      // Duplicates are already pre-screened in addFiles, go straight to upload
      updateItem(id, { status: 'uploading', progress: 0, error: undefined })
      
      const controller = new AbortController()
      abortControllersRef.current[id] = controller

      let freshToken = await user.getIdToken()
      let uploadedRecord: CVRecord

      try {
        uploadedRecord = await uploadCV(
          file,
          freshToken,
          (progress) => {
            updateItem(id, { progress })
          },
          controller.signal
        )
      } catch (uploadErr) {
        if (isAuthError(uploadErr)) {
          console.warn('🔄 Token expired during upload. Refreshing token and retrying upload...')
          freshToken = await user.getIdToken(true)
          uploadedRecord = await uploadCV(
            file,
            freshToken,
            (progress) => {
              updateItem(id, { progress })
            },
            controller.signal
          )
        } else {
          throw uploadErr
        }
      }

      // Success
      claimedIdsRef.current.delete(id)
      updateItem(id, { status: 'success', progress: 100 })
      delete abortControllersRef.current[id]
      activeCountRef.current -= 1
      playSuccessSound()

      if (onUploadSuccess) {
        onUploadSuccess(uploadedRecord)
      }

      // Continue queue
      processNextRef.current()

    } catch (err) {
      claimedIdsRef.current.delete(id)
      delete abortControllersRef.current[id]

      const errName = err && typeof err === 'object' && 'name' in err ? String((err as Record<string, unknown>).name) : ''
      const errMessage = err && typeof err === 'object' && 'message' in err ? String((err as Record<string, unknown>).message) : ''

      if (errName === 'CanceledError' || errMessage === 'canceled' || errName === 'AbortError') {
        // Canceled. Reset state to pending so it can be resumed later, or just return
        activeCountRef.current -= 1
        updateItem(id, { status: 'pending', progress: 0 })
        return
      }

      const errorMsg = getApiError(err)
      console.error(`Queue upload failed for ${file.name}:`, errorMsg)

      if (retries < MAX_RETRIES) {
        // Schedule auto-retry with exponential backoff
        const nextAttempt = retries + 1
        const backoffMs = Math.pow(2, retries) * 1000
        
        updateItem(id, {
          status: 'pending',
          retries: nextAttempt,
          progress: 0,
          error: `Retrying (Attempt ${nextAttempt}/${MAX_RETRIES}) in ${backoffMs / 1000}s...`
        })

        activeCountRef.current -= 1

        const timer = setTimeout(() => {
          delete retryTimersRef.current[id]
          processNextRef.current()
        }, backoffMs)

        retryTimersRef.current[id] = timer

      } else {
        // Hard fail
        updateItem(id, { status: 'failed', error: errorMsg })
        activeCountRef.current -= 1
        playErrorSound()
        processNextRef.current()
      }
    }
  }, [user, updateItem, onUploadSuccess])

  // Sync the loop ref
  useEffect(() => {
    processNextRef.current = processNext
  }, [processNext])

  // Monitor concurrency and spin up streams
  useEffect(() => {
    if (isPaused || !user || queue.length === 0) return

    const running = queue.filter((item) =>
      ['hashing', 'checking', 'uploading'].includes(item.status)
    ).length

    if (running < CONCURRENCY_LIMIT) {
      const pending = queue.some((item) => item.status === 'pending')
      if (pending) {
        processNextRef.current()
      }
    }
  }, [queue, isPaused, user])

  // Public control APIs
  const addFiles = useCallback(async (files: File[]) => {
    if (!user || files.length === 0) return

    // 1. Immediately show all files as 'prescreening' so the UI reacts instantly
    const newItems: QueueItem[] = files.map((file) => ({
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      file,
      status: 'prescreening' as const,
      progress: 0,
      retries: 0,
    }))

    setQueue((prev) => [...prev, ...newItems])
    setIsPaused(false)
    setIsPreScreening(true)
    const session = prescreenSessionRef.current
    const prescreenController = new AbortController()
    prescreenAbortRef.current = prescreenController

    try {
      // 2. Hash files in controlled batches to avoid browser memory pressure
      const hashMap = new Map<string, string>() // itemId -> hash
      for (let i = 0; i < newItems.length; i += HASH_BATCH_SIZE) {
        if (session !== prescreenSessionRef.current) return
        const batch = newItems.slice(i, i + HASH_BATCH_SIZE)
        const results = await Promise.all(
          batch.map(async (item) => {
            try {
              if (item.file.size === 0) {
                return { id: item.id, hash: null, error: 'File is empty (0 bytes)' }
              }
              const hash = await computeFileHash(item.file)
              return { id: item.id, hash, error: null }
            } catch {
              return { id: item.id, hash: null, error: 'Could not read file' }
            }
          })
        )
        if (session !== prescreenSessionRef.current) return
        for (const r of results) {
          if (r.hash) {
            hashMap.set(r.id, r.hash)
          } else if (r.error) {
            updateItem(r.id, { status: 'failed', error: r.error })
          }
        }
      }

      // 3. Send ONE bulk API call with all UNIQUE hashes
      const uniqueHashes = Array.from(new Set(hashMap.values()))
      let token = await user.getIdToken()
      if (session !== prescreenSessionRef.current) return
      let duplicateHashes: string[] = []

      try {
        duplicateHashes = await checkDuplicates(uniqueHashes, token, prescreenController.signal)
      } catch (checkErr) {
        if (session !== prescreenSessionRef.current || prescreenController.signal.aborted) return
        if (isAuthError(checkErr)) {
          token = await user.getIdToken(true)
          if (session !== prescreenSessionRef.current) return
          duplicateHashes = await checkDuplicates(uniqueHashes, token, prescreenController.signal)
        } else {
          throw checkErr
        }
      }

      if (session !== prescreenSessionRef.current) return
      const duplicateSet = new Set(duplicateHashes)

      // 4. Instantly mark duplicates as 'skipped', rest as 'pending'
      setQueue((prev) => {
        const localSeenHashes = new Set<string>()
        return prev.map((item) => {
          const hash = hashMap.get(item.id)
          if (!hash || item.status !== 'prescreening') return item

          if (duplicateSet.has(hash)) {
            return { ...item, hash, status: 'skipped' as const, progress: 100, error: 'Already uploaded' }
          }
          if (localSeenHashes.has(hash)) {
            return { ...item, hash, status: 'skipped' as const, progress: 100, error: 'Duplicate in selection' }
          }
          localSeenHashes.add(hash)
          return { ...item, hash, status: 'pending' as const }
        })
      })

      // Calculate skipped count efficiently
      const seenHashesForCount = new Set<string>()
      let skippedCount = 0
      for (const item of newItems) {
        const hash = hashMap.get(item.id)
        if (hash) {
          if (duplicateSet.has(hash) || seenHashesForCount.has(hash)) {
            skippedCount++
          } else {
            seenHashesForCount.add(hash)
          }
        }
      }

      if (skippedCount > 0) {
        playSuccessSound()
      }

    } catch (err) {
      if (session !== prescreenSessionRef.current) return
      console.error('Pre-screening failed, falling back to per-file checks:', err)
      // Fallback: mark all as pending so the per-file pipeline handles them
      setQueue((prev) =>
        prev.map((item) =>
          item.status === 'prescreening'
            ? { ...item, status: 'pending' as const }
            : item
        )
      )
    } finally {
      if (session === prescreenSessionRef.current) {
        setIsPreScreening(false)
      }
    }
  }, [user, updateItem])

  const pause = useCallback(() => {
    setIsPaused(true)
  }, [])

  const resume = useCallback(() => {
    setIsPaused(false)
  }, [])

  const cancel = useCallback(() => {
    // Graceful reset
    prescreenSessionRef.current += 1
    prescreenAbortRef.current?.abort()
    prescreenAbortRef.current = null
    setIsPreScreening(false)
    setIsPaused(true)
    
    // Abort in-flights
    Object.values(abortControllersRef.current).forEach((ctrl) => ctrl.abort())
    abortControllersRef.current = {}

    // Clear timers
    Object.values(retryTimersRef.current).forEach((timer) => clearTimeout(timer))
    retryTimersRef.current = {}

    claimedIdsRef.current.clear()
    activeCountRef.current = 0
    setQueue([])
  }, [])

  const retryFailed = useCallback(() => {
    setQueue((prev) =>
      prev.map((item) =>
        item.status === 'failed'
          ? { ...item, status: 'pending', progress: 0, retries: 0, error: undefined }
          : item
      )
    )
    setIsPaused(false)
  }, [])

  // Calculate live statistics in a single memoized pass
  const stats = useMemo<QueueStats>(() => {
    let completed = 0
    let failed = 0
    let skipped = 0
    let processing = 0
    let pending = 0
    for (const item of queue) {
      if (item.status === 'success') completed++
      else if (item.status === 'failed') failed++
      else if (item.status === 'skipped') skipped++
      else if (item.status === 'pending') pending++
      else if (
        item.status === 'prescreening' ||
        item.status === 'hashing' ||
        item.status === 'checking' ||
        item.status === 'uploading'
      ) {
        processing++
      }
    }
    return { total: queue.length, completed, failed, skipped, processing, pending }
  }, [queue])

  return {
    queue,
    isPaused,
    isUploading,
    isPreScreening,
    stats,
    addFiles,
    pause,
    resume,
    cancel,
    retryFailed,
  }
}
