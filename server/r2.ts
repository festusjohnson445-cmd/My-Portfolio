import crypto from 'crypto';
import type express from 'express';

// ============================================================================
// CLOUDFLARE R2 S3-COMPATIBLE SIGNING & UPLOAD ROUTING (SERVER-ONLY)
// Zero external SDK dependency — pure Node crypto AWS Signature V4.
// All R2 credentials are read strictly from process.env on the server.
// ============================================================================

export const R2_MIN_FILE_BYTES = 1_048_576; // 1 MB exact threshold
export const R2_DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB safety cap
export const R2_MULTIPART_PART_SIZE = 8 * 1024 * 1024; // 8 MB parts

export type R2Section = 'projects' | 'blog' | 'messages' | 'engineering_hub';

export const R2_SECTION_PREFIXES: Record<R2Section, string> = {
  projects: 'projects/',
  blog: 'blog/',
  messages: 'messages/',
  engineering_hub: 'engineering hub/',
};

const ALL_ALLOWED_PREFIXES = Object.values(R2_SECTION_PREFIXES);

const VIDEO_EXTENSIONS = new Set([
  'mp4',
  'mov',
  'webm',
  'm4v',
  'mkv',
  'avi',
  '3gp',
  'mpeg',
  'mpg',
  'mts',
  'm2ts',
  'ts',
  'wmv',
  'flv',
  'ogv',
]);

const BLOCKED_EXTENSIONS = new Set([
  'exe',
  'msi',
  'bat',
  'cmd',
  'com',
  'scr',
  'pif',
  'ps1',
  'vbs',
  'vbe',
  'jse',
  'wsf',
  'wsh',
  'sh',
  'bash',
  'zsh',
  'php',
  'phtml',
  'jsp',
  'asp',
  'aspx',
  'cgi',
  'pl',
  'dll',
  'so',
  'dylib',
  'html',
  'htm',
  'xhtml',
]);

const BLOCKED_MIME_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'application/x-msdownload',
  'application/x-msdos-program',
  'application/x-sh',
  'application/x-csh',
  'application/x-php',
  'text/x-php',
  'application/x-httpd-php',
  'text/javascript',
  'application/javascript',
]);

const INLINE_SAFE_CONTENT_PREFIXES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'video/', 'audio/'];

interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  publicBaseUrl: string;
  endpointHost: string;
  maxUploadBytes: number;
}

function cleanEnv(raw?: string): string {
  return String(raw || '')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .trim();
}

