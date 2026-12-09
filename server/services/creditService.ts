import { randomUUID } from 'node:crypto'
import { supabase } from '../config/supabase.js'
import { HttpError } from '../utils/httpError.js'

export interface CreditTransaction {
  id: string
  userId: string
  amount: number
  balanceAfter: number
  type:
    | 'signup_bonus'
    | 'upload_reward'
    | 'view_cost'
    | 'download_cost'
    | 'download_reward'
    | 'topup_dummy'
    | 'topup_gateway'
    | 'delete_deduction'
  cvId?: string
  targetUserId?: string
  description: string
  createdAt: string
}

export interface UserCvAccess {
  isOwner: boolean
  hasUnlockedView: boolean
  hasUnlockedDownload: boolean
  canView: boolean
  canDownload: boolean
}

const DEFAULT_INITIAL_CREDITS = 10
const VIEW_COST = 1
const DOWNLOAD_COST = 5
const UPLOAD_REWARD = 1
const DOWNLOAD_OWNER_REWARD = 1

/**
 * Ensures user has credits initialized in Supabase (default 10) and logs a signup bonus if first time.
 */
export async function ensureUserCreditsInitialized(uid: string): Promise<number> {
  const { data, error } = await supabase
    .from('user_credits')
    .select('credits')
    .eq('user_id', uid)
    .maybeSingle()

  if (error && error.code !== 'PGRST116') {
    throw new HttpError(500, `Failed to read user credits: ${error.message}`)
  }

  if (data && typeof data.credits === 'number') {
    return data.credits
  }

  // Insert initial credits record only if missing (ignoreDuplicates prevents overwriting concurrent updates)
  const { data: insertedRows, error: insertError } = await supabase
    .from('user_credits')
    .upsert(
      { user_id: uid, credits: DEFAULT_INITIAL_CREDITS, updated_at: new Date().toISOString() },
      { onConflict: 'user_id', ignoreDuplicates: true }
    )
    .select('credits')

  if (insertError) {
    throw new HttpError(500, `Failed to initialize user credits: ${insertError.message}`)
  }

  if (insertedRows && insertedRows.length > 0) {
    const { error: txError } = await supabase.from('credit_transactions').insert({
      id: randomUUID(),
      user_id: uid,
      amount: DEFAULT_INITIAL_CREDITS,
      balance_after: DEFAULT_INITIAL_CREDITS,
      type: 'signup_bonus',
      description: 'Welcome bonus on signup / first login',
      created_at: new Date().toISOString(),
    })
    if (txError) {
      console.error('[Supabase Credits] Failed to log signup bonus:', txError.message)
    }
    return insertedRows[0].credits
  }

  // Another concurrent request initialized the row first; fetch the current balance
  const { data: existing, error: refetchError } = await supabase
    .from('user_credits')
    .select('credits')
    .eq('user_id', uid)
    .single()

  if (refetchError || typeof existing?.credits !== 'number') {
    throw new HttpError(500, `Failed to fetch initialized user credits: ${refetchError?.message || 'missing row'}`)
  }

  return existing.credits
}

/**
 * Gets the current credit balance of a user from Supabase.
 */
export async function getUserCredits(uid: string): Promise<number> {
  const { data, error } = await supabase
    .from('user_credits')
    .select('credits')
    .eq('user_id', uid)
    .maybeSingle()

  if (error && error.code !== 'PGRST116') {
    throw new HttpError(500, `Failed to fetch user credits: ${error.message}`)
  }

  if (data && typeof data.credits === 'number') {
    return data.credits
  }

  return ensureUserCreditsInitialized(uid)
}

function isMissingRpcError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false
  return (
    error.code === 'PGRST202' ||
    error.code === '42883' ||
    /Could not find the function/i.test(error.message || '')
  )
}

function throwMappedRpcError(error: { message?: string }): never {
  const msg = error.message || 'Credit operation failed'
  if (/Insufficient credits/i.test(msg)) {
    throw new HttpError(402, msg)
  }
  throw new HttpError(500, msg)
}

/**
 * Atomically adjusts a user's credit balance using optimistic CAS retries.
 * Prevents lost updates and negative balances under concurrent requests.
 */
