import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyReviews, ignoreReview, keepPlaying, readyReason, scanReviews, summarise } from '../lib/reviews.mjs';
import { parseGameCards } from '../lib/backloggd.mjs';
import { HltbClient, pickHltb } from '../lib/hltb.mjs';

const now = new Date('2026-12-04T12:00:00Z');
const session = (date, hours, minutes = 0, extra = {}) => ({ id: date, range_start_date: date, range_end_date: date, hours, minutes, ...extra });

test('summarise adds every session and finds the last one and the review', () => {
    const info = summarise({ status: 'played', is_playing: true }, [
        { play_dates: [session('2026-11-01', 2, 30), session('2026-11-20', 1)], review: '' },
    ]);
    assert.equal(info.minutes, 210);
    assert.equal(info.lastSession, '2026-11-20');
    assert.equal(info.reviewed, false);
    assert.equal(info.playing, true);
    assert.equal(summarise({}, [{ play_dates: [], review: 'Super' }]).reviewed, true);
});

test('ready: within 10 % of HLTB, past it, or idle for 3 months', () => {
    assert.equal(readyReason({ minutes: 540, lastSession: '2026-12-01' }, 600, now), 'near');
    assert.equal(readyReason({ minutes: 700, lastSession: '2026-12-01' }, 600, now), 'over');
    assert.equal(readyReason({ minutes: 500, lastSession: '2026-12-01' }, 600, now), null);
    assert.equal(readyReason({ minutes: 60, lastSession: '2026-08-01' }, null, now), 'idle');
    assert.equal(readyReason({ minutes: 60, lastSession: null }, null, now), null);
});

test('parses game cards from a library page', () => {
    const html = `<div class="row"><div class="col-2 game-cover-col"><div class="card mx-auto game-cover" game_id="1565">
      <a href="/games/hades/"><img class="card-img" src="https://images.igdb.com/x.jpg" alt="Hades"></a>
      <div class="game-cover-overlay"></div></div></div>
      <div class="card game-cover"><a href="/games/disco-elysium-the-final-cut/" game_id=99><img src="y.jpg" alt="Disco Elysium: The Final Cut"></a></div></div>`;
    assert.deepEqual(parseGameCards(html), [
        { id: 1565, slug: 'hades', title: 'Hades', cover: 'https://images.igdb.com/x.jpg' },
        { id: 99, slug: 'disco-elysium-the-final-cut', title: 'Disco Elysium: The Final Cut', cover: 'y.jpg' },
    ]);
});

test('picks the HLTB entry with the same title', () => {
    const hits = [{ name: 'Hades II', mainMinutes: 1500 }, { name: 'Hades', mainMinutes: 1320 }];
    assert.equal(pickHltb(hits, 'Hades').mainMinutes, 1320);
    assert.equal(pickHltb([{ name: 'Disco Elysium', mainMinutes: 1300 }], 'Disco Elysium: The Final Cut').name, 'Disco Elysium');
    assert.equal(pickHltb([{ name: 'Something else', mainMinutes: 10 }], 'Hades'), null);
});

test('HLTB client: token, then search, times in minutes', async () => {
    const calls = [];
    const fetchImpl = async (url, opts = {}) => {
        calls.push([String(url), opts.method ?? 'GET', opts.headers?.['x-auth-token']]);
        if (String(url).includes('/init')) return Response.json({ token: 'tok' });
        return Response.json({ data: [{ game_id: 1, game_name: 'Hades', comp_main: 79200 }] });
    };
    const hit = await new HltbClient({ fetchImpl }).lookup('Hades');
    assert.equal(hit.mainMinutes, 1320);
    assert.equal(calls[1][1], 'POST');
    assert.equal(calls[1][2], 'tok');
});

function fakeLibrary(games) {
    const writes = [];
    return {
        writes,
        libraryPage: async ({ type, page }) => (page > 1 ? [] : Object.values(games).filter((g) => (type === 'playing' ? g.log.is_playing : g.log.is_play))
            .map((g) => ({ id: g.id, slug: g.slug, title: g.title, cover: null }))),
        getGameLog: async (id) => ({ log: games[id].log, playthroughs: games[id].playthroughs }),
        completeGame: async (id) => {
            const before = { ...games[id].log };
            games[id].log = { ...games[id].log, is_playing: false, is_play: true, status: 'completed' };
            writes.push(['complete', id]);
            return { before, finishMark: '2026-11-30' };
        },
        restoreShelf: async (id, before) => {
            games[id].log = { ...games[id].log, ...before };
            writes.push(['restore', id]);
        },
    };
}

