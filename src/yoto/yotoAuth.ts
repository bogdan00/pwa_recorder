import {
  DEFAULT_AUTH_FETCH_TIMEOUT_MS,
  fetchWithTimeout,
} from '../utils/fetchWithTimeout';

export type YotoAuthStatus = 'disconnected' | 'connected' | 'expired';

export interface YotoAuthState {
  status: YotoAuthStatus;
  clientId: string;
  accessToken: string | null;
  expiresAt: number | null;
  hasRefreshToken: boolean;
  isRefreshing: boolean;
  connectedAt: number | null;
  lastError: string | null;
}

export interface YotoRedirectResult {
  handled: boolean;
  ok: boolean;
  returnProjectId?: string;
  error?: string;
}

interface StoredYotoAuth {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  connectedAt: number;
}

interface PendingYotoPkce {
  codeVerifier: string;
  state: string;
  redirectUri: string;
  returnProjectId?: string;
  createdAt: number;
}

export const DEFAULT_YOTO_CLIENT_ID = 'tpc_29841xBuigFLeAWkgRXNwp';
export const YOTO_AUTH_AUTHORIZE_URL = 'https://login.yotoplay.com/authorize';
export const YOTO_AUTH_TOKEN_URL = 'https://login.yotoplay.com/oauth/token';
export const YOTO_API_AUDIENCE = 'https://api.yotoplay.com';
export const YOTO_OAUTH_SCOPES =
  'user:content:manage family:library:view family:devices:view family:devices:control offline_access';

const YOTO_AUTH_STORAGE_KEY = 'storytape.yotoAuth.v1';
const YOTO_PKCE_STORAGE_KEY = 'storytape.yotoPkce.v1';
const PKCE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const ACCESS_TOKEN_REFRESH_BUFFER_MS = 60 * 1000; // refresh 60s before expiry

type AuthListener = (state: YotoAuthState) => void;

export function getYotoClientId(): string {
  const fromEnv =
    typeof import.meta !== 'undefined' &&
    import.meta.env &&
    typeof import.meta.env.VITE_YOTO_CLIENT_ID === 'string'
      ? import.meta.env.VITE_YOTO_CLIENT_ID.trim()
      : '';
  return fromEnv || DEFAULT_YOTO_CLIENT_ID;
}

export function getYotoRedirectUri(): string {
  if (typeof window === 'undefined') {
    return 'https://bogdan00.github.io/pwa_recorder/yoto-callback.html';
  }
  const base =
    (typeof import.meta !== 'undefined' &&
      import.meta.env &&
      import.meta.env.BASE_URL) ||
    '/';
  const normalizedBase = base.endsWith('/') ? base : `${base}/`;
  return `${window.location.origin}${normalizedBase}yoto-callback.html`;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function generateRandomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export async function generatePkcePair(): Promise<{
  codeVerifier: string;
  codeChallenge: string;
}> {
  const codeVerifier = generateRandomBase64Url(32);
  const encoded = new TextEncoder().encode(codeVerifier);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  const codeChallenge = bytesToBase64Url(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

export function decodeJwtExpMs(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    const payload = JSON.parse(atob(padded)) as { exp?: unknown };
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
    return null;
  } catch {
    return null;
  }
}

function resolveExpiresAt(
  accessToken: string,
  expiresInSec: unknown,
  nowMs: number,
): number {
  const fromJwt = decodeJwtExpMs(accessToken);
  if (fromJwt && fromJwt > nowMs) {
    return fromJwt;
  }
  const sec =
    typeof expiresInSec === 'number' && Number.isFinite(expiresInSec) && expiresInSec > 0
      ? expiresInSec
      : 3600;
  return nowMs + sec * 1000;
}

function readStoredAuth(): StoredYotoAuth | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(YOTO_AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredYotoAuth>;
    if (
      typeof parsed.accessToken !== 'string' ||
      !parsed.accessToken ||
      typeof parsed.expiresAt !== 'number'
    ) {
      return null;
    }
    return {
      accessToken: parsed.accessToken,
      refreshToken:
        typeof parsed.refreshToken === 'string' && parsed.refreshToken
          ? parsed.refreshToken
          : undefined,
      expiresAt: parsed.expiresAt,
      connectedAt:
        typeof parsed.connectedAt === 'number' ? parsed.connectedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

function writeStoredAuth(auth: StoredYotoAuth | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!auth) {
      window.localStorage.removeItem(YOTO_AUTH_STORAGE_KEY);
    } else {
      window.localStorage.setItem(YOTO_AUTH_STORAGE_KEY, JSON.stringify(auth));
    }
  } catch {
    // Ignore private-mode storage quota errors
  }
}

function readPendingPkce(): PendingYotoPkce | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(YOTO_PKCE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingYotoPkce>;
    if (
      typeof parsed.codeVerifier !== 'string' ||
      typeof parsed.state !== 'string' ||
      typeof parsed.redirectUri !== 'string' ||
      typeof parsed.createdAt !== 'number'
    ) {
      return null;
    }
    if (Date.now() - parsed.createdAt > PKCE_TTL_MS) {
      window.localStorage.removeItem(YOTO_PKCE_STORAGE_KEY);
      return null;
    }
    return {
      codeVerifier: parsed.codeVerifier,
      state: parsed.state,
      redirectUri: parsed.redirectUri,
      returnProjectId:
        typeof parsed.returnProjectId === 'string'
          ? parsed.returnProjectId
          : undefined,
      createdAt: parsed.createdAt,
    };
  } catch {
    return null;
  }
}

function writePendingPkce(pending: PendingYotoPkce | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!pending) {
      window.localStorage.removeItem(YOTO_PKCE_STORAGE_KEY);
    } else {
      window.localStorage.setItem(YOTO_PKCE_STORAGE_KEY, JSON.stringify(pending));
    }
  } catch {
    // Ignore storage errors
  }
}

