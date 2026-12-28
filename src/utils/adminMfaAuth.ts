import type { Session, User } from '@supabase/supabase-js';
import {
  supabase,
  AUTHORIZED_ADMIN_EMAIL,
  AUTHORIZED_ADMIN_EMAILS,
  isAuthorizedAdminEmail,
  isEmailConfirmedUser,
  isRealOwnerUser,
  getSessionAalClaim,
  getAuthenticatedBearerHeaders,
} from './supabase';

export {
  AUTHORIZED_ADMIN_EMAIL,
  AUTHORIZED_ADMIN_EMAILS,
  isAuthorizedAdminEmail,
  isEmailConfirmedUser,
  getSessionAalClaim,
};

export interface AdminTotpFactorInfo {
  id: string;
  friendlyName: string;
  status: 'verified' | 'unverified';
  createdAt?: string;
  updatedAt?: string;
}

export interface LiveAdminAal2Status {
  ok: boolean;
  user: User | null;
  session: Session | null;
  currentLevel: 'aal1' | 'aal2' | null;
  nextLevel: 'aal1' | 'aal2' | null;
  verifiedFactorsCount: number;
  expiresAt: string | null;
  reason?: string;
  transientError?: boolean;
}

export function isTransientAuthNetworkError(errOrMsg?: unknown): boolean {
  const msg = String(
    typeof errOrMsg === 'string' ? errOrMsg : (errOrMsg as any)?.message || errOrMsg || ''
  ).toLowerCase();
  const status = Number((errOrMsg as any)?.status || (errOrMsg as any)?.statusCode || 0);
  if (status === 401 || status === 403 || status === 400) return false;
  if (
    msg.includes('invalid jwt') ||
    msg.includes('jwt expired') ||
    msg.includes('session_not_found') ||
    msg.includes('user_not_found') ||
    msg.includes('invalid refresh token') ||
    msg.includes('refresh_token_not_found') ||
    msg.includes('invalid claim') ||
    msg.includes('bad_jwt')
  ) {
    return false;
  }
  if (status >= 500 && status < 600) return true;
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('load failed') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('aborted') ||
    msg.includes('econnreset') ||
    msg.includes('service unavailable') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504')
  );
}

export function formatAuthErrorMessage(
  errOrMsg?: unknown,
  fallback = 'Authentication failed. Please check your credentials and try again.'
): string {
  if (isTransientAuthNetworkError(errOrMsg)) {
    return 'Unable to reach the authentication server. Please check your internet connection, disable any VPN/ad-blocker, and confirm your Supabase project is active (not paused) in the Supabase Dashboard.';
  }
  const msg = String(
    typeof errOrMsg === 'string' ? errOrMsg : (errOrMsg as any)?.message || ''
  ).trim();
  return msg || fallback;
}

export interface TotpEnrollmentPayload {
  factorId: string;
  qrCode: string;
  secret: string;
  uri: string;
  friendlyName: string;
}

export interface AuthRateLimitStatus {
  blocked: boolean;
  remainingAttempts: number;
  retryAfterSeconds: number;
  lockedUntil?: string | null;
  message?: string;
}

export function isAuthorizedAdminIdentity(user?: User | null): boolean {
  return isRealOwnerUser(user);
}

/**
 * Verifies live Supabase session + email confirmation + authorized admin email +
 * authenticator assurance level AAL2 + at least one verified TOTP factor.
 * Proactively refreshes near-expiry tokens and marks transient network errors so
 * brief offline/sleep events do not falsely invalidate an active admin session.
 */