async function adjustCreditsWithCas(
  uid: string,
  computeDelta: (current: number) => { delta: number; errorOnInsufficient?: string }
): Promise<number> {
  const MAX_RETRIES = 6
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const currentCredits = await getUserCredits(uid)
    const { delta, errorOnInsufficient } = computeDelta(currentCredits)
    if (errorOnInsufficient) {
      throw new HttpError(402, errorOnInsufficient)
    }

    const newCredits = currentCredits + delta
    if (newCredits < 0) {
      throw new HttpError(402, 'Insufficient credits.')
    }

    const { data, error } = await supabase
      .from('user_credits')
      .update({ credits: newCredits, updated_at: new Date().toISOString() })
      .eq('user_id', uid)
      .eq('credits', currentCredits)
      .select('credits')
      .maybeSingle()

    if (error) {
      throw new HttpError(500, `Failed to update credits: ${error.message}`)
    }

    if (data && typeof data.credits === 'number') {
      return data.credits
    }
  }

  throw new HttpError(409, 'Credit balance was modified concurrently. Please retry.')
}

/**
 * Checks a user's access rights for a specific CV.
 */
export async function checkCvAccess(
  uid: string,
  cvId: string,
  cvOwnerId?: string,
  hasUnlimitedAccess = false
): Promise<UserCvAccess> {
  const isOwner = Boolean(cvOwnerId && cvOwnerId === uid)
  if (isOwner || hasUnlimitedAccess) {
    return {
      isOwner,
      hasUnlockedView: true,
      hasUnlockedDownload: true,
      canView: true,
      canDownload: true,
    }
  }

  const compositeId = `${uid}_${cvId}`
  const { data } = await supabase
    .from('user_unlocked_cvs')
    .select('unlocked_view, unlocked_download')
    .eq('id', compositeId)
    .maybeSingle()

  const hasUnlockedDownload = Boolean(data?.unlocked_download)
  const hasUnlockedView = Boolean(data?.unlocked_view || hasUnlockedDownload)

  return {
    isOwner: false,
    hasUnlockedView,
    hasUnlockedDownload,
    canView: hasUnlockedView,
    canDownload: hasUnlockedDownload,
  }
}

/**
 * Checks access rights for a batch of CVs in a single Supabase query.
 */
export async function getBatchCvAccess(
  uid: string,
  cvs: Array<{ id: string; userId: string }>,
  hasUnlimitedAccess = false
): Promise<Map<string, UserCvAccess>> {
  const result = new Map<string, UserCvAccess>()
  const nonOwnerCvIds: string[] = []

  for (const cv of cvs) {
    const isOwner = cv.userId === uid
    if (isOwner || hasUnlimitedAccess) {
      result.set(cv.id, {
        isOwner,
        hasUnlockedView: true,
        hasUnlockedDownload: true,
        canView: true,
        canDownload: true,
      })
    } else {
      nonOwnerCvIds.push(cv.id)
    }
  }

  if (nonOwnerCvIds.length === 0) {
    return result
  }

  const compositeIds = nonOwnerCvIds.map((id) => `${uid}_${id}`)
  const { data } = await supabase
    .from('user_unlocked_cvs')
    .select('id, cv_id, unlocked_view, unlocked_download')
    .in('id', compositeIds)

  const lookup = new Map<string, any>()
  if (data) {
    for (const row of data) {
      lookup.set(row.cv_id, row)
    }
  }

  for (const cvId of nonOwnerCvIds) {
    const row = lookup.get(cvId)
    const hasUnlockedDownload = Boolean(row?.unlocked_download)
    const hasUnlockedView = Boolean(row?.unlocked_view || hasUnlockedDownload)

    result.set(cvId, {
      isOwner: false,
      hasUnlockedView,
      hasUnlockedDownload,
      canView: hasUnlockedView,
      canDownload: hasUnlockedDownload,
    })
  }

  return result
}

/**
 * Unlocks full CV details view for 1 credit (or 0 if already unlocked / owner).
 */