interface YotoTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

export class YotoAuthManager {
  private stored: StoredYotoAuth | null = null;
  private isRefreshing = false;
  private lastError: string | null = null;
  private refreshPromise: Promise<string | null> | null = null;
  private redirectCompletionPromise: Promise<YotoRedirectResult> | null = null;
  private listeners = new Set<AuthListener>();

  constructor() {
    this.stored = readStoredAuth();
  }

  getState(): YotoAuthState {
    const clientId = getYotoClientId();
    if (!this.stored) {
      return {
        status: 'disconnected',
        clientId,
        accessToken: null,
        expiresAt: null,
        hasRefreshToken: false,
        isRefreshing: this.isRefreshing,
        connectedAt: null,
        lastError: this.lastError,
      };
    }

    const now = Date.now();
    const isFresh =
      this.stored.expiresAt > now + ACCESS_TOKEN_REFRESH_BUFFER_MS;
    const status: YotoAuthStatus =
      isFresh || Boolean(this.stored.refreshToken) ? 'connected' : 'expired';

    return {
      status,
      clientId,
      accessToken: this.stored.accessToken,
      expiresAt: this.stored.expiresAt,
      hasRefreshToken: Boolean(this.stored.refreshToken),
      isRefreshing: this.isRefreshing,
      connectedAt: this.stored.connectedAt,
      lastError: this.lastError,
    };
  }

