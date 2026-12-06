import {
  AuthResponse,
  GoogleOAuthStatus,
  LoginData,
  RegisterData,
  UserProfile,
} from '../types/auth';

const BASE_URL = import.meta.env.VITE_API_BASE_URL || '';
export const TOKEN_STORAGE_KEY = 'mtcb_auth_token';

const OAUTH_ERROR_MESSAGES: Record<string, string> = {
  google_cancelled: 'Google sign-in was cancelled. You can try again, sign in with email, or continue as Guest.',
  google_not_configured:
    'Google OAuth 2.0 is not configured on this server yet. Use email/password authentication, continue as Guest, or configure GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.',
  invalid_oauth_state:
    'Google sign-in security state expired or could not be verified. Please start Google sign-in again.',
  missing_auth_code: 'Google did not return an authorization code. Please try again.',
  token_exchange_failed:
    'Could not complete Google token exchange. Verify server OAuth credentials and Authorized Redirect URI.',
  userinfo_failed: 'Could not retrieve your verified Google profile. Please try again.',
  unverified_google_email:
    'Your Google account email is not verified. Verify your email with Google before signing in.',
  google_profile_invalid: 'Google returned an incomplete profile. Please try another account.',
  google_network_error: 'Network error while communicating with Google OAuth. Please try again shortly.',
  google_oauth_failed: 'Google authentication failed. Please try again.',
};

export function formatOAuthError(code: string | null | undefined): string | null {
  if (!code) return null;
  const trimmed = code.trim();
  if (!trimmed) return null;
  return OAUTH_ERROR_MESSAGES[trimmed] || trimmed;
}

export function getStoredToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function storeAuthToken(token: string): void {
  try {
    sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
    // Ignore storage unavailability in restricted browser contexts
  }
}

export function clearAuthToken(): void {
  try {
    sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function extractAndClearOAuthRedirectParams(): {
  token: string | null;
  authError: string | null;
} {
  let token: string | null = null;
  let authError: string | null = null;

  if (typeof window === 'undefined') {
    return { token, authError };
  }

  let shouldReplaceUrl = false;
  const url = new URL(window.location.href);

  // Extract token cleanly from URL fragment (#auth_token=...) so tokens never appear in server logs
  if (url.hash && url.hash.includes('auth_token=')) {
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
    const rawToken = hashParams.get('auth_token');
    if (rawToken && rawToken.trim()) {
      token = rawToken.trim();
      hashParams.delete('auth_token');
      const remainingHash = hashParams.toString();
      url.hash = remainingHash ? `#${remainingHash}` : '';
      shouldReplaceUrl = true;
    }
  }

  // Extract OAuth error code cleanly from query string (?auth_error=...)
  const rawErr = url.searchParams.get('auth_error');
  if (rawErr) {
    authError = formatOAuthError(rawErr);
    url.searchParams.delete('auth_error');
    shouldReplaceUrl = true;
  }

  if (shouldReplaceUrl) {
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState({}, document.title, nextUrl || '/');
  }

  return { token, authError };
}

function extractApiErrorMessage(errData: any, fallback: string): string {
  if (!errData) return fallback;
  const detail = errData.detail;
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail) && detail.length > 0) {
    const first = detail[0];
    if (first && typeof first.msg === 'string') return first.msg;
  }
  if (detail && typeof detail.message === 'string') return detail.message;
  if (typeof errData.message === 'string') return errData.message;
  return fallback;
}

export function getGoogleLoginRedirectUrl(nextPath: string = '/'): string {
  const safeNext = nextPath.startsWith('/') && !nextPath.startsWith('//') ? nextPath : '/';
  const query = new URLSearchParams({ next: safeNext }).toString();
  return `${BASE_URL}/api/auth/google/login?${query}`;
}

export async function fetchGoogleOAuthStatus(): Promise<GoogleOAuthStatus> {
  const res = await fetch(`${BASE_URL}/api/auth/google/status`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error('Unable to verify Google OAuth configuration.');
  }
  return res.json();
}

export async function register(data: RegisterData): Promise<AuthResponse> {
  const res = await fetch(`${BASE_URL}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => null);
    throw new Error(extractApiErrorMessage(errData, `Registration failed (${res.status})`));
  }

  const payload: AuthResponse = await res.json();
  storeAuthToken(payload.token);
  return payload;
}

export async function login(data: LoginData): Promise<AuthResponse> {
  const res = await fetch(`${BASE_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => null);
    throw new Error(extractApiErrorMessage(errData, `Login failed (${res.status})`));
  }

  const payload: AuthResponse = await res.json();
  storeAuthToken(payload.token);
  return payload;
}

export async function logout(): Promise<void> {
  const token = getStoredToken();
  clearAuthToken();

  if (token) {
    try {
      await fetch(`${BASE_URL}/api/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {
      // Ignore network errors during client logout
    }
  }
}

export async function fetchCurrentProfile(): Promise<UserProfile | null> {
  const token = getStoredToken();
  if (!token) return null;

  const res = await fetch(`${BASE_URL}/api/auth/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!res.ok) {
    clearAuthToken();
    return null;
  }

  return res.json();
}
