import { randomUUID, createHash } from 'node:crypto'
import type { Request, Response } from 'express'
import { z } from 'zod'
import {
  createCvDocument,
  deleteCvById,
  findCvByHash,
  findCvsByHashes,
  findCvByPhone,
  getCvById,
  listCvsPaginated,
  updateCvDocument,
  type CvRecord,
} from '../services/cvRepositorySupabase.js'
import { parseCvBuffer } from '../services/parserService.js'
import {
  createDownloadUrl,
  createStoredFileUrl,
  deletePdfFromR2,
  uploadPdfToR2,
} from '../services/r2Service.js'
import { HttpError } from '../utils/httpError.js'
import { computeRelevancy } from '../utils/ftsQueryBuilder.js'
import {
  checkCvAccess,
  clawbackOwnerUploadRewardOnAdminDelete,
  deductCvDeleteReward,
  getBatchCvAccess,
  getCreditTransactions,
  getUserCredits,
  refundCvDeleteDeduction,
  rewardCvUpload,
  topupCredits,
  unlockCvDownload,
  unlockCvView,
  type UserCvAccess,
} from '../services/creditService.js'

const listQuerySchema = z.object({
  query: z.string().optional().default(''),
  name: z.string().optional().default(''),
  skill: z.string().optional().default(''),
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(50).default(10),
})

const paramsSchema = z.object({
  id: z.string().min(1),
})

export async function uploadCv(request: Request, response: Response) {
  const authUser = (request as any).authUser
  if (!authUser) {
    throw new HttpError(401, 'Authentication required.')
  }

  if (!request.file) {
    throw new HttpError(400, 'Attach a PDF or Word file under the "file" field.')
  }

  const documentId = randomUUID()
  const sanitizedName = request.file.originalname.replace(/[^a-zA-Z0-9._-]/g, '-')
  const objectKey = `${authUser.uid}/${documentId}-${sanitizedName}`

  // Calculate file hash for duplicate detection
  const fileHash = createHash('sha256').update(request.file.buffer).digest('hex')

  let createdId: string | null = null
  try {
    // Check if this file already exists
    const existing = await findCvByHash(fileHash)
    if (existing) {
      throw new HttpError(400, `This CV has already been uploaded as "${existing.fileName}".`)
    }

    // Execute R2 upload and AI resume extraction concurrently to cut upload latency in half
    const [, parsed] = await Promise.all([
      uploadPdfToR2({
        key: objectKey,
        file: request.file.buffer,
        contentType: request.file.mimetype,
      }),
      parseCvBuffer(
        request.file.buffer,
        request.file.mimetype,
        request.file.originalname
      ),
    ])

    if (!parsed.rawText || parsed.rawText.trim().length === 0) {
      throw new HttpError(400, 'The CV could not be parsed (empty content). Please ensure the file is not corrupted, encrypted, or an image-only PDF.')
    }

    if (!parsed.isResume) {
      throw new HttpError(400, `Upload rejected: The file does not appear to be a valid resume or CV. ${parsed.invalidReason || ''}`)
    }

    // Check if this phone number already exists
    if (parsed.phone) {
      const phoneStr = String(parsed.phone).trim()
      const normalizedPhone = phoneStr.replace(/\D/g, '')
      if (normalizedPhone) {
        const existingByPhone = await findCvByPhone(phoneStr)
        if (existingByPhone) {
          throw new HttpError(400, `A CV for this phone number (${phoneStr}) already exists: "${existingByPhone.fileName}".`)
        }
      }
    }

    const created = await createCvDocument({
      id: documentId,
      userId: authUser.uid,
      fileUrl: createStoredFileUrl(objectKey),
      objectKey,
      fileName: request.file.originalname,
      fileSize: request.file.size,
      name: parsed.name || 'Unknown Candidate',
      email: parsed.email || '',
      phone: parsed.phone ? String(parsed.phone) : '',
      skills: Array.isArray(parsed.skills) ? parsed.skills : [],
      experience: parsed.experience || 'Not mentioned',
      education: parsed.education || 'Not mentioned',
      location: parsed.location || 'Not mentioned',
      salary: parsed.salary || 'Not mentioned',
      rawText: parsed.rawText,
      fileHash,
      uploaderEmail: authUser.email,
    })

    if (!created) {
      throw new HttpError(500, 'Failed to create CV record.')
    }
    createdId = created.id

    // Reward uploader with +1 credit unless user is admin/internal (no coin system)
    const newCredits = authUser.hasUnlimitedAccess
      ? 0
      : await rewardCvUpload(authUser.uid, created.id, created.fileName)

    const ownerAccess: UserCvAccess = {
      isOwner: true,
      hasUnlockedView: true,
      hasUnlockedDownload: true,
      canView: true,
      canDownload: true,
    }

    response.status(201).json({
      ...(await serializeCv(created, undefined, ownerAccess)),
      currentCredits: newCredits,
    })
  } catch (error) {
    await Promise.all([
      deletePdfFromR2(objectKey).catch(() => undefined),
      createdId ? deleteCvById(createdId).catch(() => undefined) : Promise.resolve(),
    ])
    throw error
  }
}

