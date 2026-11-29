/**
 * PlayStation Network, through the endpoints the PlayStation App uses (no public API).
 * Sign-in starts from an NPSSO cookie copied once from a signed-in browser; it is
 * exchanged for a refresh token (about two months) that renews the hourly access token.
 * When the refresh token runs out, a new NPSSO is needed.
 */
const AUTH_URL = 'https://ca.account.sony.com/api/authz/v3/oauth';
// The PlayStation App's public client (the same one psn-api and other tools use).
const CLIENT_ID = '09515159-7237-4370-9b40-3806e67c0891';
const CLIENT_BASIC = 'MDk1MTUxNTktNzIzNy00MzcwLTliNDAtMzgwNmU2N2MwODkxOnVjUGprYTV0bnRCMktxc1A=';
const REDIRECT_URI = 'com.scee.psxandroid.scecompcall://redirect';
const SCOPE = 'psn:mobile.v2.core psn:clientapp';
const GAMES_URL = 'https://m.np.playstation.com/api/gamelist/v2/users/me/titles';
const TIMEOUT_MS = 8_000;

export class PsnAuthError extends Error {}

/** Accepts the bare NPSSO, `npsso=...`, or the whole `{"npsso":"..."}` the ssocookie page shows. */
export function cleanNpsso(input) {
    const text = String(input ?? '').trim();
    const match = text.match(/"npsso"\s*:\s*"([^"]+)"/) ?? text.match(/^(?:npsso=)?([A-Za-z0-9]{32,128})$/);
    return match?.[1] ?? null;
}

const tokensFrom = (data, now) => {
    if (!data?.access_token || !data?.refresh_token) throw new PsnAuthError(data?.error_description ?? data?.error ?? 'PSN token refusé');
    return {
        accessToken: data.access_token,
        accessExpiresAt: new Date(now.getTime() + (data.expires_in ?? 3600) * 1000 - 60_000).toISOString(),
        refreshToken: data.refresh_token,
        refreshExpiresAt: new Date(now.getTime() + (data.refresh_token_expires_in ?? 60 * 86400) * 1000).toISOString(),
    };
};

async function tokenRequest(params, { fetchImpl, now }) {
    const res = await fetchImpl(`${AUTH_URL}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${CLIENT_BASIC}` },
        body: new URLSearchParams({ ...params, token_format: 'jwt' }).toString(),
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new PsnAuthError(`PSN : connexion refusée (${data?.error_description ?? data?.error ?? `HTTP ${res.status}`})`);
    return tokensFrom(data, now);
}

/** NPSSO → authorization code → tokens. */
export async function signIn(npsso, { fetchImpl = fetch, now = new Date() } = {}) {
    const url = `${AUTH_URL}/authorize?${new URLSearchParams({
        access_type: 'offline', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: 'code', scope: SCOPE,
    })}`;
    const res = await fetchImpl(url, { headers: { Cookie: `npsso=${npsso}` }, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    const code = new URL(res.headers.get('location') ?? 'x:/', 'x:/').searchParams.get('code');
    if (!code) throw new PsnAuthError('PSN : NPSSO refusé ou expiré, il faut en copier un nouveau');
    return tokenRequest({ code, redirect_uri: REDIRECT_URI, grant_type: 'authorization_code' }, { fetchImpl, now });
}

/** Tokens with a valid access token, refreshed when needed (returns the same object when still good). */
export async function freshTokens(tokens, { fetchImpl = fetch, now = new Date() } = {}) {
    if (!tokens?.refreshToken) throw new PsnAuthError('PSN non connecté');
    if (Date.parse(tokens.accessExpiresAt) > now.getTime()) return tokens;
    if (Date.parse(tokens.refreshExpiresAt) <= now.getTime()) throw new PsnAuthError('PSN : connexion expirée, il faut un nouveau NPSSO');
    const next = await tokenRequest({ refresh_token: tokens.refreshToken, grant_type: 'refresh_token', scope: SCOPE }, { fetchImpl, now });
    // Sony may hand back the same refresh token without a new lifetime: keep the known end date then.
    if (next.refreshToken === tokens.refreshToken || Date.parse(next.refreshExpiresAt) <= now.getTime()) next.refreshExpiresAt = tokens.refreshExpiresAt;
    return next;
}

/** `PT12H3M4S` (or `P1DT...`) → minutes. */
export function durationMinutes(iso) {
    const m = String(iso ?? '').match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/);
    if (!m) return 0;
    const [, d = 0, h = 0, min = 0, s = 0] = m;
    return Number(d) * 1440 + Number(h) * 60 + Number(min) + Number(s) / 60;
}

const SYSTEM = { ps4_game: 'ps4', ps5_native_game: 'ps5' };

/** Every PS4/PS5 title the account played, with its lifetime play time in minutes. */
export async function getPlayedGames(tokens, { fetchImpl = fetch } = {}) {
    const games = [];
    for (let offset = 0, page = 0; offset != null && page < 10; page++) {
        const url = `${GAMES_URL}?${new URLSearchParams({ categories: 'ps4_game,ps5_native_game', limit: '200', offset: String(offset) })}`;
        const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${tokens.accessToken}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (res.status === 401 || res.status === 403) throw new PsnAuthError(`PSN : accès refusé (HTTP ${res.status})`);
        if (!res.ok) throw new Error(`PSN liste des jeux HTTP ${res.status}`);
        const data = await res.json();
        for (const t of data.titles ?? []) {
            if (!SYSTEM[t.category]) continue;
            games.push({
                titleId: t.titleId,
                name: String(t.name ?? t.titleId).replace(/[™®©]/g, '').replace(/\s+/g, ' ').trim(),
                system: SYSTEM[t.category],
                minutes: durationMinutes(t.playDuration),
                lastPlayed: Date.parse(t.lastPlayedDateTime ?? '') || 0,
                cover: t.imageUrl ?? null,
            });
        }
        offset = data.nextOffset ?? null;
    }
    return games;
}