export async function unlockCvView(
  uid: string,
  cvId: string,
  cvOwnerId?: string,
  candidateName?: string
): Promise<{ credits: number; alreadyUnlocked: boolean }> {
  const isOwner = Boolean(cvOwnerId && cvOwnerId === uid)
  if (isOwner) {
    const credits = await getUserCredits(uid)
    return { credits, alreadyUnlocked: true }
  }

  // 1. Try atomic PostgreSQL RPC function if installed
  const { data: rpcData, error: rpcError } = await supabase.rpc('unlock_cv_view', {
    p_user_id: uid,
    p_cv_id: cvId,
    p_cv_owner_id: cvOwnerId || '',
    p_candidate_name: candidateName || '',
  })

  if (!rpcError && rpcData) {
    return {
      credits: Number(rpcData.credits),
      alreadyUnlocked: Boolean(rpcData.already_unlocked),
    }
  }

  if (rpcError && !isMissingRpcError(rpcError)) {
    throwMappedRpcError(rpcError)
  }

  // 2. Direct table fallback if RPC is not installed
  const compositeId = `${uid}_${cvId}`
  const { data: existingUnlock, error: unlockReadError } = await supabase
    .from('user_unlocked_cvs')
    .select('unlocked_view, unlocked_download')
    .eq('id', compositeId)
    .maybeSingle()

  if (unlockReadError) {
    throw new HttpError(500, `Failed to verify unlock status: ${unlockReadError.message}`)
  }

  if (existingUnlock?.unlocked_view || existingUnlock?.unlocked_download) {
    const currentCredits = await getUserCredits(uid)
    return { credits: currentCredits, alreadyUnlocked: true }
  }

  const newCredits = await adjustCreditsWithCas(uid, (currentCredits) => {
    if (currentCredits < VIEW_COST) {
      return {
        delta: 0,
        errorOnInsufficient: `Insufficient credits. Viewing full candidate details requires ${VIEW_COST} credit (Current balance: ${currentCredits}).`,
      }
    }
    return { delta: -VIEW_COST }
  })

  // Upsert unlock record; refund deducted credit if upsert fails
  const { error: upsertError } = await supabase.from('user_unlocked_cvs').upsert(
    {
      id: compositeId,
      user_id: uid,
      cv_id: cvId,
      unlocked_view: true,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'id' }
  )

  if (upsertError) {
    await adjustCreditsWithCas(uid, () => ({ delta: VIEW_COST })).catch((refundErr) => {
      console.error('[Supabase Credits] Failed to refund view_cost after upsert failure:', refundErr)
    })
    throw new HttpError(500, `Failed to record unlock: ${upsertError.message}`)
  }

  // Record audit transaction
  const { error: txError } = await supabase.from('credit_transactions').insert({
    id: randomUUID(),
    user_id: uid,
    amount: -VIEW_COST,
    balance_after: newCredits,
    type: 'view_cost',
    cv_id: cvId,
    description: `Viewed details of candidate${candidateName ? ` "${candidateName}"` : ''}`,
    created_at: new Date().toISOString(),
  })

  if (txError) {
    console.error('[Supabase Credits] Failed to log view_cost transaction:', txError.message)
  }

  return { credits: newCredits, alreadyUnlocked: false }
}

/**
 * Unlocks CV download for 5 credits (or 0 if already unlocked / owner).
 * If new unlock and owner != downloader: owner receives +1 credit (once only).
 */