const checkDuplicatesSchema = z.object({
  hashes: z.array(z.string().min(1)).max(500),
})

export async function checkDuplicates(request: Request, response: Response) {
  const authUser = (request as any).authUser
  if (!authUser) {
    throw new HttpError(401, 'Authentication required.')
  }

  const { hashes } = checkDuplicatesSchema.parse(request.body)
  const duplicates = await findCvsByHashes(hashes)

  response.json({ duplicates })
}


export async function listCvs(request: Request, response: Response) {
  const authUser = (request as any).authUser
  if (!authUser) {
    throw new HttpError(401, 'Authentication required.')
  }

  const hasUnlimitedAccess = Boolean(authUser.hasUnlimitedAccess)
  const filters = listQuerySchema.parse(request.query)
  const forceRefresh = (request.query as any).refresh === 'true'

  // Get user-specific limit. A value of 0 means NO LIMIT (unlimited access).
  let limit = 0
  if (!hasUnlimitedAccess) {
    const userSpecificLimit = authUser.viewLimit
    if (userSpecificLimit > 0) {
      limit = userSpecificLimit
    }
  }

  // If a limit is active, verify if requested page/offset is beyond the limit
  const from = (filters.page - 1) * filters.pageSize
  if (limit > 0 && from >= limit) {
    response.json({
      items: [],
      total: limit,
      page: filters.page,
      pageSize: filters.pageSize,
      totalStorageBytes: 0,
      isLimited: true,
      globalTotal: limit,
    })
    return
  }

  // Fetch full page and trim tail if crossing the limit boundary (preserves exact offset)
  const activeFilters = { ...filters }
  let isLimited = false
  let maxItemsForPage = filters.pageSize
  if (limit > 0) {
    const to = from + filters.pageSize
    if (to > limit) {
      maxItemsForPage = Math.max(0, limit - from)
      isLimited = true
    }
  }

  const { items: rawViewable, total: filteredCount, totalStorageBytes: libraryTotalSize } = await listCvsPaginated(activeFilters, forceRefresh)
  const allViewable = rawViewable.slice(0, maxItemsForPage)

  let totalCount = filteredCount
  if (limit > 0 && filteredCount > limit) {
    totalCount = limit
    isLimited = true
  }

  // Batch query access permissions for all items in page
  const accessMap = await getBatchCvAccess(authUser.uid, allViewable, hasUnlimitedAccess)

  response.json({
    items: await Promise.all(allViewable.map((cv) => serializeCv(cv, filters.query, accessMap.get(cv.id)))),
    total: totalCount,
    page: filters.page,
    pageSize: filters.pageSize,
    totalStorageBytes: libraryTotalSize,
    isLimited,
    globalTotal: filteredCount,
  })
}

export async function getCv(request: Request, response: Response) {
  const authUser = (request as any).authUser
  if (!authUser) {
    throw new HttpError(401, 'Authentication required.')
  }

  const { id } = paramsSchema.parse(request.params)
  const cv = await getCvById(id)
  if (!cv) {
    throw new HttpError(404, 'CV not found.')
  }

  const access = await checkCvAccess(authUser.uid, cv.id, cv.userId, Boolean(authUser.hasUnlimitedAccess))
  response.json(await serializeCv(cv, undefined, access))
}

export async function getCvAccess(request: Request, response: Response) {
  const authUser = (request as any).authUser
  if (!authUser) {
    throw new HttpError(401, 'Authentication required.')
  }

  const { id } = paramsSchema.parse(request.params)
  const cv = await getCvById(id)
  if (!cv) {
    throw new HttpError(404, 'CV not found.')
  }

  const [access, userCredits] = await Promise.all([
    checkCvAccess(authUser.uid, cv.id, cv.userId, Boolean(authUser.hasUnlimitedAccess)),
    authUser.hasUnlimitedAccess ? Promise.resolve(0) : getUserCredits(authUser.uid),
  ])

  response.json({
    access,
    userCredits,
  })
}

