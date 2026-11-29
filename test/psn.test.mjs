import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanNpsso, durationMinutes, freshTokens, getPlayedGames, PsnAuthError, signIn } from '../lib/psn.mjs';
import { emptyState, pushToBackloggd, recordPsnPlaytime } from '../lib/sync.mjs';

const tz = 'America/Toronto';
const now = new Date('2026-11-28T20:00:00Z');
const NPSSO = 'a'.repeat(64);

test('NPSSO is taken from the ssocookie page, a cookie or the bare value', () => {
    assert.equal(cleanNpsso(`{"npsso":"${NPSSO}"}`), NPSSO);
    assert.equal(cleanNpsso(`npsso=${NPSSO}`), NPSSO);
    assert.equal(cleanNpsso(` ${NPSSO}\n`), NPSSO);
    assert.equal(cleanNpsso('nope'), null);
});

test('PSN durations become minutes', () => {
    assert.equal(durationMinutes('PT228H56M30S'), 228 * 60 + 56.5);
    assert.equal(durationMinutes('P1DT2M'), 1442);
    assert.equal(durationMinutes('PT45S'), 0.75);
    assert.equal(durationMinutes(undefined), 0);
});

test('sign-in trades the NPSSO for a code, then tokens', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url).includes('/authorize')) {
            return new Response(null, { status: 302, headers: { location: 'com.scee.psxandroid.scecompcall://redirect/?code=v3.ABC&cid=x' } });
        }
        return Response.json({ access_token: 'acc', expires_in: 3600, refresh_token: 'ref', refresh_token_expires_in: 5183999 });
    };
    const t = await signIn(NPSSO, { fetchImpl, now });
    assert.equal(calls[0].init.headers.Cookie, `npsso=${NPSSO}`);
    assert.match(calls[1].init.body, /code=v3.ABC/);
    assert.equal(t.refreshToken, 'ref');
    assert.equal(t.refreshExpiresAt.slice(0, 10), '2027-01-27');
});

test('a refused NPSSO says so', async () => {
    const fetchImpl = async () => new Response(null, { status: 302, headers: { location: 'https://my.account.sony.com/?error=login_required' } });
    await assert.rejects(signIn(NPSSO, { fetchImpl, now }), PsnAuthError);
});

test('access tokens refresh only once expired, and keep the sign-in end date', async () => {
    const tokens = { accessToken: 'old', accessExpiresAt: '2026-11-28T19:00:00Z', refreshToken: 'ref', refreshExpiresAt: '2027-01-01T00:00:00Z' };
    let calls = 0;
    const fetchImpl = async () => { calls++; return Response.json({ access_token: 'new', expires_in: 3600, refresh_token: 'ref', refresh_token_expires_in: 5183999 }); };
    const fresh = await freshTokens(tokens, { fetchImpl, now });
    assert.equal(fresh.accessToken, 'new');
    assert.equal(fresh.refreshExpiresAt, tokens.refreshExpiresAt);
    assert.equal(await freshTokens(fresh, { fetchImpl, now }), fresh);
    assert.equal(calls, 1);
    await assert.rejects(freshTokens({ ...tokens, refreshExpiresAt: '2026-11-01T00:00:00Z' }, { fetchImpl, now }), PsnAuthError);
});

test('played games are read page by page, PS4 and PS5 only', async () => {
    const pages = [
        { titles: [{ titleId: 'PPSA01_00', name: 'Astro Bot™', category: 'ps5_native_game', playDuration: 'PT2H', lastPlayedDateTime: '2026-11-28T19:00:00Z' }], nextOffset: 1 },
        { titles: [{ titleId: 'CUSA02_00', name: 'Bloodborne', category: 'ps4_game', playDuration: 'PT10M' }, { titleId: 'X', name: 'PC', category: 'pspc_game', playDuration: 'PT1H' }] },
    ];
    let i = 0;
    const games = await getPlayedGames({ accessToken: 'acc' }, { fetchImpl: async () => Response.json(pages[i++]) });
    assert.deepEqual(games.map((g) => [g.titleId, g.name, g.system, g.minutes]), [['PPSA01_00', 'Astro Bot', 'ps5', 120], ['CUSA02_00', 'Bloodborne', 'ps4', 10]]);
});

test('PSN totals turn into daily play, tagged with the console', () => {
    let s = recordPsnPlaytime(emptyState(), [{ titleId: 'PPSA01_00', name: 'Astro Bot', system: 'ps5', minutes: 120 }], { now, timeZone: tz }).state;
    assert.deepEqual(s.days, {});
    const r = recordPsnPlaytime(s, [
        { titleId: 'PPSA01_00', name: 'Astro Bot', system: 'ps5', minutes: 150 },
        { titleId: 'CUSA02_00', name: 'Bloodborne', system: 'ps4', minutes: 600, lastPlayed: now.getTime() - 30 * 86400e3 },
        { titleId: 'CUSA03_00', name: 'New', system: 'ps4', minutes: 20, lastPlayed: now.getTime() - 600e3 },
    ], { now, timeZone: tz });
    s = r.state;
    assert.deepEqual(r.gained.map((g) => [g.appid, g.minutes]), [['psn:PPSA01_00', 30], ['psn:CUSA03_00', 20]]);
    assert.deepEqual(s.days['psn:PPSA01_00|2026-11-28'], { appid: 'psn:PPSA01_00', name: 'Astro Bot', date: '2026-11-28', minutes: 30, system: 'ps5', device: 'psn', synced: false });
});

test('seconds under a minute keep adding up instead of being lost', () => {
    let s = emptyState();
    s.psnSnapshot = { A: 10 };
    s = recordPsnPlaytime(s, [{ titleId: 'A', name: 'A', system: 'ps5', minutes: 10.5 }], { now, timeZone: tz }).state;
    assert.equal(s.psnSnapshot.A, 10);
    s = recordPsnPlaytime(s, [{ titleId: 'A', name: 'A', system: 'ps5', minutes: 11.2 }], { now, timeZone: tz }).state;
    assert.equal(Math.round(s.days['psn:A|2026-11-28'].minutes * 10), 12);
});

test('a PS5 day is written with the PS5 platform', async () => {
    const s = emptyState();
    s.mappings['psn:PPSA01_00'] = { id: 7, slug: 'astro-bot' };
    s.days['psn:PPSA01_00|2026-11-28'] = { appid: 'psn:PPSA01_00', name: 'Astro Bot', date: '2026-11-28', minutes: 30, system: 'ps5', device: 'psn', synced: false };
    const writes = [];
    await pushToBackloggd(s, { upsertDailySession: async (w) => { writes.push(w); return { sessionId: 1 }; } }, { now });
    assert.equal(writes[0].platform, 167);
    assert.deepEqual(s.history['7|2026-11-28'].sources, ['psn']);
    assert.equal(s.history['7|2026-11-28'].platform, 'ps5');
});
