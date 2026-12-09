-- ==============================================================================
-- Jobusiness: Performance Indexes for CV Duplicate Checks and Lookups
-- Run this in your Supabase SQL Editor to make hash and phone checks instantaneous
-- ==============================================================================

-- 1. Index on fileHash for instant duplicate screening during upload
CREATE INDEX IF NOT EXISTS idx_cvs_file_hash ON public.cvs("fileHash");

-- 2. Index on phone number for phone duplicate detection
CREATE INDEX IF NOT EXISTS idx_cvs_phone ON public.cvs(phone);

-- 3. Index on userId for fast candidate filtering by owner
CREATE INDEX IF NOT EXISTS idx_cvs_user_id ON public.cvs("userId");

-- 4. Composite index on createdAt for fast library pagination
CREATE INDEX IF NOT EXISTS idx_cvs_created_at_desc ON public.cvs("createdAt" DESC);

-- 5. Trigram GIN index on name for fast ILIKE '%...%' searches
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS idx_cvs_name_trgm ON public.cvs USING GIN (name gin_trgm_ops);

-- 6. GIN index on skills array for fast containment (@>) queries
CREATE INDEX IF NOT EXISTS idx_cvs_skills_gin ON public.cvs USING GIN (skills);