export async function unlockCvViewHandler(request: Request, response: Response) {
  const authUser = (request as any).authUser
  if (!authUser) {
    throw new HttpError(401, 'Authentication required.')
  }

  const { id } = paramsSchema.parse(request.params)
  const cv = await getCvById(id)
  if (!cv) {
    throw new HttpError(404, 'CV not found.')
  }

  const isOwner = cv.userId === authUser.uid
  const hasUnlimitedAccess = Boolean(authUser.hasUnlimitedAccess)

  if (hasUnlimitedAccess) {
    const access: UserCvAccess = {
      isOwner,
      hasUnlockedView: true,
      hasUnlockedDownload: true,
      canView: true,
      canDownload: true,
    }
    response.json({
      cv: await serializeCv(cv, undefined, access),
      currentCredits: 0,
      alreadyUnlocked: true,
    })
    return
  }

  const result = await unlockCvView(authUser.uid, cv.id, cv.userId, cv.name)
  const access = await checkCvAccess(authUser.uid, cv.id, cv.userId, false)
  const serialized = await serializeCv(cv, undefined, access)

  response.json({
    cv: serialized,
    currentCredits: result.credits,
    alreadyUnlocked: result.alreadyUnlocked,
  })
}

export async function unlockCvDownloadHandler(request: Request, response: Response) {
  const authUser = (request as any).authUser
  if (!authUser) {
    throw new HttpError(401, 'Authentication required.')
  }

  const { id } = paramsSchema.parse(request.params)
  const cv = await getCvById(id)
  if (!cv) {
    throw new HttpError(404, 'CV not found.')
  }

  if (authUser.hasUnlimitedAccess) {
    const downloadUrl = await createDownloadUrl(cv.objectKey, cv.fileName)
    response.json({
      downloadUrl,
      currentCredits: 0,
      alreadyUnlocked: true,
      ownerRewarded: false,
    })
    return
  }

  const result = await unlockCvDownload(authUser.uid, cv.id, cv.userId, cv.name)
  const downloadUrl = await createDownloadUrl(cv.objectKey, cv.fileName)

  response.json({
    downloadUrl,
    currentCredits: result.credits,
    alreadyUnlocked: result.alreadyUnlocked,
    ownerRewarded: result.ownerRewarded,
  })
}

export async function getWalletBalanceHandler(request: Request, response: Response) {
  const authUser = (request as any).authUser
  if (!authUser) {
    throw new HttpError(401, 'Authentication required.')
  }

  if (authUser.hasUnlimitedAccess) {
    response.json({ credits: 0, hasUnlimitedAccess: true })
    return
  }

  const credits = await getUserCredits(authUser.uid)
  response.json({ credits })
}

const topupSchema = z.object({
  amount: z.number().int().positive().max(1000),
})

export async function topupWalletHandler(request: Request, response: Response) {
  const authUser = (request as any).authUser
  if (!authUser) {
    throw new HttpError(401, 'Authentication required.')
  }

  if (authUser.hasUnlimitedAccess) {
    throw new HttpError(403, 'Unlimited access accounts do not use coin top-ups.')
  }

  const { amount } = topupSchema.parse(request.body)
  const result = await topupCredits(authUser.uid, amount, 'dummy')

  response.json(result)
}

const transactionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
})

export async function getWalletTransactionsHandler(request: Request, response: Response) {
  const authUser = (request as any).authUser
  if (!authUser) {
    throw new HttpError(401, 'Authentication required.')
  }

  const { limit } = transactionsQuerySchema.parse(request.query)
  const transactions = await getCreditTransactions(authUser.uid, limit)
  response.json({ transactions })
}

export async function deleteCv(request: Request, response: Response) {
  const authUser = (request as any).authUser
  if (!authUser) {
    throw new HttpError(401, 'Authentication required.')
  }

  const { id } = paramsSchema.parse(request.params)
  const cv = await getCvById(id)
  if (!cv) {
    throw new HttpError(404, 'CV not found.')
  }

  // Only the owner or an admin can delete
  const isOwner = cv.userId === authUser.uid
  const isAdmin = !!authUser.isAdmin
  const hasUnlimitedAccess = Boolean(authUser.hasUnlimitedAccess)

  if (!isOwner && !isAdmin) {
    console.warn(`[Permission Denied] Delete attempt by ${authUser.email} (${authUser.uid}, admin:${isAdmin}) on CV ${cv.id} (Owner: ${cv.userId})`)
    throw new HttpError(403, 'You do not have permission to delete this CV.')
  }

  // For standard owners, deduct 1 coin BEFORE deleting DB/R2 so 402/409 never deletes data
  let newCredits: number
  if (hasUnlimitedAccess) {
    const deleted = await deleteCvById(cv.id)
    if (!deleted) {
      throw new HttpError(404, 'CV not found or already deleted.')
    }
    await deletePdfFromR2(cv.objectKey).catch((err) => {
      console.error(`[Delete] Failed to delete R2 object ${cv.objectKey}:`, err)
    })
    if (!isOwner) {
      await clawbackOwnerUploadRewardOnAdminDelete(cv.userId, cv.id, cv.fileName).catch(() => undefined)
    }
    newCredits = 0
  } else if (isOwner) {
    newCredits = await deductCvDeleteReward(authUser.uid, cv.id, cv.fileName)
    try {
      const deleted = await deleteCvById(cv.id)
      if (!deleted) {
        await refundCvDeleteDeduction(authUser.uid).catch(() => undefined)
        throw new HttpError(404, 'CV not found or already deleted.')
      }
    } catch (err) {
      await refundCvDeleteDeduction(authUser.uid).catch(() => undefined)
      throw err
    }
    await deletePdfFromR2(cv.objectKey).catch((err) => {
      console.error(`[Delete] Failed to delete R2 object ${cv.objectKey}:`, err)
    })
  } else {
    const deleted = await deleteCvById(cv.id)
    if (!deleted) {
      throw new HttpError(404, 'CV not found or already deleted.')
    }
    await deletePdfFromR2(cv.objectKey).catch((err) => {
      console.error(`[Delete] Failed to delete R2 object ${cv.objectKey}:`, err)
    })
    newCredits = await getUserCredits(authUser.uid)
  }

  response.status(200).json({ success: true, currentCredits: newCredits })
}

