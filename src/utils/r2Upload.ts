// ============================================================================
// CLIENT-SIDE AUTOMATIC CLOUDFLARE R2 UPLOAD ROUTER
// Routes NEW videos (any size) and files >= 1 MB directly to Cloudflare R2 via
// server-signed presigned PUT / multipart URLs (never through Vercel bodies).
// Keeps non-video files < 1 MB and existing Supabase files untouched.
// ============================================================================

import { supabase, getAuthenticatedBearerHeaders } from './supabase';

export const R2_MIN_FILE_BYTES = 1_048_576; // 1 MB exact
export const R2_MULTIPART_THRESHOLD_BYTES = 20 * 1024 * 1024; // 20 MB

export type R2Section = 'projects' | 'blog' | 'messages' | 'engineering_hub';

export type R2StorageProvider = 'cloudflare_r2' | 'supabase';

export interface R2StatusResponse {
  configured: boolean;
  missing: string[];
  hasPublicBaseUrl: boolean;
  minFileBytes: number;
  maxUploadBytes: number;
  multipartPartSize: number;
  prefixes: Record<R2Section, string>;
}

export interface R2UploadMetadata {
  storage_provider: 'cloudflare_r2';
  bucket_name: string;
  bucket_key: string;
  mime_type: string;
  size_bytes: number;
  visibility: 'public' | 'private';
  owner_id: string | null;
  upload_status: 'completed' | 'pending_approval';
}

export interface R2UploadResult {
  publicUrl: string;
  storagePath: string;
  fileName: string;
  fileSize: string;
  isVideo: boolean;
  metadata: R2UploadMetadata;
  cleanupToken: string;
  accessToken: string | null;
}

const VIDEO_EXT_REGEX = /\.(mp4|mov|webm|m4v|mkv|avi|3gp|mpeg|mpg|mts|m2ts|ts|wmv|flv|ogv)$/i;

export function inferMimeTypeFromFile(fileOrBlob: File | Blob, fileName: string): string {
  const rawType = String(fileOrBlob.type || '').trim();
  if (rawType && rawType !== 'application/octet-stream') return rawType;
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mkv')) return 'video/x-matroska';
  if (lower.endsWith('.avi')) return 'video/x-msvideo';
  if (lower.endsWith('.ogv')) return 'video/ogg';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.zip')) return 'application/zip';
  if (lower.endsWith('.rar')) return 'application/vnd.rar';
  if (lower.endsWith('.7z')) return 'application/x-7z-compressed';
  if (lower.endsWith('.step') || lower.endsWith('.stp')) return 'model/step';
  if (lower.endsWith('.stl')) return 'model/stl';
  if (lower.endsWith('.iges') || lower.endsWith('.igs')) return 'model/iges';
  if (lower.endsWith('.dwg')) return 'application/acad';
  if (lower.endsWith('.dxf')) return 'application/dxf';
  if (lower.endsWith('.docx'))
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (lower.endsWith('.doc')) return 'application/msword';
  if (lower.endsWith('.pptx'))
    return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  if (lower.endsWith('.ppt')) return 'application/vnd.ms-powerpoint';
  if (lower.endsWith('.xlsx'))
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (lower.endsWith('.xls')) return 'application/vnd.ms-excel';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  return 'application/octet-stream';
}

export function isVideoFile(fileOrBlob: File | Blob, fileName: string): boolean {
  const mime = String(fileOrBlob.type || '').toLowerCase().trim();
  if (mime.startsWith('video/')) return true;
  return VIDEO_EXT_REGEX.test(String(fileName || ''));
}

/**
 * Automatic Upload Routing rule:
 * - Video (any size) -> Cloudflare R2
 * - Document, CAD, archive, or other file >= 1 MB (1,048,576 bytes) -> Cloudflare R2
 * - Non-video files < 1 MB -> stay on existing Supabase Storage flow
 */
