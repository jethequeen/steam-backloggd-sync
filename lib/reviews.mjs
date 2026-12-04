import { AuthError, normaliseSessions } from './backloggd.mjs';

/**
 * « Review en attente »: games that are done, or as good as done, and have no review yet.
 *
 * - A game on Playing whose total time reaches 90 % of HowLongToBeat's main story time (or
 *   passes it), or that has not been played for 3 months, is set to Completed (and leaves
 *   Playing), then listed for its review.
 * - Catch-up: games already Completed, played or finished in the last 12 months, without
 *   a review, are listed too.
 * A game leaves the list once it has a review, or when it is ignored or put back on Playing.
 *
 * The library can be long, so a scan is a queue worked through over several runs.
 * Everything lives in its own blob, apart from the sync state, so the two never overwrite
 * each other.
 */

export const NEAR_RATIO = 0.9;
export const IDLE_DAYS = 90;
export const CATCHUP_DAYS = 365;
const SCAN_EVERY_MS = 12 * 3600_000;
// A completed game last played over a year ago does not change: looked at again monthly.
const OLD_RECHECK_MS = 30 * 86_400_000;
const HLTB_RETRY_MS = 86_400_000;
const HLTB_REFRESH_MS = 90 * 86_400_000;
const MAX_PLAYING_PAGES = 10;
const MAX_PLAYED_PAGES = 8;
const LOG_SIZE = 20;

export function emptyReviews() {
    return { items: {}, ignored: {}, kept: {}, hltb: {}, seen: {}, queue: [], scan: null, lastScan: null, error: null, log: [] };
}

const DAY_MS = 86_400_000;
const isoDay = (d) => d.toISOString().slice(0, 10);
const daysBefore = (now, days) => isoDay(new Date(now.getTime() - days * DAY_MS));
const firstDate = (...values) => values.map((v) => (typeof v === 'string' ? /^\d{4}-\d{2}-\d{2}/.exec(v)?.[0] : null)).find(Boolean) ?? null;

/** Total minutes, last session date and review status of one game, from its Backloggd log. */
export function summarise(log, playthroughs) {
    let minutes = 0;
    let lastSession = null;
    let finished = null;
    for (const p of playthroughs) {
        const sessions = normaliseSessions(p.play_dates);
        for (const s of sessions) {
            minutes += (s.hours ?? 0) * 60 + (s.minutes ?? 0);
            const end = s.endDate ?? s.startDate;
            if (end && (!lastSession || end > lastSession)) lastSession = end;
            const fin = firstDate(s.finishMark);
            if (fin && (!finished || fin > finished)) finished = fin;
        }
        // Time typed by hand on the playthrough, without sessions.
        if (!sessions.length) minutes += (Number(p.hours) || 0) * 60 + (Number(p.minutes) || 0);
    }
    const reviewed = playthroughs.some((p) => String(p.review ?? '').trim()) || Boolean(String(log?.review ?? '').trim());
    const last = playthroughs.at(-1) ?? {};
    // For the catch-up list: when the game was last played or finished, whatever recorded it.
    const activity = [lastSession, finished, firstDate(last.finish_date, last.end_date, last.updated_at, log?.finished_at, log?.updated_at)]
        .filter(Boolean).sort().at(-1) ?? null;
    return { minutes, lastSession, activity, reviewed, status: log?.status ?? null, playing: Boolean(log?.is_playing), played: Boolean(log?.is_play) };
}

/** Why a game on Playing is ready for its review, or null. */
export function readyReason({ minutes, lastSession }, hltbMinutes, now) {
    if (hltbMinutes && minutes >= hltbMinutes) return 'over';
    if (hltbMinutes && minutes >= hltbMinutes * NEAR_RATIO) return 'near';
    if (lastSession && lastSession < daysBefore(now, IDLE_DAYS)) return 'idle';
    return null;
}

function note(r, at, text) {
    r.log = [{ at, text }, ...(r.log ?? [])].slice(0, LOG_SIZE);
}

async function hltbFor(r, hltb, game, now) {
    const cached = r.hltb[game.id];
    const age = cached ? now.getTime() - Date.parse(cached.at) : Infinity;
    if (cached && !cached.error && age < HLTB_REFRESH_MS) return cached;
    if (cached?.error && age < HLTB_RETRY_MS) return cached;
    try {
        const hit = await hltb.lookup(game.title);
        r.hltb[game.id] = hit ? { id: hit.id, name: hit.name, mainMinutes: hit.mainMinutes, at: now.toISOString() } : { none: true, at: now.toISOString() };
    } catch (err) {
        r.hltb[game.id] = { error: String(err.message ?? err), at: now.toISOString() };
    }
    return r.hltb[game.id];
}

