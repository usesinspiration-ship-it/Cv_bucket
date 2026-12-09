import type { NextFunction, Request, Response } from 'express'
import { getFirestore } from 'firebase-admin/firestore'
import { env } from '../config/env.js'
import { adminAuth } from '../services/firebaseAdmin.js'
import { ensureUserCreditsInitialized, getUserCredits } from '../services/creditService.js'
import { HttpError } from '../utils/httpError.js'

// Simple in-memory cache for user profiles to save Firestore reads
const profileCache = new Map<string, { profile: any; expires: number }>()
const CACHE_TTL_MS = 60 * 1000 // 60 seconds (Profile Cache - also invalidated on profile update)

export function invalidateProfileCache(uid: string) {
  profileCache.delete(uid)
}

export function setProfileCache(uid: string, profile: any) {
  profileCache.set(uid, { profile, expires: Date.now() + CACHE_TTL_MS })
}

// Simple in-memory rate limiting (Burst Guard)
const requestCounts = new Map<string, { count: number; lastReset: number }>()

export async function requireAuth(request: Request, _response: Response, next: NextFunction) {
  if (!adminAuth) {
    next(
      new HttpError(
        503,
        'Authentication service is uninitialized. Please check server logs for configuration errors.'
      )
    )
    return
  }

  const authorization = request.headers.authorization

  if (!authorization?.startsWith('Bearer ')) {
    next(new HttpError(401, 'Missing bearer token.'))
    return
  }

  const idToken = authorization.replace('Bearer ', '')

  try {
    const decodedToken = await adminAuth.verifyIdToken(idToken)
    const now = Date.now()

    // Burst Guard: Limit to 10 requests per second per authenticated uid
    if (requestCounts.size > 1000) {
      for (const [key, entry] of requestCounts.entries()) {
        if (now - entry.lastReset > 5000) {
          requestCounts.delete(key)
        }
      }
    }

    const rateLimitKey = decodedToken.uid
    const userLimit = requestCounts.get(rateLimitKey) || { count: 0, lastReset: now }

    if (now - userLimit.lastReset > 1000) {
      userLimit.count = 1
      userLimit.lastReset = now
    } else {
      userLimit.count++
    }
    requestCounts.set(rateLimitKey, userLimit)

    if (userLimit.count > 10) {
      console.warn(`[Burst Guard] Rate limit exceeded for user ${rateLimitKey}`)
      next(new HttpError(429, 'Too many requests. Please slow down.'))
      return
    }

    // Check cache first (Bypass if refresh is requested)
    const forceRefresh = request.query.refresh === 'true'
    const cached = profileCache.get(decodedToken.uid)
    
    let profile = null
    
    if (!forceRefresh && cached && cached.expires > now) {
      profile = cached.profile
    } else {
      if (forceRefresh) {
        console.log(`[Auth] Force refreshing user profile from Firestore for ${decodedToken.uid}`)
      }
      // Fetch and sync profile in Firestore
      const db = getFirestore()
      const userDocRef = db.collection('users').doc(decodedToken.uid)
      const userDoc = await userDocRef.get()
      
      profile = userDoc.exists ? userDoc.data() : null

      // Auto-create/sync user record
      if (!profile || !profile.email) {
        const adminEmails = env.ADMIN_EMAILS.split(',').map((email) => email.trim().toLowerCase())
        const isConfiguredAdmin = !!decodedToken.email && adminEmails.includes(decodedToken.email.toLowerCase())
        
        const newProfile = {
          email: decodedToken.email || '',
          displayName: decodedToken.name || profile?.displayName || '',
          photoURL: decodedToken.picture || profile?.photoURL || '',
          role: profile?.role || (isConfiguredAdmin ? 'admin' : 'user'),
          status: profile?.status || 'active',
          permissions: {
            canUpload: true,
            canDownload: true,
            canDelete: false,
          },
          visibility: {
            level: 'own',
          },
          viewLimit: 0,
          lastLogin: new Date().toISOString(),
        }
        
        await userDocRef.set(newProfile, { merge: true })
        profile = { ...(profile || {}), ...newProfile }
      } else if (decodedToken.name && !profile.displayName) {
        await userDocRef.set({ displayName: decodedToken.name }, { merge: true })
        profile = { ...profile, displayName: decodedToken.name }
      }
      
      // Ensure user credits are initialized only for standard (non-unlimited) roles
      const resolvedRole = profile?.role || 'user'
      if (resolvedRole !== 'admin' && resolvedRole !== 'internal') {
        await ensureUserCreditsInitialized(decodedToken.uid)
      }

      // Update cache (profile metadata only: role, status, displayName, etc.)
      profileCache.set(decodedToken.uid, { profile, expires: now + CACHE_TTL_MS })
    }

    // Determine admin / internal unlimited status
    const role = profile?.role || 'user'
    const isAdmin = role === 'admin'
    const hasUnlimitedAccess = isAdmin || role === 'internal'
    const liveCredits = hasUnlimitedAccess ? 0 : await getUserCredits(decodedToken.uid)

    request.authUser = {
      ...decodedToken,
      displayName: profile?.displayName || decodedToken.name || '',
      isAdmin,
      role,
      hasUnlimitedAccess,
      status: profile?.status || 'active',
      permissions: profile?.permissions || {
        canUpload: true,
        canDownload: true,
        canDelete: false,
      },
      viewLimit: profile?.viewLimit || 0, // 0 means use global fallback
      credits: liveCredits,
    }
    next()
  } catch (error: any) {
    console.error('[Auth Error] Firebase token verification failed:', error.code || error.message || error);
    next(new HttpError(401, `Invalid or expired Firebase token: ${error.code || 'unknown'}`))
  }
}
