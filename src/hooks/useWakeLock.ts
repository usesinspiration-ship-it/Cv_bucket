import { useEffect, useRef, useCallback } from 'react'

interface WakeLockSentinelLike {
  released?: boolean
  release: () => Promise<void>
}

export function useWakeLock(enabled: boolean) {
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null)
  const enabledRef = useRef(enabled)

  const releaseWakeLock = useCallback(async () => {
    const sentinel = wakeLockRef.current
    wakeLockRef.current = null
    if (sentinel && !sentinel.released) {
      try {
        await sentinel.release()
      } catch (err) {
        console.error('Failed to release Wake Lock:', err)
      }
    }
  }, [])

  const requestWakeLock = useCallback(async () => {
    if (!enabledRef.current || !('wakeLock' in navigator)) return
    try {
      const sentinel = await (navigator as unknown as {
        wakeLock: { request: (type: 'screen') => Promise<WakeLockSentinelLike> }
      }).wakeLock.request('screen')

      if (!enabledRef.current) {
        await sentinel.release().catch(() => undefined)
        return
      }
      wakeLockRef.current = sentinel
    } catch (err) {
      console.warn('Failed to request Wake Lock:', err)
    }
  }, [])

  useEffect(() => {
    enabledRef.current = enabled
    if (enabled) {
      requestWakeLock()
    } else {
      releaseWakeLock()
    }

    return () => {
      releaseWakeLock()
    }
  }, [enabled, requestWakeLock, releaseWakeLock])

  // Re-request wake lock if tab becomes visible again
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (
        enabledRef.current &&
        document.visibilityState === 'visible' &&
        (!wakeLockRef.current || wakeLockRef.current.released)
      ) {
        requestWakeLock()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [requestWakeLock])
}
