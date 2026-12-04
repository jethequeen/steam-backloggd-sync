/**
 * HowLongToBeat lookup: "main story" time for a title. HLTB has no public API either; this
 * is what its own search box calls (late 2026): GET /api/search/site/init for a short-lived
 * token, then POST /api/search/site with it. The route has been renamed a few times
 * (/api/bleed, /api/search/...), so when it answers 404 the current one is read from the
 * site's scripts, the way the community clients do it.
 */

const BASE = 'https://howlongtobeat.com';
const DEFAULT_PATH = '/api/search/site';
// The token is tied to the caller's IP and User-Agent: one UA for both calls.
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

export const normaliseTitle = (t) =>
    String(t ?? '')
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[™®©]/g, '')
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();

export class HltbClient {
    constructor({ fetchImpl = fetch, path = DEFAULT_PATH } = {}) {
        this.fetchImpl = fetchImpl;
        this.path = path;
        this.token = null;
    }

    headers(extra = {}) {
        return { 'User-Agent': UA, Referer: `${BASE}/`, Origin: BASE, Accept: '*/*', ...extra };
    }

    async init() {
        const res = await this.fetchImpl(`${BASE}${this.path}/init?t=${Date.now()}`, { headers: this.headers() });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`HowLongToBeat init HTTP ${res.status}`);
        const data = await res.json().catch(() => ({}));
        if (!data.token) throw new Error('HowLongToBeat init: pas de jeton');
        return (this.token = { token: data.token, hpKey: data.hpKey, hpVal: data.hpVal });
    }

    /** Finds the search route in the site's scripts after a rename. */
    async discover() {
        const page = await this.fetchImpl(`${BASE}/`, { headers: this.headers({ Accept: 'text/html' }) });
        const html = await page.text();
        const scripts = [...html.matchAll(/src="(\/_next\/static\/chunks\/[^"]+\.js)"/g)].map((m) => m[1]);
        for (const src of scripts) {
            const js = await (await this.fetchImpl(`${BASE}${src}`, { headers: this.headers() })).text();
            const found = /["'`](\/api\/[A-Za-z0-9_\-/]+?)\/init\?t=/.exec(js)?.[1];
            if (found) return (this.path = found);
        }
        throw new Error('HowLongToBeat: route de recherche introuvable');
    }

    async search(title) {
        if (!this.token && !(await this.init())) {
            await this.discover();
            if (!(await this.init())) throw new Error('HowLongToBeat init HTTP 404');
        }
        const any = () => ({ mode: 'include', values: [] });
        const body = {
            searchType: 'games',
            searchTerms: String(title).trim().split(/\s+/),
            searchPage: 1,
            size: 20,
            searchOptions: {
                games: { userId: 0, platform: any(), sortCategory: 'popular', rangeCategory: 'main', rangeTime: { min: null, max: null },
                    gameplay: { perspective: any(), flow: any(), genre: any(), difficulty: '' }, rangeYear: { min: '', max: '' }, year: any(), modifier: '' },
                users: { sortCategory: 'postcount' },
                lists: { sortCategory: 'follows' },
                filter: '', sort: 0, randomizer: 0,
            },
            useCache: true,
        };
        if (this.token.hpKey) body[this.token.hpKey] = this.token.hpVal;
        const headers = this.headers({ 'Content-Type': 'application/json', 'x-auth-token': this.token.token,
            ...(this.token.hpKey && { 'x-hp-key': this.token.hpKey, 'x-hp-val': this.token.hpVal }) });
        const res = await this.fetchImpl(`${BASE}${this.path}`, { method: 'POST', headers, body: JSON.stringify(body) });
        if (!res.ok) {
            this.token = null;
            throw new Error(`HowLongToBeat recherche HTTP ${res.status}`);
        }
        const data = await res.json().catch(() => ({}));
        return (Array.isArray(data.data) ? data.data : []).map((g) => ({
            id: g.game_id,
            name: g.game_name,
            year: g.release_world ?? null,
            // HLTB times are in seconds.
            mainMinutes: g.comp_main ? Math.round(g.comp_main / 60) : null,
            plusMinutes: g.comp_plus ? Math.round(g.comp_plus / 60) : null,
        }));
    }

    /** The best entry for a Backloggd title: same name first, then the most popular hit that has a time. */
    async lookup(title) {
        const hits = (await this.search(title)).filter((h) => h.mainMinutes);
        return pickHltb(hits, title);
    }
}

export function pickHltb(hits, title) {
    const wanted = normaliseTitle(title);
    const strip = (t) => normaliseTitle(t).replace(/^the /, '');
    return hits.find((h) => normaliseTitle(h.name) === wanted)
        ?? hits.find((h) => strip(h.name) === strip(title))
        ?? hits.find((h) => normaliseTitle(h.name).startsWith(`${wanted} `) || wanted.startsWith(`${normaliseTitle(h.name)} `))
        ?? null;
}
