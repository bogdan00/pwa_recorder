import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  YOTO_AUTH_TOKEN_URL,
  YotoAuthManager,
  generatePkcePair,
} from '../yotoAuth';

describe('YotoAuthManager (OAuth 2.0 PKCE + rotating refresh tokens)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, '', '/pwa_recorder/');
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('generates a valid S256 PKCE verifier/challenge pair using Web Crypto', async () => {
    const pair = await generatePkcePair();
    expect(pair.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(pair.codeChallenge.length).toBeGreaterThanOrEqual(43);
    expect(pair.codeChallenge).not.toBe(pair.codeVerifier);
    expect(pair.codeVerifier).not.toMatch(/[+/=]/);
    expect(pair.codeChallenge).not.toMatch(/[+/=]/);
  });

  it('completes OAuth redirect callback, exchanges code with PKCE verifier, and strips query params', async () => {
    const auth = new YotoAuthManager();
    const authorizeUrl = await auth.buildAuthorizeUrl({
      returnProjectId: 'book-99',
    });
    const parsed = new URL(authorizeUrl);
    const state = parsed.searchParams.get('state');
    expect(state).toMatch(/^yoto:/);
    expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsed.searchParams.get('scope')).toContain('user:content:manage');
    expect(parsed.searchParams.get('scope')).toContain('offline_access');

    window.history.replaceState(
      null,
      '',
      `/pwa_recorder/?yoto_code=auth-code-123&yoto_state=${encodeURIComponent(state!)}`,
    );

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: 'yoto-access-1',
          refresh_token: 'yoto-refresh-1',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await auth.completeRedirectIfPresent();
    expect(res).toEqual({
      handled: true,
      ok: true,
      returnProjectId: 'book-99',
    });
    expect(window.location.search).toBe('');
    expect(auth.getState().status).toBe('connected');
    expect(auth.getState().accessToken).toBe('yoto-access-1');
    expect(auth.getState().hasRefreshToken).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(YOTO_AUTH_TOKEN_URL);
  });

  it('rejects mismatched OAuth state and strips query params', async () => {
    const auth = new YotoAuthManager();
    await auth.buildAuthorizeUrl({ returnProjectId: 'book-1' });
    window.history.replaceState(
      null,
      '',
      '/pwa_recorder/?yoto_code=abc&yoto_state=wrong-state',
    );

    const res = await auth.completeRedirectIfPresent();
    expect(res.handled).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/expired|did not match/i);
    expect(window.location.search).toBe('');
    expect(auth.getState().status).toBe('disconnected');
  });

  it('deduplicates concurrent rotating refresh requests and persists the new refresh token', async () => {
    window.localStorage.setItem(
      'storytape.yotoAuth.v1',
      JSON.stringify({
        accessToken: 'expired-access',
        refreshToken: 'refresh-v1',
        expiresAt: Date.now() - 10_000,
        connectedAt: Date.now() - 100_000,
      }),
    );

    const auth = new YotoAuthManager();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: 'fresh-access-v2',
          refresh_token: 'refresh-v2',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const [t1, t2, t3] = await Promise.all([
      auth.ensureValidAccessToken(),
      auth.ensureValidAccessToken(),
      auth.ensureValidAccessToken(),
    ]);

    expect(t1).toBe('fresh-access-v2');
    expect(t2).toBe('fresh-access-v2');
    expect(t3).toBe('fresh-access-v2');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const saved = JSON.parse(
      window.localStorage.getItem('storytape.yotoAuth.v1') || '{}',
    ) as { refreshToken?: string; accessToken?: string };
    expect(saved.accessToken).toBe('fresh-access-v2');
    expect(saved.refreshToken).toBe('refresh-v2');
  });

  it('preserves refresh token on transient 503/network errors but clears it on invalid_grant', async () => {
    window.localStorage.setItem(
      'storytape.yotoAuth.v1',
      JSON.stringify({
        accessToken: 'expired-access',
        refreshToken: 'refresh-v1',
        expiresAt: Date.now() - 10_000,
        connectedAt: Date.now() - 100_000,
      }),
    );

    const auth = new YotoAuthManager();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('Service Unavailable', { status: 503 })),
    );

    const first = await auth.ensureValidAccessToken();
    expect(first).toBeNull();
    expect(auth.getState().hasRefreshToken).toBe(true);
    expect(auth.getState().status).toBe('connected');

    // Now simulate permanent revocation (invalid_grant)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: 'invalid_grant' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );

    const second = await auth.ensureValidAccessToken();
    expect(second).toBeNull();
    expect(auth.getState().hasRefreshToken).toBe(false);
    expect(auth.getState().status).toBe('expired');
  });
});
