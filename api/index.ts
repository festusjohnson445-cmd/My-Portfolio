import fs from 'fs';
import path from 'path';
import {
  injectSeoMetaIntoHtml,
  resolveRequestSeoMetadata,
} from '../src/seo/serverMeta.ts';

function readFallbackHtml(): string {
  const candidates = [
    path.resolve('dist/index.html'),
    path.resolve(process.cwd(), 'dist/index.html'),
    path.resolve('index.html'),
    path.resolve(process.cwd(), 'index.html'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return fs.readFileSync(candidate, 'utf8');
      }
    } catch {
      // Ignore unreadable path
    }
  }
  return '<!doctype html><html lang="en"><head><meta charset="UTF-8" /><title>Fesline</title></head><body><div id="root"></div></body></html>';
}

function getHeaderString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0].trim();
  return '';
}

function normalizeRestoredPath(rawPath: string): string {
  const trimmed = (rawPath || '').trim();
  if (!trimmed) return '/';
  // Reject absolute external URLs in path param
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('//')) {
    try {
      const parsed = new URL(trimmed);
      return `${parsed.pathname || '/'}${parsed.search || ''}`;
    } catch {
      return '/';
    }
  }
  const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return normalized.replace(/\\+/g, '/');
}

function restoreOriginalRequestUrl(req: any): string {
  const rawUrl = typeof req?.url === 'string' ? req.url : '/';
  const [rawPathOnly, rawQuery = ''] = rawUrl.split('?');
  const params = new URLSearchParams(rawQuery);
  const rewrittenPath = params.get('__vercel_path');

  if (rewrittenPath !== null) {
    params.delete('__vercel_path');
    const cleanPath = normalizeRestoredPath(rewrittenPath);
    const [pathPart, innerQuery = ''] = cleanPath.split('?');
    const merged = new URLSearchParams(innerQuery);
    params.forEach((v, k) => {
      if (!merged.has(k)) merged.append(k, v);
    });
    const qs = merged.toString();
    return qs ? `${pathPart || '/'}?${qs}` : pathPart || '/';
  }

  const headerCandidates = [
    getHeaderString(req?.headers?.['x-vercel-original-url']),
    getHeaderString(req?.headers?.['x-forwarded-uri']),
    getHeaderString(req?.headers?.['x-rewrite-url']),
    getHeaderString(req?.headers?.['x-matched-path']),
    getHeaderString(req?.headers?.['x-vercel-matched-path']),
  ];

  const restored = headerCandidates.find(
    (uri) =>
      uri &&
      !uri.startsWith('/api/index') &&
      !uri.startsWith('/api/[...all]')
  );

  if (restored) {
    return normalizeRestoredPath(restored);
  }

  if (
    rawPathOnly === '/api/index' ||
    rawPathOnly === '/api/[...all]'
  ) {
    return rawQuery ? `/?${rawQuery}` : '/';
  }

  return rawUrl || '/';
}

let cachedExpressAppPromise: Promise<any> | null = null;
async function getExpressApp() {
  if (!cachedExpressAppPromise) {
    cachedExpressAppPromise = import('../server.ts').then((mod) => mod.default || mod);
  }
  return cachedExpressAppPromise;
}

export default async function handler(req: any, res: any) {
  const restoredUrl = restoreOriginalRequestUrl(req);
  if (req) {
    req.url = restoredUrl;
    req.originalUrl = restoredUrl;
  }

  const pathname = (restoredUrl.split('?')[0] || '/').toLowerCase();
  const needsExpressBackend =
    pathname.startsWith('/api/') ||
    pathname === '/api' ||
    pathname === '/sitemap.xml';

  // Apply baseline safe headers on all responses
  try {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
  } catch {}

  // Fast lightweight path for SPA page refreshes and social link crawlers (no Express/DB/Sharp cold start)
  if (!needsExpressBackend) {
    const rawHtml = readFallbackHtml();
    try {
      const { meta, origin } = await resolveRequestSeoMetadata(req);
      const html = injectSeoMetaIntoHtml(rawHtml, meta, origin);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=0, must-revalidate');
      res.status(200).send(html);
      return;
    } catch (seoErr) {
      console.error('[Vercel SEO Injection Fallback]:', seoErr);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.status(200).send(rawHtml);
      return;
    }
  }

  try {
    const app = await getExpressApp();
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      res.once?.('finish', done);
      res.once?.('close', done);

      try {
        (app as any)(req, res, (err: any) => {
          if (err && !res.headersSent) {
            console.error('[Vercel Express Dispatch Error]:', err);
            res.status(500).json({
              success: false,
              message: 'Serverless API request failed.',
            });
          }
          done();
        });
      } catch (innerErr) {
        console.error('[Vercel App Invocation Error]:', innerErr);
        if (!res.headersSent) {
          res.status(500).json({
            success: false,
            message: 'Serverless function encountered an error.',
          });
        }
        done();
      }
    });
  } catch (error) {
    console.error('[Vercel Serverless Function Error]:', error);
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        message: 'Serverless function encountered an error.',
      });
    }
  }
}