export function shouldRouteToR2(fileOrBlob: File | Blob, fileName: string): boolean {
  if (!fileOrBlob) return false;
  if (isVideoFile(fileOrBlob, fileName)) return true;
  return fileOrBlob.size >= R2_MIN_FILE_BYTES;
}

export function isR2BucketKey(value?: string | null): boolean {
  if (!value || typeof value !== 'string') return false;
  return (
    value.startsWith('projects/') ||
    value.startsWith('blog/') ||
    value.startsWith('messages/') ||
    value.startsWith('engineering hub/')
  );
}

export function formatR2Bytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

let cachedR2Status: { data: R2StatusResponse; fetchedAt: number } | null = null;
const R2_STATUS_TTL_MS = 30_000;

export async function fetchR2Status(force = false): Promise<R2StatusResponse | null> {
  if (!force && cachedR2Status && Date.now() - cachedR2Status.fetchedAt < R2_STATUS_TTL_MS) {
    return cachedR2Status.data;
  }
  try {
    const resp = await fetch('/api/r2/status', {
      method: 'GET',
      cache: 'no-store',
    });
    if (!resp.ok) return null;
    const json = await resp.json().catch(() => null);
    if (!json || typeof json.configured !== 'boolean') return null;
    const status: R2StatusResponse = {
      configured: json.configured,
      missing: Array.isArray(json.missing) ? json.missing : [],
      hasPublicBaseUrl: Boolean(json.hasPublicBaseUrl),
      minFileBytes: Number(json.minFileBytes) || R2_MIN_FILE_BYTES,
      maxUploadBytes: Number(json.maxUploadBytes) || 2 * 1024 * 1024 * 1024,
      multipartPartSize: Number(json.multipartPartSize) || 8 * 1024 * 1024,
      prefixes: json.prefixes || {
        projects: 'projects/',
        blog: 'blog/',
        messages: 'messages/',
        engineering_hub: 'engineering hub/',
      },
    };
    cachedR2Status = { data: status, fetchedAt: Date.now() };
    return status;
  } catch {
    return null;
  }
}

function putBlobWithProgress(params: {
  url: string;
  body: Blob;
  contentType?: string;
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number) => void;
}): Promise<{ status: number; etag: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', params.url, true);
    if (params.contentType) {
      xhr.setRequestHeader('Content-Type', params.contentType);
    }

    const onAbort = () => {
      try {
        xhr.abort();
      } catch {}
      reject(new DOMException('Upload cancelled', 'AbortError'));
    };

    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
        return;
      }
      params.signal.addEventListener('abort', onAbort, { once: true });
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && params.onProgress) {
        params.onProgress(ev.loaded, ev.total);
      }
    };

    xhr.onload = () => {
      params.signal?.removeEventListener('abort', onAbort);
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag = xhr.getResponseHeader('ETag') || xhr.getResponseHeader('etag') || '';
        resolve({ status: xhr.status, etag });
      } else {
        reject(new Error(`Cloudflare R2 upload failed (HTTP ${xhr.status}).`));
      }
    };

    xhr.onerror = () => {
      params.signal?.removeEventListener('abort', onAbort);
      reject(new Error('Network error uploading directly to Cloudflare R2. Check R2 CORS settings.'));
    };

    xhr.ontimeout = () => {
      params.signal?.removeEventListener('abort', onAbort);
      reject(new Error('Cloudflare R2 upload timed out.'));
    };

    xhr.timeout = 10 * 60 * 1000;
    xhr.send(params.body);
  });
}

async function getOptionalAuthHeaders(): Promise<Record<string, string>> {
  try {
    return await getAuthenticatedBearerHeaders();
  } catch {
    return {};
  }
}

/**
 * Deletes an R2 object. Used both for orphan cleanup (with cleanupToken)
 * and Admin Dashboard deletion (with authenticated AAL2 Bearer token).
 */
