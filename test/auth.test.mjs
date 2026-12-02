import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AuthError, BackloggdClient, cleanCookie, slugFrom } from '../lib/backloggd.mjs';

test('cleanCookie takes a bare value, name=value, or a whole Cookie header', () => {
    assert.equal(cleanCookie(' abc123 '), 'abc123');
    assert.equal(cleanCookie('_backloggd_session=abc123'), 'abc123');
    assert.equal(cleanCookie('ne_cookies_consent=true; _backloggd_session=abc%3D123; other=1'), 'abc%3D123');
    assert.equal(cleanCookie('"abc123"'), 'abc123');
    assert.equal(cleanCookie(''), null);
});

test('slugFrom accepts a Backloggd URL or a slug', () => {
    assert.equal(slugFrom('https://backloggd.com/games/slay-the-spire-ii/'), 'slay-the-spire-ii');
    assert.equal(slugFrom('backloggd.com/games/soulcalibur-ii--2?x=1'), 'soulcalibur-ii--2');
    assert.equal(slugFrom(' disco-elysium-the-final-cut '), 'disco-elysium-the-final-cut');
});

const signedIn = '<a href="/users/sign_out"></a><script>user_id="42"</script>';

test('an expired saved cookie falls back to the one set in Netlify', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
        const cookie = /_backloggd_session=([^;]+)/.exec(init.headers.Cookie)?.[1];
        seen.push(cookie);
        return new Response(cookie === 'fresh' ? signedIn : '<a href="/users/sign_in"></a>', { status: 200 });
    };
    const client = new BackloggdClient({ sessionCookie: 'stale', fallbackCookie: '_backloggd_session=fresh', fetchImpl });
    assert.equal(await client.ensureAuthenticated(), '42');
    assert.deepEqual(seen, ['stale', 'fresh']);
    assert.equal(client.sessionCookie, 'fresh');
});

test('with no working cookie and no password the error asks for a new cookie', async () => {
    const fetchImpl = async () => new Response('', { status: 200 });
    const client = new BackloggdClient({ sessionCookie: 'stale', fallbackCookie: 'stale', fetchImpl });
    await assert.rejects(client.ensureAuthenticated(), (err) => err instanceof AuthError && /cookie/.test(err.message));
});
