# Security Summary

This update strengthens request safety, access control, upload validation, and deployment reliability across the Express server, Vercel serverless entry point, Supabase client relay, and UI components.

## Safeguards Implemented

- **Restricted Messaging Access & Anti-Tampering**: Reading all chat threads (`GET /api/chats`, `GET /api/chats/stream`), batch-overwriting conversations (`POST /api/chats`), editing/deleting messages (`PATCH`/`DELETE /api/chats/:convId/messages/:msgId`), and sending messages as the owner now require verified administrator two-factor authentication (AAL2). Visitors can only access or stream their own scoped `conversationId`.
- **Safe Same-Origin Supabase Relay**: Added `/api/supabase-relay/*`, strictly locked to the server-configured HTTPS Supabase origin and permitting only `auth/v1/*` and `rest/v1/*` paths. Rejects traversal characters (`..`, `\`, `@`), disables redirects, strips publishable/secret keys from `Authorization` headers, and returns a clean `503` response when upstream is unreachable.
- **Upload Path & Cancellation Protection**: `POST /api/media/upload-to-bucket` now validates explicit `storagePath` values against traversal sequences and control characters, and `POST /api/media/jobs/:jobId/cancel` requires verified administrator two-factor authentication.
- **Safe Seasonal Animation Uploads**: Uploaded animation files are limited to `.json`, `.gif`, `.webp`, `.png`, and `.svg` up to 5 MB. SVG uploads are scanned to reject active scripts or event handlers and are rendered exclusively inside static `<img>` tags rather than raw HTML/SVG injection.
- **Baseline Response Headers**: Added `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, and `Permissions-Policy: camera=(), microphone=(self), geolocation=()` on both Express and Vercel responses while preserving embedded preview compatibility.
- **Dependency Notes**: Existing lockfile includes transitive upstream advisories inside `firebase-admin` / `express` / `jspdf` sub-dependencies (`body-parser`, `dompurify`, `qs`, `esbuild`, `@grpc/grpc-js`, and Windows-only `cross-spawn`). Direct upgrades were avoided where they would break React 19 / Vite 8 compatibility.

## PoC Verification

Checks run after build and server restart:
- Unauthenticated `GET /api/chats` without a valid `conversationId` returns `401`.
- Unauthenticated `POST /api/chats` batch overwrite returns `401`.
- Unauthenticated `POST /api/media/jobs/test-job/cancel` returns `401`.
- Disallowed relay path `GET /api/supabase-relay/storage/v1/bucket` returns `403`.
- Disallowed document proxy host returns `403`.
- Vercel rewrite restoration via `?__vercel_path=/projects` and `?__vercel_path=/articles` returns `200` with injected OpenGraph metadata (`og:image`, `og:image:type`, `twitter:image`) without cold-starting Express or native image libraries.