export async function unlockCvDownload(
  uid: string,
  cvId: string,
  cvOwnerId?: string,
  candidateName?: string
): Promise<{ credits: number; alreadyUnlocked: boolean; ownerRewarded: boolean }> {
  const isOwner = Boolean(cvOwnerId && cvOwnerId === uid)
  if (isOwner) {
    const credits = await getUserCredits(uid)
    return { credits, alreadyUnlocked: true, ownerRewarded: false }
  }

  // 1. Try atomic PostgreSQL RPC function if installed
  const { data: rpcData, error: rpcError } = await supabase.rpc('unlock_cv_download', {
    p_user_id: uid,
    p_cv_id: cvId,
    p_cv_owner_id: cvOwnerId || '',
    p_candidate_name: candidateName || '',
  })

  if (!rpcError && rpcData) {
    return {
      credits: Number(rpcData.credits),
      alreadyUnlocked: Boolean(rpcData.already_unlocked),
      ownerRewarded: Boolean(rpcData.owner_rewarded),
    }
  }

  if (rpcError && !isMissingRpcError(rpcError)) {
    throwMappedRpcError(rpcError)
  }

  // 2. Direct table fallback if RPC is not installed
  const compositeId = `${uid}_${cvId}`
  const { data: existingUnlock, error: unlockReadError } = await supabase
    .from('user_unlocked_cvs')
    .select('unlocked_view, unlocked_download, owner_rewarded')
    .eq('id', compositeId)
    .maybeSingle()

  if (unlockReadError) {
    throw new HttpError(500, `Failed to verify download unlock status: ${unlockReadError.message}`)
  }

  // If already unlocked for download, allow unlimited re-download
  if (existingUnlock?.unlocked_download) {
    const currentCredits = await getUserCredits(uid)
    return { credits: currentCredits, alreadyUnlocked: true, ownerRewarded: false }
  }

  const newCredits = await adjustCreditsWithCas(uid, (currentCredits) => {
    if (currentCredits < DOWNLOAD_COST) {
      return {
        delta: 0,
        errorOnInsufficient: `Insufficient credits. Downloading this CV requires ${DOWNLOAD_COST} credits (Current balance: ${currentCredits}).`,
      }
    }
    return { delta: -DOWNLOAD_COST }
  })

  // Reward owner (+1 credit once) and upsert unlock record with rollback on failure
  let ownerRewarded = false
  try {
    if (cvOwnerId && cvOwnerId !== uid && !existingUnlock?.owner_rewarded) {
      const ownerNewCredits = await adjustCreditsWithCas(cvOwnerId, () => ({
        delta: DOWNLOAD_OWNER_REWARD,
      }))
      ownerRewarded = true

      const { error: ownerTxError } = await supabase.from('credit_transactions').insert({
        id: randomUUID(),
        user_id: cvOwnerId,
        amount: DOWNLOAD_OWNER_REWARD,
        balance_after: ownerNewCredits,
        type: 'download_reward',
        cv_id: cvId,
        target_user_id: uid,
        description: `Credit earned: Your uploaded CV${candidateName ? ` ("${candidateName}")` : ''} was downloaded`,
        created_at: new Date().toISOString(),
      })

      if (ownerTxError) {
        console.error('[Supabase Credits] Failed to log download_reward transaction:', ownerTxError.message)
      }
    }

    // Upsert unlock record with view + download unlocked and ownerRewarded
    const { error: upsertError } = await supabase.from('user_unlocked_cvs').upsert(
      {
        id: compositeId,
        user_id: uid,
        cv_id: cvId,
        unlocked_view: true,
        unlocked_download: true,
        owner_rewarded: true,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'id' }
    )

    if (upsertError) {
      throw new HttpError(500, `Failed to record download unlock: ${upsertError.message}`)
    }
  } catch (err) {
    await adjustCreditsWithCas(uid, () => ({ delta: DOWNLOAD_COST })).catch((refundErr) => {
      console.error('[Supabase Credits] Failed to refund download_cost:', refundErr)
    })
    if (ownerRewarded && cvOwnerId) {
      await adjustCreditsWithCas(cvOwnerId, (cur) => ({
        delta: -Math.min(cur, DOWNLOAD_OWNER_REWARD),
      })).catch((refundErr) => {
        console.error('[Supabase Credits] Failed to rollback owner download_reward:', refundErr)
      })
    }
    throw err
  }

  // Record downloader transaction
  const { error: txError } = await supabase.from('credit_transactions').insert({
    id: randomUUID(),
    user_id: uid,
    amount: -DOWNLOAD_COST,
    balance_after: newCredits,
    type: 'download_cost',
    cv_id: cvId,
    description: `Unlocked and downloaded CV${candidateName ? ` "${candidateName}"` : ''}`,
    created_at: new Date().toISOString(),
  })

  if (txError) {
    console.error('[Supabase Credits] Failed to log download_cost transaction:', txError.message)
  }

  return { credits: newCredits, alreadyUnlocked: false, ownerRewarded }
}

/**
 * Rewards +1 credit to the user upon a successful, verified CV upload.
 * Also automatically unlocks the CV for the uploader (isOwner = true).
 */
export async function rewardCvUpload(
  uid: string,
  cvId: string,
  fileName: string
): Promise<number> {
  const newCredits = await adjustCreditsWithCas(uid, () => ({ delta: UPLOAD_REWARD }))
  const compositeId = `${uid}_${cvId}`

  const [unlockRes, txRes] = await Promise.all([
    supabase.from('user_unlocked_cvs').upsert(
      {
        id: compositeId,
        user_id: uid,
        cv_id: cvId,
        unlocked_view: true,
        unlocked_download: true,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'id' }
    ),
    supabase.from('credit_transactions').insert({
      id: randomUUID(),
      user_id: uid,
      amount: UPLOAD_REWARD,
      balance_after: newCredits,
      type: 'upload_reward',
      cv_id: cvId,
      description: `Earned +1 credit for uploading CV: ${fileName}`,
      created_at: new Date().toISOString(),
    }),
  ])

  if (unlockRes.error) {
    console.error('[Supabase Credits] Failed to upsert owner unlock:', unlockRes.error.message)
  }
  if (txRes.error) {
    console.error('[Supabase Credits] Failed to log upload_reward transaction:', txRes.error.message)
  }

  return newCredits
}

/**
 * Deducts 1 coin when an owner deletes their uploaded CV.
 * Strictly throws 402 if the user has 0 coins.
 */