export function getR2ConfigStatus(): {
  configured: boolean;
  missing: string[];
  bucketName: string | null;
  hasPublicBaseUrl: boolean;
  maxUploadBytes: number;
} {
  const accountId = cleanEnv(process.env.R2_ACCOUNT_ID);
  const accessKeyId = cleanEnv(process.env.R2_ACCESS_KEY_ID);
  const secretAccessKey = cleanEnv(process.env.R2_SECRET_ACCESS_KEY);
  const bucketName = cleanEnv(process.env.R2_BUCKET_NAME);
  const publicBaseUrl = cleanEnv(process.env.R2_PUBLIC_BASE_URL);
  const rawMax = Number(cleanEnv(process.env.R2_MAX_UPLOAD_BYTES));
  const maxUploadBytes =
    Number.isFinite(rawMax) && rawMax >= R2_MIN_FILE_BYTES ? rawMax : R2_DEFAULT_MAX_UPLOAD_BYTES;

  const missing: string[] = [];
  if (!accountId) missing.push('R2_ACCOUNT_ID');
  if (!accessKeyId) missing.push('R2_ACCESS_KEY_ID');
  if (!secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY');
  if (!bucketName) missing.push('R2_BUCKET_NAME');

  return {
    configured: missing.length === 0,
    missing,
    bucketName: bucketName || null,
    hasPublicBaseUrl: Boolean(publicBaseUrl && /^https:\/\//i.test(publicBaseUrl)),
    maxUploadBytes,
  };
}

function loadR2Config(): R2Config | null {
  const status = getR2ConfigStatus();
  if (!status.configured) return null;
  const accountId = cleanEnv(process.env.R2_ACCOUNT_ID);
  const accessKeyId = cleanEnv(process.env.R2_ACCESS_KEY_ID);
  const secretAccessKey = cleanEnv(process.env.R2_SECRET_ACCESS_KEY);
  const bucketName = cleanEnv(process.env.R2_BUCKET_NAME);
  const rawPublic = cleanEnv(process.env.R2_PUBLIC_BASE_URL).replace(/\/+$/, '');
  const publicBaseUrl = /^https:\/\//i.test(rawPublic) ? rawPublic : '';

  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucketName,
    publicBaseUrl,
    endpointHost: `${accountId}.r2.cloudflarestorage.com`,
    maxUploadBytes: status.maxUploadBytes,
  };
}

// ============================================================================
// RFC 3986 & AWS SIGNATURE V4 HELPERS
// ============================================================================

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function encodeCanonicalPath(bucket: string, key: string): string {
  const encBucket = encodeRfc3986(bucket);
  const encKey = key
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
  return `/${encBucket}/${encKey}`;
}

function buildPublicObjectUrl(config: R2Config, key: string): string | null {
  if (!config.publicBaseUrl) return null;
  if (key.startsWith(R2_SECTION_PREFIXES.messages)) return null; // Never expose private messages publicly
  const encodedKey = key
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
  return `${config.publicBaseUrl}/${encodedKey}`;
}

function sha256Hex(data: string | Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function deriveSigningKey(secretAccessKey: string, dateStamp: string, region = 'auto', service = 's3'): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

function createPresignedR2Url(params: {
  config: R2Config;
  method: 'GET' | 'PUT' | 'DELETE' | 'HEAD';
  key: string;
  expiresSeconds: number;
  queryParams?: Record<string, string>;
}): string {
  const { config, method, key, expiresSeconds } = params;
  const now = new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);
  const region = 'auto';
  const service = 's3';
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const clampedExpires = Math.max(60, Math.min(604800, Math.floor(expiresSeconds)));

  const qp: Record<string, string> = {
    ...(params.queryParams || {}),
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${config.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(clampedExpires),
    'X-Amz-SignedHeaders': 'host',
  };

  const canonicalQuery = Object.keys(qp)
    .map((k) => [encodeRfc3986(k), encodeRfc3986(qp[k])] as const)
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const canonicalUri = encodeCanonicalPath(config.bucketName, key);
  const canonicalHeaders = `host:${config.endpointHost}\n`;
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = deriveSigningKey(config.secretAccessKey, dateStamp, region, service);
  const signature = crypto
    .createHmac('sha256', signingKey)
    .update(stringToSign, 'utf8')
    .digest('hex');

  return `https://${config.endpointHost}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

async function signedR2Fetch(params: {
  config: R2Config;
  method: 'POST' | 'DELETE' | 'HEAD' | 'GET';
  key: string;
  queryParams?: Record<string, string>;
  body?: string;
  contentType?: string;
  timeoutMs?: number;
}): Promise<Response> {
  const { config, method, key, contentType, timeoutMs = 20_000 } = params;
  const bodyStr = params.body ?? '';
  const bodyHash = sha256Hex(bodyStr);
  const now = new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);
  const region = 'auto';
  const service = 's3';
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;

  const qp = params.queryParams || {};
  const canonicalQuery = Object.keys(qp)
    .map((k) => [encodeRfc3986(k), encodeRfc3986(qp[k])] as const)
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const canonicalUri = encodeCanonicalPath(config.bucketName, key);

  const headersToSign: Record<string, string> = {
    host: config.endpointHost,
    'x-amz-content-sha256': bodyHash,
    'x-amz-date': amzDate,
  };
  if (contentType) {
    headersToSign['content-type'] = contentType;
  }

  const sortedHeaderNames = Object.keys(headersToSign).sort();
  const canonicalHeaders = sortedHeaderNames.map((h) => `${h}:${headersToSign[h]}\n`).join('');
  const signedHeaders = sortedHeaderNames.join(';');

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    bodyHash,
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = deriveSigningKey(config.secretAccessKey, dateStamp, region, service);
  const signature = crypto
    .createHmac('sha256', signingKey)
    .update(stringToSign, 'utf8')
    .digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const reqHeaders: Record<string, string> = {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': bodyHash,
    Authorization: authorization,
  };
  if (contentType) {
    reqHeaders['Content-Type'] = contentType;
  }

  const url = `https://${config.endpointHost}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ''}`;

  return fetch(url, {
    method,
    headers: reqHeaders,
    body: bodyStr && method === 'POST' ? bodyStr : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

// ============================================================================
// HMAC TOKENS (ORPHAN CLEANUP & SENDER IMMEDIATE PRIVATE PREVIEW)
// ============================================================================

const EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');

function getTokenSecret(): string {
  return (
    cleanEnv(process.env.R2_TOKEN_SECRET) ||
    cleanEnv(process.env.R2_SECRET_ACCESS_KEY) ||
    EPHEMERAL_FALLBACK_SECRET
  );
}

interface SignedKeyTokenPayload {
  bucketKey: string;
  purpose: 'cleanup' | 'private_access';
  exp: number;
}

function signKeyToken(bucketKey: string, purpose: 'cleanup' | 'private_access', ttlSeconds: number): string {
  const payload: SignedKeyTokenPayload = {
    bucketKey,
    purpose,
    exp: Date.now() + ttlSeconds * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getTokenSecret()).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyKeyToken(
  token: unknown,
  expectedBucketKey: string,
  expectedPurpose: 'cleanup' | 'private_access'
): boolean {
  if (typeof token !== 'string' || !token.includes('.')) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return false;
  const expectedSig = crypto.createHmac('sha256', getTokenSecret()).update(encoded).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SignedKeyTokenPayload;
    return (
      parsed.purpose === expectedPurpose &&
      parsed.bucketKey === expectedBucketKey &&
      typeof parsed.exp === 'number' &&
      parsed.exp > Date.now()
    );
  } catch {
    return false;
  }
}

// ============================================================================
// VALIDATION & SANITIZATION
// ============================================================================

export function isVideoMimeOrName(mimeType: string, fileName: string): boolean {
  const lowerMime = String(mimeType || '').toLowerCase().trim();
  if (lowerMime.startsWith('video/')) return true;
  const ext = getFileExtension(fileName);
  return VIDEO_EXTENSIONS.has(ext);
}

function getFileExtension(fileName: string): string {
  const base = String(fileName || '').split(/[\\/]/).pop() || '';
  const idx = base.lastIndexOf('.');
  if (idx <= 0) return '';
  return base.slice(idx + 1).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function sanitizeFileName(raw: string): string {
  const base = String(raw || 'file').split(/[\\/]/).pop() || 'file';
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 140);
  return cleaned || 'file';
}

function sanitizeSubfolder(raw?: string): string {
  const cleaned = String(raw || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim().replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+$/, ''))
    .filter((s) => s && s !== '.' && s !== '..')
    .slice(0, 3)
    .join('/');
  return cleaned;
}

function isSafeIdValue(val: unknown): val is string {
  return typeof val === 'string' && /^[a-zA-Z0-9._:-]{1,160}$/.test(val.trim());
}

export function isSafeR2BucketKey(key: unknown): key is string {
  if (typeof key !== 'string') return false;
  if (!key || key.length > 512) return false;
  if (key.startsWith('/') || key.endsWith('/')) return false;
  if (key.includes('..') || key.includes('\\') || key.includes('//')) return false;
  if (/[\u0000-\u001f\u007f]/.test(key)) return false;
  return ALL_ALLOWED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function parseSection(raw: unknown): R2Section | null {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'projects' || s === 'project') return 'projects';
  if (s === 'blog' || s === 'articles' || s === 'article') return 'blog';
  if (s === 'messages' || s === 'messaging' || s === 'chat') return 'messages';
  if (s === 'engineering_hub' || s === 'engineering hub' || s === 'engineering-hub' || s === 'materials' || s === 'hub') {
    return 'engineering_hub';
  }
  return null;
}

function validateFileEligibility(params: {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  maxUploadBytes: number;
}): { ok: true; safeMime: string; safeName: string; isVideo: boolean } | { ok: false; status: number; message: string } {
  const safeName = sanitizeFileName(params.fileName);
  const ext = getFileExtension(safeName);
  const lowerMime = String(params.mimeType || '').toLowerCase().trim();
  const safeMime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(lowerMime)
    ? lowerMime
    : 'application/octet-stream';

  if (BLOCKED_EXTENSIONS.has(ext) || BLOCKED_MIME_TYPES.has(safeMime)) {
    return {
      ok: false,
      status: 400,
      message: `File type ".${ext || safeMime}" is not permitted for upload.`,
    };
  }

  const size = Number(params.sizeBytes);
  if (!Number.isFinite(size) || size <= 0) {
    return { ok: false, status: 400, message: 'Invalid file size.' };
  }
  if (size > params.maxUploadBytes) {
    const maxMb = Math.round(params.maxUploadBytes / (1024 * 1024));
    return {
      ok: false,
      status: 413,
      message: `File exceeds the maximum allowed size of ${maxMb} MB.`,
    };
  }

  const isVideo = isVideoMimeOrName(safeMime, safeName);
  if (!isVideo && size < R2_MIN_FILE_BYTES) {
    return {
      ok: false,
      status: 400,
      message: 'Non-video files smaller than 1 MB stay on the existing Supabase Storage flow.',
    };
  }

  return { ok: true, safeMime, safeName, isVideo };
}

function buildObjectKey(params: {
  section: R2Section;
  fileName: string;
  conversationId?: string;
  subFolder?: string;
}): string {
  const prefix = R2_SECTION_PREFIXES[params.section];
  const unique = `${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  if (params.section === 'messages' && params.conversationId) {
    const sub = sanitizeSubfolder(params.subFolder);
    return sub
      ? `${prefix}${params.conversationId}/${sub}/${unique}_${params.fileName}`
      : `${prefix}${params.conversationId}/${unique}_${params.fileName}`;
  }
  const sub = sanitizeSubfolder(params.subFolder);
  return sub
    ? `${prefix}${sub}/${unique}_${params.fileName}`
    : `${prefix}${unique}_${params.fileName}`;
}

function escapeXml(val: string): string {
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function extractXmlTag(xml: string, tag: string): string | null {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i');
  const match = xml.match(re);
  return match ? match[1].trim() : null;
}

function sanitizeHeaderFileName(name: string): string {
  const safe = sanitizeFileName(name || 'download');
  return encodeRfc3986(safe);
}

// ============================================================================
// CORS ORIGIN ALLOWLIST (NO WILDCARD ON AUTHENTICATED R2 ENDPOINTS)
// ============================================================================

function getAllowedOrigins(): Set<string> {
  const allowed = new Set<string>([
    'https://my-portfolio-nine-tau-31.vercel.app',
  ]);
  const envUrls = [
    process.env.APP_URL,
    process.env.SITE_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : '',
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '',
    ...(cleanEnv(process.env.R2_ALLOWED_ORIGINS)
      ? cleanEnv(process.env.R2_ALLOWED_ORIGINS).split(',')
      : []),
  ];
  for (const raw of envUrls) {
    const cleaned = cleanEnv(raw).replace(/\/+$/, '');
    if (/^https?:\/\//i.test(cleaned)) {
      allowed.add(cleaned);
    }
  }
  if (process.env.NODE_ENV !== 'production') {
    allowed.add('http://localhost:3000');
    allowed.add('http://127.0.0.1:3000');
  }
  return allowed;
}

function applyR2Cors(req: express.Request, res: express.Response): boolean {
  const origin = String(req.headers.origin || '').trim();
  if (origin) {
    const host = String(req.headers.host || '').trim();
    const isSameHost =
      host && (origin === `https://${host}` || (process.env.NODE_ENV !== 'production' && origin === `http://${host}`));
    if (isSameHost || getAllowedOrigins().has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    } else if (req.method === 'OPTIONS') {
      res.status(403).end();
      return false;
    }
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return false;
  }
  return true;
}

// ============================================================================
// CONVERSATION OWNERSHIP CHECK FOR PRIVATE "messages/" ACCESS
// ============================================================================

async function verifyVisitorConversationAccess(params: {
  supabaseUrl: string;
  anonKey: string;
  conversationId: string;
  visitorId?: string;
  email?: string;
}): Promise<boolean> {
  const { supabaseUrl, anonKey, conversationId, visitorId, email } = params;
  if (!isSafeIdValue(conversationId)) return false;

  const qs = new URLSearchParams({
    select: 'id,visitor_id',
    id: `eq.${conversationId}`,
    limit: '1',
  });

  try {
    const resp = await fetch(`${supabaseUrl}/rest/v1/conversations?${qs.toString()}`, {
      method: 'GET',
      headers: {
        apikey: anonKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(7000),
    });
    if (!resp.ok) return false;
    const rows = (await resp.json().catch(() => null)) as Array<{ id?: string; visitor_id?: string }> | null;
    if (!Array.isArray(rows) || rows.length === 0) return false;
    const row = rows[0];
    const dbVisitorId = String(row?.visitor_id || '').trim();
    const expectedFromConvId = conversationId.startsWith('conv_') ? conversationId.slice(5) : conversationId;

    const cleanVisitorId = String(visitorId || '').trim();
    if (cleanVisitorId) {
      if (
        cleanVisitorId === dbVisitorId ||
        cleanVisitorId === expectedFromConvId ||
        `conv_${cleanVisitorId}` === conversationId
      ) {
        return true;
      }
      return false;
    }

    const cleanEmail = String(email || '').trim().toLowerCase();
    if (cleanEmail && dbVisitorId) {
      const pQs = new URLSearchParams({
        select: 'visitor_id,email',
        visitor_id: `eq.${dbVisitorId}`,
        limit: '1',
      });
      const pResp = await fetch(`${supabaseUrl}/rest/v1/visitor_profiles?${pQs.toString()}`, {
        method: 'GET',
        headers: { apikey: anonKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(6000),
      });
      if (pResp.ok) {
        const pRows = (await pResp.json().catch(() => null)) as Array<{ email?: string }> | null;
        const dbEmail = String(pRows?.[0]?.email || '').trim().toLowerCase();
        if (dbEmail && dbEmail === cleanEmail) return true;
      }
      return false;
    }

    return false;
  } catch {
    return false;
  }
}

// ============================================================================
// EXPRESS ROUTE REGISTRATION
// ============================================================================

export interface R2RouteDeps {
  verifyAdminAal2Request: (
    req: express.Request
  ) => Promise<{ ok: true; uid: string; email: string } | { ok: false; status: number; message: string }>;
  getTrustedServerSupabaseConfig: () => { supabaseUrl: string; anonKey: string };
}

export function registerR2Routes(app: express.Express, deps: R2RouteDeps): void {
  const { verifyAdminAal2Request, getTrustedServerSupabaseConfig } = deps;

  app.use('/api/r2', (req, res, next) => {
    if (!applyR2Cors(req, res)) return;
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // 1. Safe config status (zero secrets exposed)
  app.get('/api/r2/status', (_req, res) => {
    const status = getR2ConfigStatus();
    res.json({
      success: true,
      configured: status.configured,
      missing: status.missing,
      hasPublicBaseUrl: status.hasPublicBaseUrl,
      minFileBytes: R2_MIN_FILE_BYTES,
      maxUploadBytes: status.maxUploadBytes,
      multipartPartSize: R2_MULTIPART_PART_SIZE,
      prefixes: R2_SECTION_PREFIXES,
    });
  });

  // Helper: enforce upload authorization per section
  async function authorizeSectionUpload(
    req: express.Request,
    section: R2Section,
    conversationId?: string
  ): Promise<{ ok: true; ownerId: string | null; isAdmin: boolean } | { ok: false; status: number; message: string }> {
    const hasAuth = Boolean(String(req.headers.authorization || '').trim());
    if (hasAuth) {
      const adminCheck = await verifyAdminAal2Request(req);
      if (adminCheck.ok) {
        return { ok: true, ownerId: adminCheck.uid, isAdmin: true };
      }
      if (section === 'projects') {
        return { ok: false, status: adminCheck.status, message: adminCheck.message };
      }
    }

    if (section === 'projects') {
      return { ok: false, status: 401, message: 'Administrator AAL2 authentication is required to upload to Projects.' };
    }

    if (section === 'messages') {
      if (!isSafeIdValue(conversationId)) {
        return {
          ok: false,
          status: 400,
          message: 'A valid logged-in conversationId is required to upload Messaging attachments.',
        };
      }
      return { ok: true, ownerId: conversationId.trim(), isAdmin: false };
    }

    // blog/ (visitor article submissions pending review) & engineering hub/ (student materials pending approval)
    return { ok: true, ownerId: null, isAdmin: false };
  }

  // 2. Presign single direct browser PUT upload to R2
  app.post('/api/r2/presign', async (req, res) => {
    const config = loadR2Config();
    if (!config) {
      const st = getR2ConfigStatus();
      return res.status(503).json({
        success: false,
        configured: false,
        missing: st.missing,
        message: 'Cloudflare R2 storage is not configured on this server yet.',
      });
    }

    const section = parseSection(req.body?.section);
    if (!section) {
      return res.status(400).json({
        success: false,
        message: 'Invalid upload section. Expected projects, blog, messages, or engineering_hub.',
      });
    }

    const conversationId = String(req.body?.conversationId || '').trim();
    const auth = await authorizeSectionUpload(req, section, conversationId);
    if (!auth.ok) {
      return res.status(auth.status).json({ success: false, message: auth.message });
    }

    const eligibility = validateFileEligibility({
      fileName: String(req.body?.fileName || ''),
      mimeType: String(req.body?.mimeType || ''),
      sizeBytes: Number(req.body?.sizeBytes),
      maxUploadBytes: config.maxUploadBytes,
    });
    if (!eligibility.ok) {
      return res.status(eligibility.status).json({ success: false, message: eligibility.message });
    }

    const bucketKey = buildObjectKey({
      section,
      fileName: eligibility.safeName,
      conversationId: section === 'messages' ? conversationId : undefined,
      subFolder: req.body?.subFolder ? String(req.body.subFolder) : undefined,
    });

    const uploadUrl = createPresignedR2Url({
      config,
      method: 'PUT',
      key: bucketKey,
      expiresSeconds: 3600,
    });

    const isPrivate = section === 'messages';
    const visibility = isPrivate ? 'private' : 'public';
    const publicUrl = isPrivate ? null : buildPublicObjectUrl(config, bucketKey);
    const cleanupToken = signKeyToken(bucketKey, 'cleanup', 7200);
    const accessToken = isPrivate ? signKeyToken(bucketKey, 'private_access', 86400) : null;

    return res.json({
      success: true,
      storageProvider: 'cloudflare_r2',
      bucketName: config.bucketName,
      bucketKey,
      mimeType: eligibility.safeMime,
      sizeBytes: Number(req.body.sizeBytes),
      visibility,
      ownerId: auth.ownerId,
      isVideo: eligibility.isVideo,
      uploadUrl,
      publicUrl,
      cleanupToken,
      accessToken,
      expiresIn: 3600,
    });
  });

  // 3. Multipart upload — Initiate
  app.post('/api/r2/multipart/init', async (req, res) => {
    const config = loadR2Config();
    if (!config) {
      const st = getR2ConfigStatus();
      return res.status(503).json({
        success: false,
        configured: false,
        missing: st.missing,
        message: 'Cloudflare R2 storage is not configured on this server yet.',
      });
    }

    const section = parseSection(req.body?.section);
    if (!section) {
      return res.status(400).json({ success: false, message: 'Invalid upload section.' });
    }

    const conversationId = String(req.body?.conversationId || '').trim();
    const auth = await authorizeSectionUpload(req, section, conversationId);
    if (!auth.ok) {
      return res.status(auth.status).json({ success: false, message: auth.message });
    }

    const eligibility = validateFileEligibility({
      fileName: String(req.body?.fileName || ''),
      mimeType: String(req.body?.mimeType || ''),
      sizeBytes: Number(req.body?.sizeBytes),
      maxUploadBytes: config.maxUploadBytes,
    });
    if (!eligibility.ok) {
      return res.status(eligibility.status).json({ success: false, message: eligibility.message });
    }

    const bucketKey = buildObjectKey({
      section,
      fileName: eligibility.safeName,
      conversationId: section === 'messages' ? conversationId : undefined,
      subFolder: req.body?.subFolder ? String(req.body.subFolder) : undefined,
    });

    try {
      const initResp = await signedR2Fetch({
        config,
        method: 'POST',
        key: bucketKey,
        queryParams: { uploads: '' },
        contentType: eligibility.safeMime,
      });
      const xml = await initResp.text();
      if (!initResp.ok) {
        return res.status(502).json({
          success: false,
          message: `Failed to initiate R2 multipart upload (HTTP ${initResp.status}).`,
        });
      }
      const uploadId = extractXmlTag(xml, 'UploadId');
      if (!uploadId) {
        return res.status(502).json({
          success: false,
          message: 'R2 did not return a multipart UploadId.',
        });
      }

      const isPrivate = section === 'messages';
      return res.json({
        success: true,
        storageProvider: 'cloudflare_r2',
        bucketName: config.bucketName,
        bucketKey,
        uploadId,
        partSize: R2_MULTIPART_PART_SIZE,
        mimeType: eligibility.safeMime,
        sizeBytes: Number(req.body.sizeBytes),
        visibility: isPrivate ? 'private' : 'public',
        ownerId: auth.ownerId,
        isVideo: eligibility.isVideo,
        publicUrl: isPrivate ? null : buildPublicObjectUrl(config, bucketKey),
        cleanupToken: signKeyToken(bucketKey, 'cleanup', 7200),
        accessToken: isPrivate ? signKeyToken(bucketKey, 'private_access', 86400) : null,
      });
    } catch {
      return res.status(502).json({
        success: false,
        message: 'Unable to reach Cloudflare R2 to start multipart upload.',
      });
    }
  });

  // 4. Multipart upload — Presign individual part PUT
  app.post('/api/r2/multipart/sign-part', async (req, res) => {
    const config = loadR2Config();
    if (!config) {
      return res.status(503).json({ success: false, configured: false, message: 'R2 not configured.' });
    }

    const bucketKey = String(req.body?.bucketKey || '');
    const uploadId = String(req.body?.uploadId || '').trim();
    const partNumber = Number(req.body?.partNumber);
    const cleanupToken = req.body?.cleanupToken;

    if (!isSafeR2BucketKey(bucketKey) || !uploadId || uploadId.length > 512) {
      return res.status(400).json({ success: false, message: 'Invalid bucketKey or uploadId.' });
    }
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
      return res.status(400).json({ success: false, message: 'Invalid partNumber (1..10000).' });
    }

    const adminCheck = req.headers.authorization ? await verifyAdminAal2Request(req) : null;
    if (!adminCheck?.ok && !verifyKeyToken(cleanupToken, bucketKey, 'cleanup')) {
      return res.status(403).json({ success: false, message: 'Upload session token is invalid or expired.' });
    }

    const url = createPresignedR2Url({
      config,
      method: 'PUT',
      key: bucketKey,
      expiresSeconds: 3600,
      queryParams: {
        partNumber: String(partNumber),
        uploadId,
      },
    });

    return res.json({ success: true, partNumber, uploadUrl: url });
  });

  // 5. Multipart upload — Complete
  app.post('/api/r2/multipart/complete', async (req, res) => {
    const config = loadR2Config();
    if (!config) {
      return res.status(503).json({ success: false, configured: false, message: 'R2 not configured.' });
    }

    const bucketKey = String(req.body?.bucketKey || '');
    const uploadId = String(req.body?.uploadId || '').trim();
    const cleanupToken = req.body?.cleanupToken;
    const rawParts = Array.isArray(req.body?.parts) ? req.body.parts : [];

    if (!isSafeR2BucketKey(bucketKey) || !uploadId || rawParts.length === 0) {
      return res.status(400).json({ success: false, message: 'Missing multipart completion details.' });
    }

    const adminCheck = req.headers.authorization ? await verifyAdminAal2Request(req) : null;
    if (!adminCheck?.ok && !verifyKeyToken(cleanupToken, bucketKey, 'cleanup')) {
      return res.status(403).json({ success: false, message: 'Upload session token is invalid or expired.' });
    }

    const parts: Array<{ partNumber: number; etag: string }> = rawParts
      .map((p: any) => ({
        partNumber: Number(p?.partNumber),
        etag: String(p?.etag || '').trim().replace(/^"+|"+$/g, ''),
      }))
      .filter(
        (p: { partNumber: number; etag: string }) =>
          Number.isInteger(p.partNumber) && p.partNumber >= 1 && p.partNumber <= 10000 && Boolean(p.etag)
      )
      .sort(
        (a: { partNumber: number; etag: string }, b: { partNumber: number; etag: string }) =>
          a.partNumber - b.partNumber
      );

    if (parts.length !== rawParts.length) {
      return res.status(400).json({ success: false, message: 'Invalid multipart ETags or part numbers.' });
    }

    const xmlBody = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<CompleteMultipartUpload>',
      ...parts.map(
        (p: { partNumber: number; etag: string }) =>
          `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>"${escapeXml(p.etag)}"</ETag></Part>`
      ),
      '</CompleteMultipartUpload>',
    ].join('');

    try {
      const completeResp = await signedR2Fetch({
        config,
        method: 'POST',
        key: bucketKey,
        queryParams: { uploadId },
        body: xmlBody,
        contentType: 'application/xml',
        timeoutMs: 30_000,
      });
      if (!completeResp.ok) {
        return res.status(502).json({
          success: false,
          message: `Failed to finalize R2 multipart upload (HTTP ${completeResp.status}).`,
        });
      }

      const isPrivate = bucketKey.startsWith(R2_SECTION_PREFIXES.messages);
      return res.json({
        success: true,
        storageProvider: 'cloudflare_r2',
        bucketName: config.bucketName,
        bucketKey,
        visibility: isPrivate ? 'private' : 'public',
        publicUrl: isPrivate ? null : buildPublicObjectUrl(config, bucketKey),
        accessToken: isPrivate ? signKeyToken(bucketKey, 'private_access', 86400) : null,
      });
    } catch {
      return res.status(502).json({
        success: false,
        message: 'Unable to reach Cloudflare R2 to complete multipart upload.',
      });
    }
  });

  // 6. Multipart upload — Abort
  app.post('/api/r2/multipart/abort', async (req, res) => {
    const config = loadR2Config();
    if (!config) {
      return res.status(503).json({ success: false, configured: false, message: 'R2 not configured.' });
    }

    const bucketKey = String(req.body?.bucketKey || '');
    const uploadId = String(req.body?.uploadId || '').trim();
    const cleanupToken = req.body?.cleanupToken;

    if (!isSafeR2BucketKey(bucketKey) || !uploadId) {
      return res.status(400).json({ success: false, message: 'Invalid abort request.' });
    }

    const adminCheck = req.headers.authorization ? await verifyAdminAal2Request(req) : null;
    if (!adminCheck?.ok && !verifyKeyToken(cleanupToken, bucketKey, 'cleanup')) {
      return res.status(403).json({ success: false, message: 'Unauthorized abort request.' });
    }

    try {
      await signedR2Fetch({
        config,
        method: 'DELETE',
        key: bucketKey,
        queryParams: { uploadId },
      });
      return res.json({ success: true });
    } catch {
      return res.status(502).json({ success: false, message: 'Failed to abort R2 multipart upload.' });
    }
  });

  // 7. Authorized short-lived signed GET URL for playback & downloads (required for private messages/)
  app.post('/api/r2/access', async (req, res) => {
    const config = loadR2Config();
    if (!config) {
      return res.status(503).json({ success: false, configured: false, message: 'R2 not configured.' });
    }

    const bucketKey = String(req.body?.bucketKey || '');
    if (!isSafeR2BucketKey(bucketKey)) {
      return res.status(400).json({ success: false, message: 'Invalid R2 object key.' });
    }

    const download = Boolean(req.body?.download);
    const fileName = sanitizeFileName(String(req.body?.fileName || bucketKey.split('/').pop() || 'download'));
    const mimeType = String(req.body?.mimeType || '').toLowerCase().trim();
    const isPrivate = bucketKey.startsWith(R2_SECTION_PREFIXES.messages);

    if (isPrivate) {
      let authorized = false;
      if (req.headers.authorization) {
        const adminCheck = await verifyAdminAal2Request(req);
        if (adminCheck.ok) authorized = true;
      }

      if (!authorized && verifyKeyToken(req.body?.accessToken, bucketKey, 'private_access')) {
        authorized = true;
      }

      if (!authorized) {
        const segments = bucketKey.split('/');
        const keyConversationId = segments[1] || '';
        const providedConvId = String(req.body?.conversationId || '').trim();
        if (keyConversationId && providedConvId === keyConversationId) {
          const { supabaseUrl, anonKey } = getTrustedServerSupabaseConfig();
          authorized = await verifyVisitorConversationAccess({
            supabaseUrl,
            anonKey,
            conversationId: keyConversationId,
            visitorId: req.body?.visitorId ? String(req.body.visitorId) : undefined,
            email: req.body?.email ? String(req.body.email) : undefined,
          });
        }
      }

      if (!authorized) {
        return res.status(403).json({
          success: false,
          message: 'Not authorized to access this private message attachment.',
        });
      }
    }

    const forceAttachment =
      download ||
      (isPrivate && !INLINE_SAFE_CONTENT_PREFIXES.some((p) => mimeType.startsWith(p)));

    const queryParams: Record<string, string> = {};
    if (forceAttachment) {
      queryParams['response-content-disposition'] = `attachment; filename*=UTF-8''${sanitizeHeaderFileName(fileName)}`;
    } else if (mimeType && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mimeType)) {
      queryParams['response-content-type'] = mimeType;
    }

    const expiresIn = isPrivate ? 900 : 3600;
    const signedUrl = createPresignedR2Url({
      config,
      method: 'GET',
      key: bucketKey,
      expiresSeconds: expiresIn,
      queryParams,
    });

    return res.json({
      success: true,
      url: signedUrl,
      visibility: isPrivate ? 'private' : 'public',
      expiresIn,
    });
  });

  // 8. Delete object (Admin AAL2 OR valid short-lived orphan cleanupToken)
  app.post('/api/r2/delete', async (req, res) => {
    const config = loadR2Config();
    if (!config) {
      return res.status(503).json({ success: false, configured: false, message: 'R2 not configured.' });
    }

    const bucketKey = String(req.body?.bucketKey || '');
    if (!isSafeR2BucketKey(bucketKey)) {
      return res.status(400).json({ success: false, message: 'Invalid R2 object key.' });
    }

    let authorized = false;
    if (req.headers.authorization) {
      const adminCheck = await verifyAdminAal2Request(req);
      if (adminCheck.ok) authorized = true;
    }
    if (!authorized && verifyKeyToken(req.body?.cleanupToken, bucketKey, 'cleanup')) {
      authorized = true;
    }
    if (!authorized) {
      return res.status(401).json({
        success: false,
        message: 'Administrator AAL2 authentication or valid cleanup token required.',
      });
    }

    try {
      const delResp = await signedR2Fetch({
        config,
        method: 'DELETE',
        key: bucketKey,
      });
      if (!delResp.ok && delResp.status !== 404) {
        return res.status(502).json({
          success: false,
          message: `Failed to delete object from Cloudflare R2 (HTTP ${delResp.status}).`,
        });
      }
      return res.json({ success: true, bucketKey });
    } catch {
      return res.status(502).json({
        success: false,
        message: 'Unable to reach Cloudflare R2 to delete object.',
      });
    }
  });
}