export async function verifyLiveAdminAal2(): Promise<LiveAdminAal2Status> {
  try {
    const { data: sessionData, error: sessionErr } = await supabase.auth.getSession();
    let session = sessionData?.session || null;
    if (sessionErr) {
      return {
        ok: false,
        user: null,
        session: null,
        currentLevel: null,
        nextLevel: null,
        verifiedFactorsCount: 0,
        expiresAt: null,
        reason: sessionErr.message || 'Unable to read Supabase session.',
        transientError: isTransientAuthNetworkError(sessionErr),
      };
    }
    if (!session) {
      return {
        ok: false,
        user: null,
        session: null,
        currentLevel: null,
        nextLevel: null,
        verifiedFactorsCount: 0,
        expiresAt: null,
        reason: 'No active Supabase session.',
      };
    }

    // Proactively refresh if token is expired or within 45 seconds of expiry
    const expiresMs = session.expires_at ? session.expires_at * 1000 : 0;
    if (expiresMs > 0 && expiresMs <= Date.now() + 45_000) {
      try {
        const { data: refreshed, error: refreshErr } = await supabase.auth.refreshSession();
        if (refreshed?.session) {
          session = refreshed.session;
        } else if (refreshErr && isTransientAuthNetworkError(refreshErr)) {
          return {
            ok: false,
            user: session.user || null,
            session,
            currentLevel: getSessionAalClaim(session),
            nextLevel: null,
            verifiedFactorsCount: 0,
            expiresAt: session.expires_at ? new Date(session.expires_at * 1000).toISOString() : null,
            reason: refreshErr.message || 'Temporary network issue refreshing session.',
            transientError: true,
          };
        }
      } catch (refreshCatch) {
        if (isTransientAuthNetworkError(refreshCatch)) {
          return {
            ok: false,
            user: session.user || null,
            session,
            currentLevel: getSessionAalClaim(session),
            nextLevel: null,
            verifiedFactorsCount: 0,
            expiresAt: session.expires_at ? new Date(session.expires_at * 1000).toISOString() : null,
            reason: 'Temporary network issue refreshing session.',
            transientError: true,
          };
        }
      }
    }

    const { data: userData, error: userErr } = await supabase.auth.getUser();
    const liveUser = userData?.user || null;
    if (userErr || !liveUser) {
      const transient = isTransientAuthNetworkError(userErr);
      return {
        ok: false,
        user: transient ? session.user || null : null,
        session: transient ? session : null,
        currentLevel: transient ? getSessionAalClaim(session) : null,
        nextLevel: null,
        verifiedFactorsCount: 0,
        expiresAt: session.expires_at ? new Date(session.expires_at * 1000).toISOString() : null,
        reason: userErr?.message || 'Unable to validate Supabase user.',
        transientError: transient,
      };
    }

    if ((liveUser as any).is_anonymous) {
      return {
        ok: false,
        user: liveUser,
        session,
        currentLevel: null,
        nextLevel: null,
        verifiedFactorsCount: 0,
        expiresAt: null,
        reason: 'Anonymous sessions are not permitted.',
      };
    }

    if (!isAuthorizedAdminEmail(liveUser.email)) {
      return {
        ok: false,
        user: liveUser,
        session,
        currentLevel: null,
        nextLevel: null,
        verifiedFactorsCount: 0,
        expiresAt: null,
        reason: 'Access restricted to the authorized administrator account.',
      };
    }

    if (!isEmailConfirmedUser(liveUser)) {
      return {
        ok: false,
        user: liveUser,
        session,
        currentLevel: null,
        nextLevel: null,
        verifiedFactorsCount: 0,
        expiresAt: null,
        reason: 'Email confirmation is required before accessing administrator features.',
      };
    }

    const jwtAal = getSessionAalClaim(session);
    let rawFactors = Array.isArray((liveUser as any).factors) ? (liveUser as any).factors : null;
    if (!rawFactors) {
      const { data: factorsData, error: factorsErr } = await supabase.auth.mfa.listFactors();
      if (factorsErr) {
        return {
          ok: false,
          user: liveUser,
          session,
          currentLevel: jwtAal,
          nextLevel: null,
          verifiedFactorsCount: 0,
          expiresAt: session.expires_at ? new Date(session.expires_at * 1000).toISOString() : null,
          reason: factorsErr.message || 'Unable to verify MFA factors.',
          transientError: isTransientAuthNetworkError(factorsErr),
        };
      }
      rawFactors = factorsData?.all || factorsData?.totp || [];
    }

    const verifiedTotp = rawFactors.filter(
      (f: any) => f.status === 'verified' && (!f.factor_type || f.factor_type === 'totp')
    );
    const currentLevel = jwtAal;
    const nextLevel: 'aal1' | 'aal2' | null =
      verifiedTotp.length > 0 ? 'aal2' : currentLevel;

    const expiresAt = session.expires_at ? new Date(session.expires_at * 1000).toISOString() : null;

    if (verifiedTotp.length === 0) {
      return {
        ok: false,
        user: liveUser,
        session,
        currentLevel,
        nextLevel,
        verifiedFactorsCount: 0,
        expiresAt,
        reason: 'TOTP authenticator enrollment is required.',
      };
    }

    if (currentLevel !== 'aal2') {
      return {
        ok: false,
        user: liveUser,
        session,
        currentLevel,
        nextLevel,
        verifiedFactorsCount: verifiedTotp.length,
        expiresAt,
        reason: 'Six-digit TOTP verification (AAL2) is required.',
      };
    }

    try {
      localStorage.setItem('fesline_owner_supabase_uid', liveUser.id);
      if (liveUser.email) {
        localStorage.setItem('fesline_owner_supabase_email', liveUser.email);
      }
    } catch {}

    return {
      ok: true,
      user: liveUser,
      session,
      currentLevel: 'aal2',
      nextLevel: nextLevel || 'aal2',
      verifiedFactorsCount: verifiedTotp.length,
      expiresAt,
    };
  } catch (err: any) {
    return {
      ok: false,
      user: null,
      session: null,
      currentLevel: null,
      nextLevel: null,
      verifiedFactorsCount: 0,
      expiresAt: null,
      reason: err?.message || 'Security verification error.',
      transientError: isTransientAuthNetworkError(err),
    };
  }
}

