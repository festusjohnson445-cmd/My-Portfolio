import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import './index.css';

const CHUNK_RELOAD_KEY = 'fesline_chunk_reload_at';
const CHUNK_RELOAD_COOLDOWN_MS = 15_000;

function isChunkLoadMessage(msg: string): boolean {
  return /failed to fetch dynamically imported module|importing a module script failed|loading chunk \d+ failed|loading css chunk \d+ failed/i.test(
    msg
  );
}

function attemptSingleChunkReload() {
  try {
    const lastAt = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) || '0');
    if (Date.now() - lastAt < CHUNK_RELOAD_COOLDOWN_MS) {
      return;
    }
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
  } catch {
    return;
  }
  window.location.reload();
}

if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault();
    attemptSingleChunkReload();
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const msg =
      typeof reason === 'string'
        ? reason
        : reason && typeof reason.message === 'string'
        ? reason.message
        : '';
    if (msg && isChunkLoadMessage(msg)) {
      attemptSingleChunkReload();
    }
  });

  if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
    let lastSwCheckAt = Date.now();
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('/sw.js', { scope: '/', updateViaCache: 'none' })
        .then((registration) => {
          document.addEventListener('visibilitychange', () => {
            if (
              document.visibilityState === 'visible' &&
              Date.now() - lastSwCheckAt > 30 * 60 * 1000
            ) {
              lastSwCheckAt = Date.now();
              registration.update().catch(() => {});
            }
          });
        })
        .catch(() => {
          // Silently ignore registration failures inside restricted sandbox iframes
        });
    });
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>
);