const hltbOf = (table) => ({ lookup: async (title) => (title in table ? { id: 1, name: title, mainMinutes: table[title] } : null) });

test('scan: near-finished and idle games move to Completed; catch-up lists recent completed games', async () => {
    const games = {
        1: { id: 1, slug: 'hades', title: 'Hades', log: { is_playing: true, status: 'played' }, playthroughs: [{ play_dates: [session('2026-11-30', 20)] }] },
        2: { id: 2, slug: 'celeste', title: 'Celeste', log: { is_playing: true, status: 'played' }, playthroughs: [{ play_dates: [session('2026-11-30', 1)] }] },
        3: { id: 3, slug: 'old', title: 'Old', log: { is_playing: true, status: 'played' }, playthroughs: [{ play_dates: [session('2026-06-01', 1)] }] },
        4: { id: 4, slug: 'done', title: 'Done', log: { is_play: true, status: 'completed' }, playthroughs: [{ play_dates: [session('2026-05-01', 9)] }] },
        5: { id: 5, slug: 'ancient', title: 'Ancient', log: { is_play: true, status: 'completed' }, playthroughs: [{ play_dates: [session('2024-05-01', 9)] }] },
        6: { id: 6, slug: 'reviewed', title: 'Reviewed', log: { is_play: true, status: 'completed' }, playthroughs: [{ play_dates: [session('2026-10-01', 9)], review: 'Bien' }] },
    };
    const bl = fakeLibrary(games);
    const r = await scanReviews(emptyReviews(), bl, hltbOf({ Hades: 1300, Celeste: 480 }), { now });
    assert.equal(r.error, null);
    assert.deepEqual(Object.keys(r.items).sort(), ['1', '3', '4']);
    assert.equal(r.items[1].reason, 'near');
    assert.equal(r.items[3].reason, 'idle');
    assert.equal(r.items[4].reason, 'catchup');
    assert.deepEqual(bl.writes, [['complete', 1], ['complete', 3]]);
    assert.ok(r.lastScan);

    // Review written on Backloggd: gone from the list at the next scan.
    games[1].playthroughs[0].review = 'Génial';
    await scanReviews(r, bl, hltbOf({}), { now: new Date('2026-12-05T12:00:00Z') });
    assert.equal(r.items[1], undefined);

    // « Pas fini » puts the game back and it is not moved again.
    assert.ok(await keepPlaying(r, bl, 3, { now }));
    assert.equal(games[3].log.is_playing, true);
    await scanReviews(r, bl, hltbOf({}), { now: new Date('2026-12-06T12:00:00Z') });
    assert.equal(r.items[3], undefined);
    assert.equal(bl.writes.filter(([w, id]) => w === 'complete' && id === 3).length, 1);

    assert.ok(ignoreReview(r, 4, { now }));
    await scanReviews(r, bl, hltbOf({}), { now: new Date('2026-12-07T12:00:00Z') });
    assert.equal(r.items[4], undefined);
});

test('scan stops at the time budget and resumes from the queue', async () => {
    const games = Object.fromEntries([1, 2, 3].map((id) => [id, { id, slug: `g${id}`, title: `G${id}`, log: { is_play: true, status: 'completed' }, playthroughs: [{ play_dates: [session('2026-11-01', 1)] }] }]));
    let t = 0;
    const clock = () => (t += 600);
    const r = await scanReviews(emptyReviews(), fakeLibrary(games), hltbOf({}), { now, budgetMs: 1000, clock });
    assert.ok(r.queue.length > 0);
    assert.equal(r.lastScan, null);
    await scanReviews(r, fakeLibrary(games), hltbOf({}), { now });
    assert.equal(r.queue.length, 0);
    assert.equal(Object.keys(r.items).length, 3);
});