  subscribe(listener: AuthListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  /**
   * Reload state from localStorage (used by tests and cross-tab sync).
   */
  reloadFromStorage(): void {
    this.stored = readStoredAuth();
    this.isRefreshing = false;
    this.refreshPromise = null;
    this.redirectCompletionPromise = null;
    this.lastError = null;
    this.emit();
  }

  async buildAuthorizeUrl(options?: {
    returnProjectId?: string;
  }): Promise<string> {
    const clientId = getYotoClientId();
    const redirectUri = getYotoRedirectUri();
    const { codeVerifier, codeChallenge } = await generatePkcePair();
    const state = `yoto:${generateRandomBase64Url(16)}`;

    writePendingPkce({
      codeVerifier,
      state,
      redirectUri,
      returnProjectId: options?.returnProjectId,
      createdAt: Date.now(),
    });

    const params = new URLSearchParams({
      audience: YOTO_API_AUDIENCE,
      scope: YOTO_OAUTH_SCOPES,
      response_type: 'code',
      client_id: clientId,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      redirect_uri: redirectUri,
      state,
    });

    return `${YOTO_AUTH_AUTHORIZE_URL}?${params.toString()}`;
  }

  async startSignIn(options?: { returnProjectId?: string }): Promise<void> {
    this.lastError = null;
    const url = await this.buildAuthorizeUrl(options);
    if (typeof window !== 'undefined') {
      window.location.assign(url);
    }
  }

  async completeRedirectIfPresent(): Promise<YotoRedirectResult> {
    if (this.redirectCompletionPromise) {
      return this.redirectCompletionPromise;
    }
    const promise = this.runCompleteRedirectIfPresent();
    this.redirectCompletionPromise = promise;
    try {
      return await promise;
    } finally {
      this.redirectCompletionPromise = null;
    }
  }

  private async runCompleteRedirectIfPresent(): Promise<YotoRedirectResult> {
    if (typeof window === 'undefined') {
      return { handled: false, ok: false };
    }

    const url = new URL(window.location.href);
    const isYotoCallbackPath = url.pathname.endsWith('/yoto-callback.html');
    const code =
      url.searchParams.get('yoto_code') ??
      (isYotoCallbackPath || url.searchParams.get('state')?.startsWith('yoto:')
        ? url.searchParams.get('code')
        : null);
    const state =
      url.searchParams.get('yoto_state') ??
      (isYotoCallbackPath || url.searchParams.get('state')?.startsWith('yoto:')
        ? url.searchParams.get('state')
        : null);
    const oauthError =
      url.searchParams.get('yoto_error') ??
      (isYotoCallbackPath ? url.searchParams.get('error') : null);
    const oauthErrorDesc =
      url.searchParams.get('yoto_error_description') ??
      (isYotoCallbackPath ? url.searchParams.get('error_description') : null);

    if (!code && !oauthError) {
      return { handled: false, ok: false };
    }

    // Strip OAuth query parameters immediately so reloads never replay a single-use code
    url.searchParams.delete('yoto_code');
    url.searchParams.delete('yoto_state');
    url.searchParams.delete('yoto_error');
    url.searchParams.delete('yoto_error_description');
    url.searchParams.delete('code');
    url.searchParams.delete('state');
    url.searchParams.delete('error');
    url.searchParams.delete('error_description');
    const cleanPathname = isYotoCallbackPath
      ? url.pathname.replace(/yoto-callback\.html$/, '')
      : url.pathname;
    const cleaned = `${cleanPathname}${url.search}${url.hash}`;
    window.history.replaceState(window.history.state, '', cleaned);

    const pending = readPendingPkce();
    writePendingPkce(null);

    if (oauthError) {
      const message =
        oauthErrorDesc ||
        (oauthError === 'access_denied'
          ? 'Yoto sign-in was cancelled or scopes were not approved.'
          : `Yoto sign-in failed (${oauthError}).`);
      this.lastError = message;
      this.emit();
      return {
        handled: true,
        ok: false,
        returnProjectId: pending?.returnProjectId,
        error: message,
      };
    }

    if (!pending || !state || pending.state !== state) {
      const message =
        'Yoto sign-in session expired or did not match. Please try connecting again.';
      this.lastError = message;
      this.emit();
      return {
        handled: true,
        ok: false,
        returnProjectId: pending?.returnProjectId,
        error: message,
      };
    }

    try {
      const clientId = getYotoClientId();
      const response = await fetchWithTimeout(
        YOTO_AUTH_TOKEN_URL,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: clientId,
            code_verifier: pending.codeVerifier,
            code: code!,
            redirect_uri: pending.redirectUri,
          }),
        },
        { timeoutMs: DEFAULT_AUTH_FETCH_TIMEOUT_MS, label: 'Yoto sign-in' },
      );

      const payload = (await response.json().catch(() => ({}))) as YotoTokenResponse;
      if (!response.ok || !payload.access_token) {
        const message =
          payload.error_description ||
          payload.error ||
          `Failed to complete Yoto sign-in (HTTP ${response.status}).`;
        this.lastError = message;
        this.emit();
        return {
          handled: true,
          ok: false,
          returnProjectId: pending.returnProjectId,
          error: message,
        };
      }