export async function deductCvDeleteReward(
  uid: string,
  cvId: string,
  fileName: string
): Promise<number> {
  const newCredits = await adjustCreditsWithCas(uid, (currentCredits) => {
    if (currentCredits < UPLOAD_REWARD) {
      return {
        delta: 0,
        errorOnInsufficient: `Cannot delete "${fileName}". You have 0 coins remaining. A minimum of 1 coin is required to revoke the upload reward.`,
      }
    }
    return { delta: -UPLOAD_REWARD }
  })

  const { error: txError } = await supabase.from('credit_transactions').insert({
    id: randomUUID(),
    user_id: uid,
    amount: -UPLOAD_REWARD,
    balance_after: newCredits,
    type: 'delete_deduction',
    cv_id: cvId,
    description: `Deducted 1 coin for deleting CV: ${fileName}`,
    created_at: new Date().toISOString(),
  })

  if (txError) {
    console.error('[Supabase Credits] Failed to log delete_deduction transaction:', txError.message)
  }

  return newCredits
}

/**
 * Refunds upload deduction if CV deletion fails or loses a concurrent race.
 */
export async function refundCvDeleteDeduction(uid: string): Promise<void> {
  await adjustCreditsWithCas(uid, () => ({ delta: UPLOAD_REWARD }))
}

/**
 * Claws back 1 coin from owner if an admin deletes their CV for moderation.
 * Clamps to 0 if owner has 0 coins without blocking the admin.
 */
export async function clawbackOwnerUploadRewardOnAdminDelete(
  ownerUid: string,
  cvId: string,
  fileName: string
): Promise<void> {
  // Only claw back if the owner actually has a user_credits row (never initialize credits for admin/internal)
  const { data: existingRow, error: readErr } = await supabase
    .from('user_credits')
    .select('credits')
    .eq('user_id', ownerUid)
    .maybeSingle()

  if (readErr || !existingRow || typeof existingRow.credits !== 'number') {
    return
  }

  let appliedDeduction = 0
  const newCredits = await adjustCreditsWithCas(ownerUid, (currentCredits) => {
    appliedDeduction = Math.min(currentCredits, UPLOAD_REWARD)
    return { delta: -appliedDeduction }
  })

  const { error: txError } = await supabase.from('credit_transactions').insert({
    id: randomUUID(),
    user_id: ownerUid,
    amount: -appliedDeduction,
    balance_after: newCredits,
    type: 'delete_deduction',
    cv_id: cvId,
    description: `Deducted ${appliedDeduction} coin for admin deletion of CV: ${fileName}`,
    created_at: new Date().toISOString(),
  })

  if (txError) {
    console.error('[Supabase Credits] Failed to log admin delete_deduction:', txError.message)
  }
}

/**
 * Adds credits via dummy top-up (simulates payment gateway).
 */
export async function topupCredits(
  uid: string,
  amount: number,
  method = 'dummy'
): Promise<{ credits: number; transaction: CreditTransaction }> {
  if (amount <= 0 || !Number.isInteger(amount)) {
    throw new HttpError(400, 'Top-up amount must be a positive integer.')
  }

  if (amount > 1000) {
    throw new HttpError(400, 'Maximum test top-up limit is 1,000 coins.')
  }

  const newCredits = await adjustCreditsWithCas(uid, () => ({ delta: amount }))

  const txData: CreditTransaction = {
    id: randomUUID(),
    userId: uid,
    amount,
    balanceAfter: newCredits,
    type: method === 'dummy' ? 'topup_dummy' : 'topup_gateway',
    description: `Topped up ${amount} coins (${method === 'dummy' ? 'Test Simulator' : 'Razorpay'})`,
    createdAt: new Date().toISOString(),
  }

  const { error: txError } = await supabase.from('credit_transactions').insert({
    id: txData.id,
    user_id: uid,
    amount,
    balance_after: newCredits,
    type: txData.type,
    description: txData.description,
    created_at: txData.createdAt,
  })

  if (txError) {
    console.error('[Supabase Credits] Failed to log topup transaction:', txError.message)
  }

  return { credits: newCredits, transaction: txData }
}

/**
 * Fetches recent credit transactions for a user from Supabase.
 */
export async function getCreditTransactions(
  uid: string,
  limitCount = 30
): Promise<CreditTransaction[]> {
  const { data, error } = await supabase
    .from('credit_transactions')
    .select('*')
    .eq('user_id', uid)
    .order('created_at', { ascending: false })
    .limit(limitCount)

  if (error) {
    console.warn('[Supabase Credits] getCreditTransactions warning:', error.message)
    return []
  }

  return (data || []).map((row: any) => ({
    id: row.id,
    userId: row.user_id,
    amount: row.amount,
    balanceAfter: row.balance_after,
    type: row.type,
    cvId: row.cv_id,
    targetUserId: row.target_user_id,
    description: row.description,
    createdAt: row.created_at,
  }))
}
