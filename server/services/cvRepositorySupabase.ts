import { supabase } from '../config/supabase.js'
import { calculateR2BucketUsage } from './r2Service.js'
import { buildFtsQuery } from '../utils/ftsQueryBuilder.js'


export interface CvRecord {
  id: string
  userId: string
  fileUrl: string
  objectKey: string
  fileName: string
  fileSize: number
  name: string
  email: string
  phone: string
  skills: string[]
  experience: string
  education: string
  rawText: string
  fileHash: string
  salary?: string
  location?: string
  uploaderEmail?: string
  createdAt: string
}

export interface SearchFilters {
  query: string
  name: string
  skill: string
  page: number
  pageSize: number
}

// Storage stats cache (same logic as before to save R2 API calls)
let cachedStorageBytes = 0
let lastStorageUpdate = 0
const DATA_CACHE_TTL = 24 * 60 * 60 * 1000 // 24 hours

/**
 * Sanitizes a value by removing null bytes (\u0000) which PostgreSQL does not support in text/jsonb fields.
 */
function sanitizeForPostgres(val: any): any {
  if (typeof val === 'string') {
    return val.replace(/\u0000/g, '')
  }
  if (Array.isArray(val)) {
    return val.map(sanitizeForPostgres)
  }
  if (typeof val === 'object' && val !== null) {
    const sanitized: any = {}
    for (const [key, value] of Object.entries(val)) {
      sanitized[key] = sanitizeForPostgres(value)
    }
    return sanitized
  }
  return val
}

export function invalidateStorageCache() {
  lastStorageUpdate = 0
}

export async function createCvDocument(data: Omit<CvRecord, 'createdAt'>): Promise<CvRecord | null> {
  const sanitizedData = sanitizeForPostgres(data)
  const { data: record, error } = await supabase
    .from('cvs')
    .insert({ ...sanitizedData, createdAt: new Date().toISOString() })
    .select()
    .single()

  if (error) {
    throw new Error(`Error creating CV document in Supabase: ${error.message}`)
  }
  invalidateStorageCache()
  return record as CvRecord
}

export async function getCvById(id: string): Promise<CvRecord | null> {
  const { data, error } = await supabase
    .from('cvs')
    .select('*')
    .eq('id', id)
    .maybeSingle()

  if (error && error.code !== 'PGRST116') {
    throw new Error(`Error getting CV by ID from Supabase: ${error.message}`)
  }
  return (data as CvRecord) ?? null
}

export async function findCvByHash(hash: string): Promise<Pick<CvRecord, 'id' | 'fileName'> | null> {
  const { data, error } = await supabase
    .from('cvs')
    .select('id, fileName')
    .eq('fileHash', hash)
    .limit(1)
    .maybeSingle()

  if (error && error.code !== 'PGRST116') {
    throw new Error(`Error finding CV by hash from Supabase: ${error.message}`)
  }
  return (data as Pick<CvRecord, 'id' | 'fileName'>) ?? null
}

export async function findCvsByHashes(hashes: string[]): Promise<string[]> {
  try {
    if (!hashes || hashes.length === 0) return []
    
    // Chunk hashes into safe batches of 100 to avoid GET request URI length limits in PostgREST
    const BATCH_SIZE = 100
    const batches: string[][] = []
    for (let i = 0; i < hashes.length; i += BATCH_SIZE) {
      batches.push(hashes.slice(i, i + BATCH_SIZE))
    }

    const results = await Promise.all(
      batches.map(async (batch) => {
        const { data, error } = await supabase
          .from('cvs')
          .select('fileHash')
          .in('fileHash', batch)

        if (error) throw error
        return (data || []).map((row: any) => row.fileHash)
      })
    )

    // Flatten results and return unique hashes
    const foundHashes = results.flat()
    return Array.from(new Set(foundHashes))
  } catch (error) {
    console.error('Error finding CVs by hashes from Supabase:', error)
    return []
  }
}

export async function findCvByPhone(phone: string): Promise<Pick<CvRecord, 'id' | 'fileName'> | null> {
  try {
    const { data, error } = await supabase
      .from('cvs')
      .select('id, fileName')
      .eq('phone', phone)
      .limit(1)
      .maybeSingle()

    if (error) return null
    return data as Pick<CvRecord, 'id' | 'fileName'>
  } catch (error) {
    console.error('Error finding CV by phone from Supabase:', error)
    return null
  }
}