async function serializeCv(cv: CvRecord, query?: string, access?: UserCvAccess) {
  const canView = access ? access.canView : false
  const canDownload = access ? access.canDownload : false

  return {
    ...cv,
    name: cv.name,
    location: cv.location,
    skills: cv.skills,
    email: canView ? cv.email : 'candidate.contact@domain.com',
    phone: canView ? cv.phone : '+91 98765 43210',
    salary: canView ? cv.salary : '₹ 15,00,000 / year',
    experience: canView
      ? cv.experience
      : 'Senior Professional • Extensive industry experience • Led cross-functional initiatives & system architectures • Managed production environments & deliverables...',
    education: canView
      ? cv.education
      : 'Bachelor of Technology / Science • Premier University • Honours Degree...',
    rawText: canView
      ? cv.rawText
      : 'Professional Summary: Demonstrated experience in software design, engineering, system architecture, technical leadership, database administration, and enterprise product delivery.',
    createdAt: toIsoString(cv.createdAt),
    downloadUrl: canDownload ? await createDownloadUrl(cv.objectKey, cv.fileName) : undefined,
    relevancy: query ? computeRelevancy(cv, query) : undefined,
    isOwner: access ? access.isOwner : false,
    hasUnlockedView: access ? access.hasUnlockedView : false,
    hasUnlockedDownload: access ? access.hasUnlockedDownload : false,
    canView,
    canDownload,
  }
}

function toIsoString(value: any) {
  if (typeof value === 'string') {
    return value
  }

  if (value instanceof Date) {
    return value.toISOString()
  }

  if (value && typeof value === 'object' && 'toDate' in value && typeof value.toDate === 'function') {
    return value.toDate().toISOString()
  }

  if (value && typeof value === 'object' && '_seconds' in value) {
    const seconds = value._seconds ?? 0
    const nanoseconds = value._nanoseconds ?? 0
    return new Date(seconds * 1000 + Math.floor(nanoseconds / 1_000_000)).toISOString()
  }

  return new Date().toISOString()
}

const updateCvSchema = z.object({
  name: z.string().max(200).optional(),
  email: z.string().email().max(200).optional().or(z.literal('')),
  phone: z.string().max(50).optional(),
  skills: z.array(z.string().max(100)).max(100).optional(),
  experience: z.string().max(10000).optional(),
  education: z.string().max(10000).optional(),
})

export async function updateCv(request: Request, response: Response) {
  const authUser = (request as any).authUser
  if (!authUser) {
    throw new HttpError(401, 'Authentication required.')
  }

  const { id } = z.object({ id: z.string() }).parse(request.params)
  const updates = updateCvSchema.parse(request.body)

  const existing = await getCvById(id)
  if (!existing) {
    throw new HttpError(404, 'CV not found.')
  }

  // Ensure user owns this CV or is admin
  if (!authUser.isAdmin && existing.userId !== authUser.uid) {
    console.warn(`[Permission Denied] Update attempt by ${authUser.email} (${authUser.uid}, admin:${authUser.isAdmin}) on CV ${id} (Owner: ${existing.userId})`)
    throw new HttpError(403, 'You do not have permission to edit this CV.')
  }

  const updated = await updateCvDocument(id, updates)
  if (!updated) {
    throw new HttpError(500, 'Failed to update CV.')
  }

  const access = await checkCvAccess(authUser.uid, updated.id, updated.userId, Boolean(authUser.hasUnlimitedAccess))
  response.json(await serializeCv(updated, undefined, access))
}