/**
 * Lists all enrolled TOTP authenticator factors (both verified and unverified)
 * for the active administrator. Reads `data.all` because Supabase Auth JS
 * filters `data.totp` to verified-only factors.
 */
export async function listAdminTotpFactors(): Promise<{
  verified: AdminTotpFactorInfo[];
  unverified: AdminTotpFactorInfo[];
}> {
  const { data, error } = await supabase.auth.mfa.listFactors();
  if (error) {
    throw new Error(error.message || 'Failed to load enrolled MFA devices.');
  }
  const sourceList =
    Array.isArray(data?.all) && data.all.length > 0
      ? data.all.filter((f) => !f.factor_type || f.factor_type === 'totp')
      : data?.totp || [];

  const allTotp: AdminTotpFactorInfo[] = sourceList.map((f) => ({
    id: f.id,
    friendlyName: (f.friendly_name || 'Authenticator App').trim(),
    status: f.status === 'verified' ? 'verified' : 'unverified',
    createdAt: f.created_at,
    updatedAt: f.updated_at,
  }));

  return {
    verified: allTotp.filter((f) => f.status === 'verified'),
    unverified: allTotp.filter((f) => f.status === 'unverified'),
  };
}

/**
 * Starts one-time QR enrollment for Duo Mobile / Google Authenticator / TOTP apps.
 * Cleans up any abandoned unverified factors first so enrollment never hits stale duplicates.
 */
export async function startAdminTotpEnrollment(
  friendlyName = 'Duo Mobile Authenticator'
): Promise<TotpEnrollmentPayload> {
  const { data: sessionData } = await supabase.auth.getSession();
  const user = sessionData?.session?.user;
  if (!user || !isRealOwnerUser(user)) {
    throw new Error('Confirmed authorized administrator credentials are required before enrolling MFA.');
  }

  // Clean up any abandoned unverified TOTP factors before creating a fresh QR enrollment
  const { unverified, verified } = await listAdminTotpFactors();
  for (const stale of unverified) {
    try {
      await supabase.auth.mfa.unenroll({ factorId: stale.id });
    } catch {}
  }

  // Ensure a unique friendly name if multiple authenticator devices are enrolled
  const existingNames = new Set(verified.map((f) => f.friendlyName.toLowerCase()));
  let finalFriendlyName = friendlyName.trim() || 'Duo Mobile Authenticator';
  if (existingNames.has(finalFriendlyName.toLowerCase())) {
    finalFriendlyName = `${finalFriendlyName} (${verified.length + 1})`;
  }

  const { data, error } = await supabase.auth.mfa.enroll({
    factorType: 'totp',
    friendlyName: finalFriendlyName,
    issuer: 'Fesline Engineering',
  });

  if (error || !data?.id || !data?.totp) {
    throw new Error(error?.message || 'Unable to generate authenticator QR enrollment.');
  }

  const rawQr = String(data.totp.qr_code || '').trim();
  let formattedQr = '';
  if (rawQr.startsWith('data:image/svg+xml')) {
    const commaIdx = rawQr.indexOf(',');
    if (commaIdx !== -1) {
      const prefix = rawQr.slice(0, commaIdx);
      const body = rawQr.slice(commaIdx + 1);
      formattedQr =
        !prefix.includes(';base64') && body.includes('<svg')
          ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(body)}`
          : rawQr;
    } else {
      formattedQr = rawQr;
    }
  } else if (rawQr.startsWith('data:image/')) {
    formattedQr = rawQr;
  } else if (rawQr) {
    formattedQr = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawQr)}`;
  }

  return {
    factorId: data.id,
    qrCode: formattedQr,
    secret: data.totp.secret,
    uri: data.totp.uri,
    friendlyName: data.friendly_name || finalFriendlyName,
  };
}

