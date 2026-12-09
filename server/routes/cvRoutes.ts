import { Router } from 'express'
import multer from 'multer'
import { getFirestore } from 'firebase-admin/firestore'
import { env } from '../config/env.js'
import {
  checkDuplicates,
  deleteCv,
  getCv,
  getCvAccess,
  getWalletBalanceHandler,
  getWalletTransactionsHandler,
  listCvs,
  topupWalletHandler,
  unlockCvDownloadHandler,
  unlockCvViewHandler,
  updateCv,
  uploadCv,
} from '../controllers/cvController.js'
import { requireAuth, invalidateProfileCache } from '../middleware/auth.js'
import { adminAuth } from '../services/firebaseAdmin.js'
import { getUserCredits } from '../services/creditService.js'
import { asyncHandler } from '../utils/asyncHandler.js'
import { HttpError } from '../utils/httpError.js'

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: env.MAX_UPLOAD_SIZE_MB * 1024 * 1024,
  },
  fileFilter(_request, file, callback) {
    const allowedMimeTypes = new Set([
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ])
    const isAllowed =
      allowedMimeTypes.has(file.mimetype) &&
      /\.(pdf|doc|docx)$/i.test(file.originalname)

    if (!isAllowed) {
      callback(new HttpError(400, 'Only PDF and Word files (.doc, .docx) are allowed.'))
      return
    }

    callback(null, true)
  },
})

export const cvRouter = Router()

cvRouter.use(requireAuth)

// Expose profile status endpoint (accessible to pending/suspended users to verify authorization state)
cvRouter.get('/profile', asyncHandler(async (req: any, res) => {
  if (!req.authUser) {
    throw new HttpError(401, 'Unauthorized')
  }
  const liveCredits = req.authUser.hasUnlimitedAccess ? 0 : await getUserCredits(req.authUser.uid)

  res.json({
    uid: req.authUser.uid,
    email: req.authUser.email || '',
    displayName: req.authUser.displayName || req.authUser.name || '',
    photoURL: req.authUser.photoURL || req.authUser.picture || '',
    isAdmin: req.authUser.isAdmin,
    role: req.authUser.role || 'user',
    hasUnlimitedAccess: Boolean(req.authUser.hasUnlimitedAccess),
    status: req.authUser.status || 'active',
    credits: liveCredits,
  })
}))

// Allow authenticated user to set/update their display name
cvRouter.patch('/profile', asyncHandler(async (req: any, res) => {
  if (!req.authUser) {
    throw new HttpError(401, 'Unauthorized')
  }
  const { displayName } = req.body || {}
  if (typeof displayName !== 'string' || !displayName.trim()) {
    throw new HttpError(400, 'displayName must be a non-empty string')
  }
  const trimmed = displayName.trim()
  if (trimmed.length > 100) {
    throw new HttpError(400, 'displayName must be at most 100 characters')
  }
  const db = getFirestore()
  const userDocRef = db.collection('users').doc(req.authUser.uid)

  const [, , liveCredits] = await Promise.all([
    userDocRef.set({ displayName: trimmed }, { merge: true }),
    adminAuth
      ? adminAuth.updateUser(req.authUser.uid, { displayName: trimmed }).catch((authErr) => {
          console.warn('[Profile] Failed to update Firebase Auth displayName:', authErr)
        })
      : Promise.resolve(),
    req.authUser.hasUnlimitedAccess ? Promise.resolve(0) : getUserCredits(req.authUser.uid),
  ])

  // Invalidate profile cache so fresh data is read
  invalidateProfileCache(req.authUser.uid)

  res.json({
    uid: req.authUser.uid,
    email: req.authUser.email || '',
    displayName: trimmed,
    photoURL: req.authUser.photoURL || req.authUser.picture || '',
    isAdmin: req.authUser.isAdmin,
    role: req.authUser.role || 'user',
    hasUnlimitedAccess: Boolean(req.authUser.hasUnlimitedAccess),
    status: req.authUser.status || 'active',
    credits: liveCredits,
  })
}))

// Middleware to ensure user status is 'active' for all subsequent data read/write endpoints
const requireActiveUser = (req: any, res: any, next: any) => {
  if (req.authUser?.status !== 'active') {
    return res.status(403).json({
      error: 'Forbidden',
      message: 'Access restricted. Ask developer to allow you.',
      status: req.authUser?.status || 'pending'
    })
  }
  next()
}

cvRouter.use(requireActiveUser)

// Credit and wallet routes (must come before /:id)
cvRouter.get('/credits/balance', asyncHandler(getWalletBalanceHandler))
cvRouter.get('/credits/transactions', asyncHandler(getWalletTransactionsHandler))
cvRouter.post('/credits/topup', asyncHandler(topupWalletHandler))

cvRouter.get('/', asyncHandler(listCvs))
cvRouter.post('/check-duplicates', asyncHandler(checkDuplicates))
cvRouter.post('/upload', upload.single('file'), asyncHandler(uploadCv))

cvRouter.get('/:id', asyncHandler(getCv))
cvRouter.get('/:id/access', asyncHandler(getCvAccess))
cvRouter.post('/:id/unlock-view', asyncHandler(unlockCvViewHandler))
cvRouter.post('/:id/unlock-download', asyncHandler(unlockCvDownloadHandler))
cvRouter.patch('/:id', asyncHandler(updateCv))
cvRouter.delete('/:id', asyncHandler(deleteCv))