export async function deleteR2Object(params: {
  bucketKey: string;
  cleanupToken?: string;
}): Promise<boolean> {
  if (!params.bucketKey || !isR2BucketKey(params.bucketKey)) return false;
  try {
    const authHeaders = params.cleanupToken ? {} : await getOptionalAuthHeaders();
    const resp = await fetch('/api/r2/delete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify({
        bucketKey: params.bucketKey,
        ...(params.cleanupToken ? { cleanupToken: params.cleanupToken } : {}),
      }),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

export async function cleanupOrphanedR2Object(
  result?: Pick<R2UploadResult, 'metadata' | 'cleanupToken'> | null
): Promise<void> {
  if (!result?.metadata?.bucket_key || !result?.cleanupToken) return;
  await deleteR2Object({
    bucketKey: result.metadata.bucket_key,
    cleanupToken: result.cleanupToken,
  }).catch(() => {});
}

// Short-lived cache for signed private R2 access URLs
const signedUrlCache = new Map<string, { url: string; expiresAt: number }>();

export async function resolveR2AccessUrl(params: {
  bucketKey: string;
  fileName?: string;
  mimeType?: string;
  download?: boolean;
  conversationId?: string;
  visitorId?: string;
  email?: string;
  accessToken?: string | null;
}): Promise<string> {
  const { bucketKey, download = false } = params;
  const cacheKey = `${bucketKey}|${download ? 'dl' : 'view'}|${params.conversationId || ''}`;
  const cached = signedUrlCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return cached.url;
  }

  const authHeaders = await getOptionalAuthHeaders();
  const resp = await fetch('/api/r2/access', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify({
      bucketKey,
      fileName: params.fileName,
      mimeType: params.mimeType,
      download,
      conversationId: params.conversationId,
      visitorId: params.visitorId,
      email: params.email,
      accessToken: params.accessToken || undefined,
    }),
  });

  const json = await resp.json().catch(() => null);
  if (!resp.ok || !json?.success || !json?.url) {
    throw new Error(json?.message || 'Unable to authorize Cloudflare R2 file access.');
  }

  const expiresInMs = (Number(json.expiresIn) || 900) * 1000;
  signedUrlCache.set(cacheKey, {
    url: json.url,
    expiresAt: Date.now() + expiresInMs,
  });
  return json.url;
}