/**
 * Safely removes an abandoned unverified TOTP enrollment when the user cancels setup.
 */
export async function cancelPendingTotpEnrollment(factorId?: string | null): Promise<void> {
  if (!factorId) return;
  try {
    const { unverified } = await listAdminTotpFactors();
    if (unverified.some((f) => f.id === factorId)) {
      await supabase.auth.mfa.unenroll({ factorId });
    }
  } catch {}
}

/**
 * Verifies a 6-digit TOTP code against a Supabase TOTP factor and confirms AAL2 promotion.
 */
export async function verifyAdminTotpChallenge(
  factorId: string,
  rawCode: string
): Promise<{ ok: boolean; user?: User; session?: Session; message?: string }> {
  const code = rawCode.replace(/\D/g, '').trim();
  if (!/^\d{6}$/.test(code)) {
    return { ok: false, message: 'Enter a valid 6-digit passcode from your authenticator app.' };
  }

  const { data: challengeData, error: challengeErr } = await supabase.auth.mfa.challengeAndVerify({
    factorId,
    code,
  });

  if (challengeErr) {
    return {
      ok: false,
      message: challengeErr.message || 'Incorrect or expired 6-digit authenticator code.',
    };
  }

  // Only refresh session if the saved session does not yet carry AAL2 claim
  try {
    const returnedToken = (challengeData as any)?.access_token;
    const { data: curSess } = await supabase.auth.getSession();
    const activeAal = getSessionAalClaim(curSess?.session);
    if (activeAal !== 'aal2' && (!returnedToken || getSessionAalClaim({ access_token: returnedToken } as any) !== 'aal2')) {
      await supabase.auth.refreshSession();
    }
  } catch {}

  const live = await verifyLiveAdminAal2();
  if (!live.ok || !live.user || !live.session) {
    return {
      ok: false,
      message: live.reason || 'Session did not reach AAL2 assurance level.',
    };
  }

  return { ok: true, user: live.user, session: live.session };
}

/**
 * Removes an enrolled TOTP authenticator device while preventing removal of the final
 * active verified factor (so mandatory 2FA cannot be disabled or bypassed).
 */
export async function unenrollAdminFactor(
  factorId: string
): Promise<{ ok: boolean; message?: string }> {
  const live = await verifyLiveAdminAal2();
  if (!live.ok) {
    return {
      ok: false,
      message: 'Active AAL2 session required to manage authenticator devices.',
    };
  }

  const { verified, unverified } = await listAdminTotpFactors();
  const isVerifiedTarget = verified.some((f) => f.id === factorId);

  if (isVerifiedTarget && verified.length <= 1) {
    return {
      ok: false,
      message:
        'Cannot remove your only active authenticator device. Enroll a replacement device first so mandatory 2FA remains enforced.',
    };
  }

  if (!isVerifiedTarget && !unverified.some((f) => f.id === factorId)) {
    return { ok: false, message: 'Authenticator device not found.' };
  }

  const { error } = await supabase.auth.mfa.unenroll({ factorId });
  if (error) {
    return { ok: false, message: error.message || 'Unable to remove authenticator device.' };
  }
  return { ok: true };
}

async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs = 4000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Server-backed rate limit inspection for login, MFA verification, and recovery actions.
 */