      const now = Date.now();
      this.stored = {
        accessToken: payload.access_token,
        refreshToken: payload.refresh_token,
        expiresAt: resolveExpiresAt(payload.access_token, payload.expires_in, now),
        connectedAt: now,
      };
      writeStoredAuth(this.stored);
      this.lastError = null;
      this.emit();

      return {
        handled: true,
        ok: true,
        returnProjectId: pending.returnProjectId,
      };
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Network error while finishing Yoto sign-in.';
      this.lastError = message;
      this.emit();
      return {
        handled: true,
        ok: false,
        returnProjectId: pending.returnProjectId,
        error: message,
      };
    }
  }

  /**
   * Returns a valid access token, transparently rotating the single-use
   * refresh token if expired or when `forceRefresh` is true.
   * Concurrent callers share a single in-flight refresh promise.
   */
  async ensureValidAccessToken(forceRefresh = false): Promise<string | null> {
    if (!this.stored) return null;

    const now = Date.now();
    if (
      !forceRefresh &&
      this.stored.expiresAt > now + ACCESS_TOKEN_REFRESH_BUFFER_MS
    ) {
      return this.stored.accessToken;
    }

    if (!this.stored.refreshToken) {
      this.lastError = 'Yoto session expired. Please reconnect your Yoto account.';
      this.emit();
      return null;
    }

    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    const activeRefreshToken = this.stored.refreshToken;
    this.isRefreshing = true;
    this.emit();

    this.refreshPromise = (async () => {
      try {
        const response = await fetchWithTimeout(
          YOTO_AUTH_TOKEN_URL,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
              grant_type: 'refresh_token',
              client_id: getYotoClientId(),
              refresh_token: activeRefreshToken,
            }),
          },
          { timeoutMs: DEFAULT_AUTH_FETCH_TIMEOUT_MS, label: 'Yoto token refresh' },
        );

        const payload = (await response.json().catch(() => ({}))) as YotoTokenResponse;

        if (!response.ok || !payload.access_token) {
          // Permanent revocation / invalid_grant: clear refresh token so user can reconnect cleanly
          if (
            response.status === 400 ||
            response.status === 401 ||
            response.status === 403 ||
            payload.error === 'invalid_grant'
          ) {
            if (this.stored) {
              this.stored = {
                ...this.stored,
                refreshToken: undefined,
                expiresAt: 0,
              };
              writeStoredAuth(this.stored);
            }
            this.lastError =
              'Yoto session expired. Please reconnect your Yoto account.';
            return null;
          }

          // Transient 5xx error: preserve refresh token for next attempt
          this.lastError =
            payload.error_description ||
            `Temporary Yoto auth error (HTTP ${response.status}).`;
          return null;
        }

        const refreshedAt = Date.now();
        // Refresh tokens are single-use: always atomically persist the rotated token
        const nextStored: StoredYotoAuth = {
          accessToken: payload.access_token,
          refreshToken: payload.refresh_token || activeRefreshToken,
          expiresAt: resolveExpiresAt(
            payload.access_token,
            payload.expires_in,
            refreshedAt,
          ),
          connectedAt: this.stored?.connectedAt ?? refreshedAt,
        };
        this.stored = nextStored;
        writeStoredAuth(nextStored);
        this.lastError = null;
        return nextStored.accessToken;
      } catch (err) {
        // Network/offline error: preserve refresh token so session recovers when online
        this.lastError =
          err instanceof Error
            ? err.message
            : 'Unable to reach Yoto to refresh session.';
        return null;
      } finally {
        this.isRefreshing = false;
        this.refreshPromise = null;
        this.emit();
      }
    })();

    return this.refreshPromise;
  }

  signOut(): void {
    this.stored = null;
    this.isRefreshing = false;
    this.refreshPromise = null;
    this.lastError = null;
    writeStoredAuth(null);
    writePendingPkce(null);
    this.emit();
  }
}

export const yotoAuth = new YotoAuthManager();
