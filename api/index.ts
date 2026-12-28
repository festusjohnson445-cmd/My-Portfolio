import fs from 'fs';
import path from 'path';

let cachedAppPromise: Promise<any> | null = null;
let cachedSeoPromise: Promise<any> | null = null;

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
  return '<!doctype html><html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>Fesline — Festus Johnson</title></head><body><div id="root"></div></body></html>';
}

function getHeaderString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0].trim();
  return '';
}

function restoreIncomingUrl(req: any): string {
  // 1. Prefer explicit rewrite capture param (__vercel_path) so /api/* and /sitemap.xml always keep exact path + query
  try {
    const rawUrl = String(req.url || '/');
    const qIdx = rawUrl.indexOf('?');
    if (qIdx >= 0) {
      const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
      const capturedPath = (params.get('__vercel_path') || '').trim();
      if (capturedPath && capturedPath.startsWith('/')) {
        params.delete('__vercel_path');
        const remainingQuery = params.toString();
        const rebuilt = remainingQuery ? `${capturedPath}?${remainingQuery}` : capturedPath;
        req.url = rebuilt;
        req.originalUrl = rebuilt;
        return rebuilt;
      }
    }
  } catch {
    // Fall through to header checks
  }

  // 2. Fallback to Vercel forwarding headers
  const candidates = [
    getHeaderString(req.headers?.['x-vercel-original-url']),
    getHeaderString(req.headers?.['x-forwarded-uri']),
    getHeaderString(req.headers?.['x-rewrite-url']),
    getHeaderString(req.headers?.['x-matched-path']),
    getHeaderString(req.headers?.['x-vercel-matched-path']),
  ];

  const restored = candidates.find(
    (uri) =>
      uri &&
      !uri.startsWith('/api/index') &&
      !uri.startsWith('/api/[...all]')
  );

  if (restored) {
    req.url = restored;
    req.originalUrl = restored;
  } else if (
    typeof req.url === 'string' &&
    (req.url === '/api/index' ||
      req.url.startsWith('/api/index?') ||
      req.url === '/api/[...all]' ||
      req.url.startsWith('/api/[...all]?'))
  ) {
    const qIdx = req.url.indexOf('?');
    const rootUrl = qIdx >= 0 ? `/${req.url.slice(qIdx)}` : '/';
    req.url = rootUrl;
    req.originalUrl = rootUrl;
  }

  return String(req.originalUrl || req.url || '/');
}

async function getExpressApp() {
  if (!cachedAppPromise) {
    cachedAppPromise = import('../server').then((m) => m.default || m);
  }
  try {
    return await cachedAppPromise;
  } catch (err) {
    cachedAppPromise = null;
    throw err;
  }
}

async function getSeoModule() {
  if (!cachedSeoPromise) {
    cachedSeoPromise = import('../src/seo/serverMeta');
  }
  try {
    return await cachedSeoPromise;
  } catch {
    cachedSeoPromise = null;
    return null;
  }
}

export default async function handler(req: any, res: any) {
  let targetUrl = '/';
  try {
    targetUrl = restoreIncomingUrl(req);
    const pathname = targetUrl.split('?')[0] || '/';
    const isApiOrSitemap =
      pathname.startsWith('/api/') || pathname === '/api' || pathname === '/sitemap.xml';

    // Serve SPA refreshes directly via lightweight HTML + SEO helper without loading full Express/DB stack
    if (!isApiOrSitemap && (req.method === 'GET' || req.method === 'HEAD')) {
      if (/\.[a-z0-9]{1,8}$/i.test(pathname) && !pathname.endsWith('.html')) {
        res.status(404).end();
        return;
      }

      const rawTemplate = readFallbackHtml();
      let html = rawTemplate;
      try {
        const seoMod = await getSeoModule();
        if (seoMod?.resolveRequestSeoMetadata && seoMod?.injectSeoMetaIntoHtml) {
          const { meta, origin } = await seoMod.resolveRequestSeoMetadata(req);
          html = seoMod.injectSeoMetaIntoHtml(rawTemplate, meta, origin);
        }
      } catch {
        html = rawTemplate;
      }

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
      res.status(200).send(req.method === 'HEAD' ? '' : html);
      return;
    }

    // Mark Vercel pre-parsed request body so Express body-parser does not wait on a drained stream
    if (req.body !== undefined && !req._body) {
      req._body = true;
    }

    const app = await getExpressApp();

    await new Promise<void>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve();
        }
      }, 25000);
      timer.unref?.();

      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };

      res.once?.('finish', done);
      res.once?.('close', done);

      try {
        (app as any)(req, res, (err: any) => {
          if (err && !res.headersSent) {
            console.error('[Vercel Express Dispatch Error]:', err);
            const isApiReq = pathname.startsWith('/api/');
            if (isApiReq) {
              res.status(500).json({
                success: false,
                message: err?.message || 'Serverless API request failed.',
              });
            } else {
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.status(200).send(readFallbackHtml());
            }
          }
          done();
        });
      } catch (innerErr: any) {
        console.error('[Vercel App Invocation Error]:', innerErr);
        if (!res.headersSent) {
          const isApiReq = pathname.startsWith('/api/');
          if (isApiReq) {
            res.status(500).json({
              success: false,
              message: innerErr?.message || 'Serverless function encountered an error.',
            });
          } else {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.status(200).send(readFallbackHtml());
          }
        }
        done();
      }
    });
  } catch (error: any) {
    console.error('[Vercel Serverless Function Error]:', error);
    if (!res.headersSent) {
      const isApiReq = targetUrl.startsWith('/api/');
      if (isApiReq) {
        res.status(500).json({
          success: false,
          message: error?.message || 'Serverless function encountered an error.',
        });
      } else {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.status(200).send(readFallbackHtml());
      }
    }
  }
}