/** Reads the library pages into a queue of games to look at. Returns false if a list was cut short. */
async function buildQueue(r, backloggd, now) {
    const queue = new Map();
    let complete = true;
    for (let page = 1; page <= MAX_PLAYING_PAGES; page++) {
        const cards = (await backloggd.libraryPage({ type: 'playing', page })) ?? [];
        const fresh = cards.filter((c) => !queue.has(c.id));
        for (const c of fresh) queue.set(c.id, { ...c, list: 'playing' });
        if (!fresh.length) break;
        if (page === MAX_PLAYING_PAGES) complete = false;
    }
    // Most recently played first, so the catch-up year comes early; the default sort otherwise.
    let sort = 'last_played';
    for (let page = 1; page <= MAX_PLAYED_PAGES; page++) {
        let cards = await backloggd.libraryPage({ type: 'played', sort, page });
        if (cards === null && page === 1 && sort !== 'added') {
            sort = 'added';
            cards = await backloggd.libraryPage({ type: 'played', sort, page });
        }
        const fresh = (cards ?? []).filter((c) => !queue.has(c.id));
        if (!fresh.length) break;
        for (const c of fresh) {
            const seen = r.seen[c.id];
            const old = seen && seen.status === 'completed' && !r.items[c.id] && (!seen.activity || seen.activity < daysBefore(now, CATCHUP_DAYS))
                && now.getTime() - Date.parse(seen.at) < OLD_RECHECK_MS;
            queue.set(c.id, { ...c, list: 'played', ...(old && { skip: true }) });
        }
        if (page === MAX_PLAYED_PAGES) complete = false;
    }
    r.queue = [...queue.values()].filter((g) => !g.skip);
    r.scan = { startedAt: now.toISOString(), ids: [...queue.keys()], complete };
}

async function examine(r, backloggd, hltb, game, now) {
    const { log, playthroughs } = await backloggd.getGameLog(game.id);
    const info = summarise(log, playthroughs);
    const at = now.toISOString();
    r.seen[game.id] = { at, status: info.status, activity: info.activity, reviewed: info.reviewed };
    const base = { id: game.id, slug: game.slug, title: game.title || game.slug, cover: game.cover ?? r.items[game.id]?.cover ?? null, minutes: info.minutes, lastSession: info.lastSession };

    if (info.reviewed || r.ignored[game.id]) {
        if (r.items[game.id] && info.reviewed) note(r, at, `Review écrite : ${base.title}`);
        delete r.items[game.id];
        return;
    }
    if (info.playing) {
        // Put back on Playing after being listed: the owner says it is not done.
        if (r.items[game.id]) {
            r.kept[game.id] = at;
            delete r.items[game.id];
        }
        if (r.kept[game.id]) return;
        const h = await hltbFor(r, hltb, base, now);
        const reason = readyReason(info, h?.mainMinutes, now);
        if (!reason) return;
        const { before, finishMark } = await backloggd.completeGame(game.id);
        r.items[game.id] = { ...base, reason, hltbMinutes: h?.mainMinutes ?? null, hltbId: h?.id ?? null, auto: true, completedAt: at, before, finishMark, activity: info.activity };
        note(r, at, `Passé en Completed : ${base.title}`);
        return;
    }
    if (info.status === 'completed') {
        const existing = r.items[game.id];
        if (existing) {
            r.items[game.id] = { ...existing, ...base, activity: info.activity };
        } else if (info.activity && info.activity >= daysBefore(now, CATCHUP_DAYS)) {
            const h = r.hltb[game.id];
            r.items[game.id] = { ...base, reason: 'catchup', hltbMinutes: h?.mainMinutes ?? null, hltbId: h?.id ?? null, auto: false, activity: info.activity };
        }
        return;
    }
    // Shelved, abandoned, back to the backlog...: no longer waiting for a review.
    delete r.items[game.id];
}

/**
 * Works on the scan for up to `budgetMs`: starts a new one when due (or `force`d), then
 * looks at queued games one by one. Saves nothing itself; the caller stores `r`.
 */
export async function scanReviews(r, backloggd, hltb, { now = new Date(), budgetMs = 20_000, force = false, clock = Date.now } = {}) {
    const deadline = clock() + budgetMs;
    const due = !r.lastScan || now.getTime() - Date.parse(r.lastScan) > SCAN_EVERY_MS;
    try {
        if (!r.queue?.length && (due || force)) await buildQueue(r, backloggd, now);
        while (r.queue?.length && clock() < deadline) {
            const game = r.queue[0];
            try {
                await examine(r, backloggd, hltb, game, now);
            } catch (err) {
                if (err instanceof AuthError) throw err;
                note(r, now.toISOString(), `${game.title || game.slug} : ${err.message ?? err}`);
            }
            r.queue.shift();
        }
        if (r.scan && !r.queue.length) {
            // A full pass: whatever is listed but no longer in the library is dropped.
            if (r.scan.complete) {
                const ids = new Set(r.scan.ids);
                for (const id of Object.keys(r.items)) if (!ids.has(Number(id))) delete r.items[id];
            }
            r.lastScan = now.toISOString();
            r.scan = null;
        }
        r.error = null;
    } catch (err) {
        r.error = { at: now.toISOString(), message: String(err.message ?? err), auth: err instanceof AuthError };
    }
    return r;
}

/** « Pas fini » : back on Playing as before, and never moved automatically again. */
export async function keepPlaying(r, backloggd, gameId, { now = new Date() } = {}) {
    const item = r.items[gameId];
    if (!item) return false;
    if (item.auto) await backloggd.restoreShelf(gameId, item.before, item.finishMark);
    r.kept[gameId] = now.toISOString();
    delete r.items[gameId];
    note(r, now.toISOString(), `Remis en cours : ${item.title}`);
    return true;
}

/** « Ignorer » : off the list for good (no review planned), the game stays as it is. */
export function ignoreReview(r, gameId, { now = new Date() } = {}) {
    const item = r.items[gameId];
    if (!item) return false;
    r.ignored[gameId] = { title: item.title, at: now.toISOString() };
    delete r.items[gameId];
    return true;
}
