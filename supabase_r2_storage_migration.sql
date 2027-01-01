-- ============================================================================
-- CLOUDFLARE R2 AUTOMATIC UPLOAD ROUTING MIGRATION (IDEMPOTENT)
-- ============================================================================
-- Safe to run multiple times in Supabase Dashboard -> SQL Editor.
-- Does NOT move, modify, or delete any existing files in Supabase Storage.
-- Adds R2 metadata columns to existing tables and creates r2_media_objects
-- with strict Row Level Security (RLS) policies for:
--   - Projects          (prefix: 'projects/')
--   - Blog / Articles   (prefix: 'blog/')
--   - Messaging         (prefix: 'messages/' — private signed access only)
--   - Engineering Hub   (prefix: 'engineering hub/' — visitor pending approval)
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. OWNER HELPER (Idempotent — matches existing portfolio owner policy)
CREATE OR REPLACE FUNCTION public.is_portfolio_owner()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT (
    auth.uid() IS NOT NULL
    AND COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) = false
    AND COALESCE(auth.jwt() ->> 'email', '') <> ''
    AND COALESCE(auth.jwt() ->> 'email', '') <> 'public_visitor@feslineguest.com'
  );
$$;

-- 2. EXTEND public.media_assets WITH R2 METADATA COLUMNS (Projects & Blog/Articles)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'media_assets'
  ) THEN
    ALTER TABLE public.media_assets ADD COLUMN IF NOT EXISTS storage_provider TEXT NOT NULL DEFAULT 'supabase';
    ALTER TABLE public.media_assets ADD COLUMN IF NOT EXISTS bucket_name TEXT;
    ALTER TABLE public.media_assets ADD COLUMN IF NOT EXISTS bucket_key TEXT;
    ALTER TABLE public.media_assets ADD COLUMN IF NOT EXISTS mime_type TEXT;
    ALTER TABLE public.media_assets ADD COLUMN IF NOT EXISTS size_bytes BIGINT;
    ALTER TABLE public.media_assets ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'public';
    ALTER TABLE public.media_assets ADD COLUMN IF NOT EXISTS owner_id TEXT;
    ALTER TABLE public.media_assets ADD COLUMN IF NOT EXISTS upload_status TEXT NOT NULL DEFAULT 'completed';
    CREATE INDEX IF NOT EXISTS idx_media_assets_r2_bucket_key
      ON public.media_assets (bucket_key)
      WHERE bucket_key IS NOT NULL;
  END IF;
END $$;

-- 3. EXTEND public.materials WITH R2 METADATA COLUMNS (Engineering Hub)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'materials'
  ) THEN
    ALTER TABLE public.materials ADD COLUMN IF NOT EXISTS storage_provider TEXT NOT NULL DEFAULT 'supabase';
    ALTER TABLE public.materials ADD COLUMN IF NOT EXISTS bucket_name TEXT;
    ALTER TABLE public.materials ADD COLUMN IF NOT EXISTS bucket_key TEXT;
    ALTER TABLE public.materials ADD COLUMN IF NOT EXISTS mime_type TEXT;
    ALTER TABLE public.materials ADD COLUMN IF NOT EXISTS size_bytes BIGINT;
    ALTER TABLE public.materials ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'public';
    ALTER TABLE public.materials ADD COLUMN IF NOT EXISTS upload_status TEXT NOT NULL DEFAULT 'completed';
    CREATE INDEX IF NOT EXISTS idx_materials_r2_bucket_key
      ON public.materials (bucket_key)
      WHERE bucket_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_materials_is_approved
      ON public.materials (is_approved, created_at DESC);
  END IF;
END $$;

-- 4. DEDICATED R2 MEDIA OBJECTS REGISTRY TABLE (Audit, Orphan Tracking & Admin Control)
CREATE TABLE IF NOT EXISTS public.r2_media_objects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  section TEXT NOT NULL CHECK (section IN ('projects', 'blog', 'messages', 'engineering_hub')),
  entity_id TEXT,
  file_name TEXT NOT NULL DEFAULT '',
  storage_provider TEXT NOT NULL DEFAULT 'cloudflare_r2' CHECK (storage_provider IN ('cloudflare_r2', 'supabase')),
  bucket_name TEXT NOT NULL,
  bucket_key TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'private')),
  owner_id TEXT,
  upload_status TEXT NOT NULL DEFAULT 'completed' CHECK (upload_status IN ('completed', 'pending_approval', 'uploading', 'failed')),
  public_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_messages_must_be_private CHECK (
    section <> 'messages' OR (visibility = 'private' AND public_url IS NULL)
  ),
  CONSTRAINT chk_r2_prefix_matches_section CHECK (
    (section = 'projects' AND bucket_key LIKE 'projects/%') OR
    (section = 'blog' AND bucket_key LIKE 'blog/%') OR
    (section = 'messages' AND bucket_key LIKE 'messages/%') OR
    (section = 'engineering_hub' AND bucket_key LIKE 'engineering hub/%')
  )
);

CREATE INDEX IF NOT EXISTS idx_r2_media_section_created
  ON public.r2_media_objects (section, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_r2_media_entity_id
  ON public.r2_media_objects (entity_id)
  WHERE entity_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_r2_media_status
  ON public.r2_media_objects (upload_status, created_at DESC);

-- 5. STRICT ROW LEVEL SECURITY ON public.r2_media_objects
ALTER TABLE public.r2_media_objects ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Read Public R2 Media Objects" ON public.r2_media_objects;
CREATE POLICY "Read Public R2 Media Objects"
ON public.r2_media_objects FOR SELECT TO public
USING (
  public.is_portfolio_owner()
  OR (visibility = 'public' AND upload_status = 'completed')
);

DROP POLICY IF EXISTS "Insert R2 Media Objects" ON public.r2_media_objects;
CREATE POLICY "Insert R2 Media Objects"
ON public.r2_media_objects FOR INSERT TO public
WITH CHECK (
  public.is_portfolio_owner()
  OR (section = 'messages' AND visibility = 'private' AND public_url IS NULL)
  OR (section = 'engineering_hub' AND visibility = 'public' AND upload_status = 'pending_approval')
  OR (section = 'blog' AND visibility = 'public' AND upload_status IN ('pending_approval', 'completed'))
);

DROP POLICY IF EXISTS "Owner Update R2 Media Objects" ON public.r2_media_objects;
CREATE POLICY "Owner Update R2 Media Objects"
ON public.r2_media_objects FOR UPDATE TO authenticated
USING (public.is_portfolio_owner())
WITH CHECK (public.is_portfolio_owner());

DROP POLICY IF EXISTS "Owner Delete R2 Media Objects" ON public.r2_media_objects;
CREATE POLICY "Owner Delete R2 Media Objects"
ON public.r2_media_objects FOR DELETE TO authenticated
USING (public.is_portfolio_owner());

-- 6. APPROVAL-GATED PUBLIC READ ON public.materials (Engineering Hub)
-- Existing approved rows remain visible; new pending visitor submissions are visible only to owner.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'materials'
  ) THEN
    DROP POLICY IF EXISTS "Allow public read access to engineering materials" ON public.materials;
    CREATE POLICY "Allow public read access to engineering materials"
    ON public.materials FOR SELECT TO public
    USING (
      COALESCE(is_approved, true) = true
      OR public.is_portfolio_owner()
    );
  END IF;
END $$;

-- 7. ENABLE REALTIME FOR r2_media_objects (Idempotent)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'r2_media_objects'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.r2_media_objects;
  END IF;
END $$;
