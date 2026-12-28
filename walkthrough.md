# Security Summary

A full-stack reliability, storage persistence, authentication, and security review was completed across the frontend, backend API routes, Supabase integration, and media handling pipelines.

## Key Files Reviewed
- `server.ts` — Express API routes, file upload/download endpoints, chat endpoints, media job endpoints, admin rate-limiting, Supabase header resolution, and sitemap generation.
- `src/utils/supabase.ts` — Supabase client configuration, public/anon read fallback, URL normalization, Realtime subscriptions, broadcast listeners, owner sign-in, and messaging persistence.
- `src/utils/portfolioSupabase.ts` — Projects and articles data mapping, fetching, caching, and Realtime lifecycle recovery.
- `src/utils/profileState.ts` — Owner avatar and document sync state handling.
- `src/utils/adminMfaAuth.ts` — Administrator TOTP/AAL2 verification and auth attempt reporting.
- `src/components/MessagingSection.tsx` — Chat restoration queries, Realtime refresh, and delivery error handling.
- `src/components/EngineeringDocumentHub.tsx` — Materials fetching, URL normalization, and idle/online recovery.
- `src/components/CardTopMedia.tsx` & `src/components/DocumentTopMedia.tsx` — Resilient image/PDF thumbnail rendering and retry logic.
- `src/App.tsx` — Top-level session state sync and idle wake-up handling.
- `src/utils/htmlSanitizer.ts` — Article HTML sanitization allowlists and safe link attributes.

## Resolved Issues
1. **Document Disk Path Traversal & Download Header Hardening (`server.ts`)**: Added strict identifier and extension sanitization plus canonical directory boundary verification before reading, writing, or removing cached upload files on disk, and sanitized `Content-Disposition` filenames.
2. **Chat Impersonation & Unauthenticated Mutations (`server.ts`)**: Restricted `sender: 'festus'`, batch conversation overwrite (`overwrite: true`), message edits (`PATCH`), and message deletions (`DELETE`) to verified AAL2 administrator requests.
3. **Media Job Cancellation & Storage Path Safety (`server.ts`)**: Required AAL2 administrator verification to cancel active video optimization jobs, and rejected storage paths containing `..`, backslashes, or control characters before processing uploads.
4. **Header Trust & Sitemap Escaping (`server.ts`)**: Stopped trusting client-supplied `x-supabase-anon-key` overrides in server relay helpers, and XML-escaped all sitemap origins, slugs, and timestamps.
5. **Auth Rate-Limit Reset Bypass (`server.ts`, `src/utils/adminMfaAuth.ts`)**: Required a live verified Supabase session token before clearing failed-attempt rate-limit buckets on `success: true`, and sent the session token from the client after successful authentication.
6. **Unescaped Query Filter Strings (`src/utils/supabase.ts`, `src/components/MessagingSection.tsx`)**: Replaced raw string interpolation in PostgREST `.or(...)` filters during message updates and visitor session restoration with safe `.eq(...)` / `.in(...)` queries.
7. **Swallowed Authorization & Write Errors (`src/utils/supabase.ts`)**: Stopped ignoring `getValidatedSession()` failures in material deletion and stopped returning `true` silently when message inserts fail.
8. **Password Trimming Bug & Auth Callback Deadlock (`src/utils/supabase.ts`, `src/App.tsx`)**: Preserved exact password characters on sign-in and deferred async session verification out of the `onAuthStateChange` listener to prevent idle wake-up stalls.

## Dependency Audit Notes
`bun audit` reported advisories in upstream/transitive packages (`vite`, `esbuild`, `xlsx`, `dompurify` via `jspdf`, `ws`, `body-parser`, `qs`, `semver`, `source-map-js`, and Google/Firebase transitive dependencies). Direct upgrades across major versions were deferred to avoid breaking the existing build pipeline; review targeted dependency upgrades separately when ready.

## Confirmed Safeguards
- Server-side AAL2 administrator guard (`verifyAdminAal2Request` / `requireAdminAal2`) validates tokens live against Supabase Auth and enforces authorized, email-confirmed accounts with verified TOTP factors.
- Permanent Supabase public object URL normalization prevents expiring signed links from breaking avatars, hub materials, project images, and article media.
- Article HTML rendering passes through a strict tag/style/scheme sanitizer (`src/utils/htmlSanitizer.ts`) that blocks scriptable tags, event handlers, and unsafe URL schemes.

## PoC Verification
1. **Path Traversal in Upload/Download Routes**: Calling `POST /api/documents` or `GET /api/documents/files/../../etc/passwd` with `..` or slash characters in `id` or `fileName` now strips non-alphanumeric characters via `sanitizeUploadDocId`/`sanitizeUploadExt` and rejects any resolved path outside `UPLOADS_DIR + path.sep` via `resolveSafeUploadPath`.
2. **Owner Impersonation in Local Chat Relay**: Sending `POST /api/chats/send` with `{ message: { sender: 'festus', ... } }` without an AAL2 administrator Bearer token now returns `401`/`403` from `verifyAdminAal2Request` instead of storing an owner message.
3. **Unauthenticated Chat Overwrite / Edit / Delete**: Calling `POST /api/chats` with `overwrite: true`, `PATCH /api/chats/:convId/messages/:msgId`, or `DELETE /api/chats/:convId/messages/:msgId` without an AAL2 admin token now returns `401`/`403`.
4. **Media Job Cancellation**: Calling `POST /api/media/jobs/:jobId/cancel` without an AAL2 admin token now returns `401`/`403`.
5. **Storage Path Traversal**: Sending `POST /api/media/upload-to-bucket` with `storagePath: '../evil/file.png'` now returns `400 Invalid storage path.`.
6. **Rate-Limit Reset Spoofing**: Calling `POST /api/admin/auth/attempt` with `{ action: 'login', success: true }` without a valid Supabase session Bearer token no longer clears existing lockout counters.
7. **PostgREST Filter Injection**: Updating a message or restoring a visitor session with special characters (commas, parentheses) in the ID no longer breaks out of `.or(...)` syntax because all lookups now use `.eq(...)` and `.in(...)`.