export async function uploadFileDirectToR2(params: {
  section: R2Section;
  file: File | Blob;
  fileName: string;
  subFolder?: string;
  conversationId?: string;
  pendingApproval?: boolean;
  onProgress?: (percent: number, stage: string) => void;
  signal?: AbortSignal;
}): Promise<R2UploadResult> {
  const { section, file, fileName, subFolder, conversationId, onProgress, signal } = params;
  const mimeType = inferMimeTypeFromFile(file, fileName);
  const video = isVideoFile(file, fileName);
  const authHeaders = await getOptionalAuthHeaders();

  if (signal?.aborted) {
    throw new DOMException('Upload cancelled', 'AbortError');
  }

  onProgress?.(4, 'Preparing Cloudflare R2 upload...');

  const useMultipart = file.size >= R2_MULTIPART_THRESHOLD_BYTES;

  if (!useMultipart) {
    const presignResp = await fetch('/api/r2/presign', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify({
        section,
        fileName,
        mimeType,
        sizeBytes: file.size,
        subFolder,
        conversationId,
      }),
      signal,
    });
    const presignJson = await presignResp.json().catch(() => null);
    if (!presignResp.ok || !presignJson?.success || !presignJson?.uploadUrl) {
      const missingList = Array.isArray(presignJson?.missing) && presignJson.missing.length > 0
        ? ` Missing: ${presignJson.missing.join(', ')}.`
        : '';
      throw new Error(
        (presignJson?.message || `Failed to prepare R2 upload (HTTP ${presignResp.status}).`) +
          missingList
      );
    }

    await putBlobWithProgress({
      url: presignJson.uploadUrl,
      body: file,
      contentType: presignJson.mimeType || mimeType,
      signal,
      onProgress: (loaded, total) => {
        const pct = total > 0 ? 8 + Math.round((loaded / total) * 86) : 50;
        onProgress?.(pct, `Uploading to R2 (${Math.round((loaded / Math.max(1, total)) * 100)}%)...`);
      },
    });

    const isPrivate = presignJson.visibility === 'private';
    let resolvedUrl = presignJson.publicUrl || '';
    if (!isPrivate && !resolvedUrl) {
      try {
        resolvedUrl = await resolveR2AccessUrl({
          bucketKey: presignJson.bucketKey,
          fileName,
          mimeType: presignJson.mimeType || mimeType,
        });
      } catch {}
    }

    const result: R2UploadResult = {
      publicUrl: isPrivate ? '' : resolvedUrl,
      storagePath: presignJson.bucketKey,
      fileName,
      fileSize: formatR2Bytes(file.size),
      isVideo: video,
      metadata: {
        storage_provider: 'cloudflare_r2',
        bucket_name: presignJson.bucketName,
        bucket_key: presignJson.bucketKey,
        mime_type: presignJson.mimeType || mimeType,
        size_bytes: file.size,
        visibility: isPrivate ? 'private' : 'public',
        owner_id: presignJson.ownerId || null,
        upload_status: params.pendingApproval ? 'pending_approval' : 'completed',
      },
      cleanupToken: presignJson.cleanupToken,
      accessToken: presignJson.accessToken || null,
    };

    onProgress?.(98, 'Uploaded to Cloudflare R2');
    return result;
  }

  // ---- MULTIPART DIRECT BROWSER -> R2 UPLOAD (for files >= 20 MB) ----
  const initResp = await fetch('/api/r2/multipart/init', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify({
      section,
      fileName,
      mimeType,
      sizeBytes: file.size,
      subFolder,
      conversationId,
    }),
    signal,
  });
  const initJson = await initResp.json().catch(() => null);
  if (!initResp.ok || !initJson?.success || !initJson?.uploadId) {
    const missingList = Array.isArray(initJson?.missing) && initJson.missing.length > 0
      ? ` Missing: ${initJson.missing.join(', ')}.`
      : '';
    throw new Error(
      (initJson?.message || `Failed to start R2 multipart upload (HTTP ${initResp.status}).`) +
        missingList
    );
  }

  const bucketKey: string = initJson.bucketKey;
  const uploadId: string = initJson.uploadId;
  const cleanupToken: string = initJson.cleanupToken;
  const partSize: number = Number(initJson.partSize) || 8 * 1024 * 1024;
  const totalParts = Math.max(1, Math.ceil(file.size / partSize));
  const uploadedBytesByPart = new Array<number>(totalParts).fill(0);
  const completedParts: Array<{ partNumber: number; etag: string }> = [];

  const updateTotalProgress = () => {
    const loaded = uploadedBytesByPart.reduce((sum, n) => sum + n, 0);
    const ratio = Math.min(1, loaded / Math.max(1, file.size));
    onProgress?.(8 + Math.round(ratio * 86), `Uploading to R2 (${Math.round(ratio * 100)}%)...`);
  };

  try {
    let nextIdx = 0;
    const concurrency = Math.min(3, totalParts);

    const worker = async () => {
      while (true) {
        const i = nextIdx++;
        if (i >= totalParts) return;
        if (signal?.aborted) throw new DOMException('Upload cancelled', 'AbortError');
        const partNumber = i + 1;
        const start = i * partSize;
        const end = Math.min(file.size, start + partSize);
        const chunk = file.slice(start, end);

        let lastErr: Error | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (signal?.aborted) throw new DOMException('Upload cancelled', 'AbortError');
          try {
            const signResp = await fetch('/api/r2/multipart/sign-part', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...authHeaders,
              },
              body: JSON.stringify({ bucketKey, uploadId, partNumber, cleanupToken }),
              signal,
            });
            const signJson = await signResp.json().catch(() => null);
            if (!signResp.ok || !signJson?.uploadUrl) {
              throw new Error(signJson?.message || `Failed to sign part ${partNumber}.`);
            }
            const putRes = await putBlobWithProgress({
              url: signJson.uploadUrl,
              body: chunk,
              signal,
              onProgress: (loaded) => {
                uploadedBytesByPart[i] = loaded;
                updateTotalProgress();
              },
            });
            if (!putRes.etag) {
              throw new Error(`Missing ETag header from R2 for part ${partNumber}. Ensure ETag is exposed in R2 CORS.`);
            }
            uploadedBytesByPart[i] = chunk.size;
            updateTotalProgress();
            completedParts.push({ partNumber, etag: putRes.etag });
            lastErr = null;
            break;
          } catch (err: any) {
            if (err?.name === 'AbortError' || signal?.aborted) throw err;
            lastErr = err instanceof Error ? err : new Error(String(err));
            if (attempt < 2) {
              await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
            }
          }
        }
        if (lastErr) throw lastErr;
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    onProgress?.(95, 'Finalizing R2 upload...');
    const completeResp = await fetch('/api/r2/multipart/complete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify({
        bucketKey,
        uploadId,
        cleanupToken,
        parts: completedParts.sort((a, b) => a.partNumber - b.partNumber),
      }),
      signal,
    });
    const completeJson = await completeResp.json().catch(() => null);
    if (!completeResp.ok || !completeJson?.success) {
      throw new Error(completeJson?.message || 'Failed to finalize R2 multipart upload.');
    }

    const isPrivate = completeJson.visibility === 'private';
    let resolvedUrl = completeJson.publicUrl || '';
    if (!isPrivate && !resolvedUrl) {
      try {
        resolvedUrl = await resolveR2AccessUrl({
          bucketKey,
          fileName,
          mimeType: initJson.mimeType || mimeType,
        });
      } catch {}
    }

    onProgress?.(98, 'Uploaded to Cloudflare R2');
    return {
      publicUrl: isPrivate ? '' : resolvedUrl,
      storagePath: bucketKey,
      fileName,
      fileSize: formatR2Bytes(file.size),
      isVideo: video,
      metadata: {
        storage_provider: 'cloudflare_r2',
        bucket_name: initJson.bucketName,
        bucket_key: bucketKey,
        mime_type: initJson.mimeType || mimeType,
        size_bytes: file.size,
        visibility: isPrivate ? 'private' : 'public',
        owner_id: initJson.ownerId || null,
        upload_status: params.pendingApproval ? 'pending_approval' : 'completed',
      },
      cleanupToken,
      accessToken: completeJson.accessToken || initJson.accessToken || null,
    };
  } catch (err) {
    // Abort incomplete multipart upload so orphaned parts never accumulate in R2
    void fetch('/api/r2/multipart/abort', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ bucketKey, uploadId, cleanupToken }),
    }).catch(() => {});
    throw err;
  }
}

/**
 * Best-effort audit record write to public.r2_media_objects after upload succeeds.
 * Does not block publishing if the optional SQL migration has not yet been executed.
 */
export async function recordR2MediaObjectInSupabase(params: {
  section: R2Section;
  entityId?: string;
  fileName: string;
  publicUrl?: string | null;
  metadata: R2UploadMetadata;
  cleanupToken?: string;
}): Promise<{ ok: boolean; error?: string }> {
  try {
    const payload = {
      section: params.section,
      entity_id: params.entityId || null,
      file_name: params.fileName,
      storage_provider: params.metadata.storage_provider,
      bucket_name: params.metadata.bucket_name,
      bucket_key: params.metadata.bucket_key,
      mime_type: params.metadata.mime_type,
      size_bytes: params.metadata.size_bytes,
      visibility: params.metadata.visibility,
      owner_id: params.metadata.owner_id,
      upload_status: params.metadata.upload_status,
      public_url: params.metadata.visibility === 'private' ? null : params.publicUrl || null,
      updated_at: new Date().toISOString(),
    };
    const { error } = await supabase.from('r2_media_objects').insert(payload);
    if (error) {
      return { ok: false, error: error.message };
    }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Insert failed' };
  }
}