export async function listUserCvs(userId: string): Promise<CvRecord[]> {
  try {
    const { data, error } = await supabase
      .from('cvs')
      .select('*')
      .eq('userId', userId)
      .order('createdAt', { ascending: false })

    if (error) throw error
    return data as CvRecord[]
  } catch (error) {
    console.error('Error listing user CVs from Supabase:', error)
    return []
  }
}

export async function listCvsPaginated(
  filters: SearchFilters,
  forceRefresh = false
): Promise<{ items: CvRecord[]; total: number; totalStorageBytes: number }> {
  try {
    const now = Date.now()
    
    // 1. Build Search Query (Exclude heavy rawText to cut multi-item table payload by ~85%)
    let queryBuilder = supabase
      .from('cvs')
      .select('id, userId, uploaderEmail, fileUrl, objectKey, fileName, fileSize, name, email, phone, skills, experience, education, fileHash, salary, location, createdAt', { count: 'exact' })

    if (filters.query) {
      const ftsQuery = buildFtsQuery(filters.query)
      if (ftsQuery) {
        queryBuilder = queryBuilder.textSearch('search_vector', ftsQuery, {
          type: 'raw' as unknown as 'plain',
          config: 'english'
        })
      }
    }

    if (filters.name) {
      queryBuilder = queryBuilder.ilike('name', `%${filters.name}%`)
    }

    if (filters.skill) {
      queryBuilder = queryBuilder.contains('skills', [filters.skill])
    }

    // 2. Add Pagination & Sorting
    const from = (filters.page - 1) * filters.pageSize
    const to = from + filters.pageSize - 1

    const startTime = performance.now()
    const { data, count, error } = await queryBuilder
      .order('createdAt', { ascending: false })
      .range(from, to)
    const duration = (performance.now() - startTime).toFixed(2)

    if (error) throw error

    console.log(`⏱️ [Supabase] listCvsPaginated took ${duration}ms (total: ${count})`)

    // 3. Fast Database Storage Calculation (Avoid 1000-row PostgREST truncation)
    const useStorageCache = !forceRefresh && lastStorageUpdate > 0 && (now - lastStorageUpdate < DATA_CACHE_TTL)
    if (!useStorageCache) {
      try {
        let totalBytes = 0
        const BATCH = 1000
        let offset = 0
        while (true) {
          const { data: sumRows, error: sumError } = await supabase
            .from('cvs')
            .select('fileSize')
            .range(offset, offset + BATCH - 1)
          if (sumError) throw sumError
          if (!sumRows || sumRows.length === 0) break
          for (const row of sumRows) {
            totalBytes += Number((row as { fileSize?: number }).fileSize) || 0
          }
          if (sumRows.length < BATCH) break
          offset += BATCH
        }
        cachedStorageBytes = totalBytes
      } catch {
        cachedStorageBytes = await calculateR2BucketUsage().catch(() => 0)
      }
      lastStorageUpdate = now
    }

    return {
      items: (data || []) as CvRecord[],
      total: count || 0,
      totalStorageBytes: cachedStorageBytes,
    }
  } catch (error) {
    console.error('Error listing paginated CVs from Supabase:', error)
    throw error
  }
}

export async function listAllCvs(): Promise<CvRecord[]> {
  try {
    const { data, error } = await supabase
      .from('cvs')
      .select('*')
      .limit(100)
    
    if (error) throw error
    return data as CvRecord[]
  } catch (error) {
    console.error('Error listing all CVs from Supabase:', error)
    return []
  }
}

export async function updateCvDocument(id: string, updates: Partial<CvRecord>): Promise<CvRecord | null> {
  const sanitizedUpdates = sanitizeForPostgres(updates)
  const { data, error } = await supabase
    .from('cvs')
    .update(sanitizedUpdates)
    .eq('id', id)
    .select()
    .single()

  if (error) {
    throw new Error(`Error updating CV in Supabase: ${error.message}`)
  }
  invalidateStorageCache()
  return data as CvRecord
}

export async function deleteCvById(id: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('cvs')
    .delete()
    .eq('id', id)
    .select('id')

  if (error) {
    throw new Error(`Error deleting CV from Supabase: ${error.message}`)
  }
  invalidateStorageCache()
  return Boolean(data && data.length > 0)
}