export async function checkAdminAuthRateLimit(
  action: 'login' | 'mfa' | 'recovery',
  email?: string
): Promise<AuthRateLimitStatus> {
  try {
    const params = new URLSearchParams({ action });
    if (email) params.set('email', email.trim().toLowerCase());
    const resp = await fetchWithTimeout(
      `/api/admin/auth/status?${params.toString()}`,
      {
        method: 'GET',
        headers: { Accept: 'application/json' },
      },
      4000
    );
    const json = await resp.json().catch(() => null);
    if (resp.status === 429 && json) {
      return {
        blocked: true,
        remainingAttempts: 0,
        retryAfterSeconds: Number(json.retryAfterSeconds) || 900,
        lockedUntil: json.lockedUntil || null,
        message: json.message || 'Too many failed attempts. Please wait before trying again.',
      };
    }
    if (json) {
      return {
        blocked: Boolean(json.blocked),
        remainingAttempts: Number(json.remainingAttempts ?? 5),
        retryAfterSeconds: Number(json.retryAfterSeconds ?? 0),
        lockedUntil: json.lockedUntil || null,
        message: json.message,
      };
    }
  } catch {}
  return { blocked: false, remainingAttempts: 5, retryAfterSeconds: 0 };
}

/**
 * Records authentication success or failure with the server rate-limiter.
 */
export async function recordAdminAuthAttempt(params: {
  action: 'login' | 'mfa' | 'recovery';
  success: boolean;
  email?: string;
}): Promise<AuthRateLimitStatus> {
  try {
    const authHeaders = params.success ? await getAuthenticatedBearerHeaders() : {};
    const resp = await fetchWithTimeout(
      '/api/admin/auth/attempt',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify({
          action: params.action,
          success: params.success,
          email: params.email?.trim().toLowerCase() || undefined,
        }),
      },
      4000
    );
    const json = await resp.json().catch(() => null);
    if (json) {
      return {
        blocked: Boolean(json.blocked || resp.status === 429),
        remainingAttempts: Number(json.remainingAttempts ?? (params.success ? 5 : 0)),
        retryAfterSeconds: Number(json.retryAfterSeconds ?? 0),
        lockedUntil: json.lockedUntil || null,
        message: json.message,
      };
    }
  } catch {}
  return { blocked: false, remainingAttempts: 5, retryAfterSeconds: 0 };
}

/**
 * Sends a password reset link strictly to the explicitly authorized administrator email.
 */
export async function sendAdminPasswordRecovery(
  email: string
): Promise<{ ok: boolean; message: string }> {
  const cleanEmail = email.trim().toLowerCase();
  if (!isAuthorizedAdminEmail(cleanEmail)) {
    return {
      ok: false,
      message: 'Password recovery is restricted exclusively to the authorized administrator email.',
    };
  }

  const rate = await checkAdminAuthRateLimit('recovery', cleanEmail);
  if (rate.blocked) {
    return {
      ok: false,
      message:
        rate.message ||
        `Too many recovery requests. Please try again in ${Math.ceil(rate.retryAfterSeconds / 60)} minutes.`,
    };
  }

  const redirectTo =
    typeof window !== 'undefined' ? `${window.location.origin}/#profile` : undefined;
  const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
    redirectTo,
  });

  await recordAdminAuthAttempt({
    action: 'recovery',
    success: !error,
    email: cleanEmail,
  });

  if (error) {
    return {
      ok: false,
      message: error.message || 'Unable to send recovery email at this time.',
    };
  }

  return {
    ok: true,
    message:
      'Password recovery link dispatched. After resetting your password, your authenticator 6-digit TOTP code will still be required to complete sign-in.',
  };
}

/**
 * Signs out the administrator session (default: global across all active sessions/devices)
 * and clears cached local UID/email hints.
 */
export async function signOutAdminSession(scope: 'global' | 'local' = 'global'): Promise<void> {
  try {
    localStorage.removeItem('fesline_owner_supabase_uid');
    localStorage.removeItem('fesline_owner_supabase_email');
  } catch {}
  try {
    await supabase.auth.signOut({ scope });
  } catch {
    try {
      await supabase.auth.signOut();
    } catch {}
  }
}
