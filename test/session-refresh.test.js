'use strict';
/**
 * A refresh token Network will not take again is cleared once it says so, so the next request does not send it to
 * Network's token endpoint again. A Network that does not answer clears nothing: the session comes back with it. Nor
 * does the loser of a refresh race (Network: "Refresh token already used"), nor a 400 that is not Network's own JSON.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const s = await boot();
    const ada = s.network.addUser('ada');
    const cookies = (res) => res.headers.getSetCookie();
    const cleared = (res, name, path) => cookies(res).some((c) => c.startsWith(`${name}=;`) && /Expires=Thu, 01 Jan 1970/i.test(c) && new RegExp(`Path=${path}(;|$)`, 'i').test(c));
    const grants = () => s.network.tokenRequests.filter((r) => r.grant_type === 'refresh_token').length;

    await check('a refresh token Network refuses is cleared on its own path (ov_refresh on /auth)', async () => {
        const before = grants();
        const res = await s.get('/auth/me', { cookie: 'ov_refresh=rt_refused' });
        assert.strictEqual(res.status, 401, res.text);
        assert.strictEqual(grants() - before, 1, 'Network was asked once');
        assert.ok(cleared(res, 'ov_refresh', '/auth'), cookies(res).join(' | '));
        assert.ok(cleared(res, 'zone_rt', '/'), cookies(res).join(' | '));
    });

    await check('the old zone_rt cookie Network refuses is cleared on /, from any page', async () => {
        const res = await s.get('/', { cookie: 'zone_rt=rt_refused_old' });
        assert.strictEqual(res.status, 200);
        assert.ok(cleared(res, 'zone_rt', '/'), cookies(res).join(' | '));
    });

    await check('when Network does not answer, the refresh cookie stays for the next try', async () => {
        s.network.state.refresh.set('rt_kept', ada);
        s.network.setDown(true);
        try {
            const res = await s.get('/auth/me', { cookie: 'ov_refresh=rt_kept' });
            assert.ok(!cookies(res).some((c) => /^(ov_refresh|zone_rt)=/.test(c)), cookies(res).join(' | '));
        } finally { s.network.setDown(false); }
    });

    await check('a refresh token Network takes still signs the person in with a new one', async () => {
        const res = await s.get('/auth/navbar-token', { cookie: 'ov_refresh=rt_kept' });
        assert.strictEqual(res.status, 200, res.text);
        assert.ok(res.json().token, 'the refreshed session is the person\'s');
        assert.ok(cookies(res).some((c) => /^ov_refresh=rt_[0-9a-f]+;.*Path=\/auth/i.test(c)), cookies(res).join(' | '));
        assert.ok(!cleared(res, 'ov_refresh', '/auth'));
    });

    const setsRefresh = (res) => cookies(res).some((c) => /^ov_refresh=rt_[0-9a-f]+;.*Path=\/auth/i.test(c));
    const touchesRefresh = (res) => cookies(res).some((c) => /^(ov_refresh|zone_rt)=/.test(c));

    await check('two requests with the same refresh cookie at once: the winner gets the new token, the loser clears nothing', async () => {
        s.network.state.refresh.set('rt_race', ada);
        const before = grants();
        const [one, two] = await Promise.all([
            s.get('/auth/navbar-token', { cookie: 'ov_refresh=rt_race' }),
            s.get('/auth/navbar-token', { cookie: 'ov_refresh=rt_race' }),
        ]);
        assert.strictEqual(grants() - before, 2, 'both asked Network');
        const [won, lost] = setsRefresh(one) ? [one, two] : [two, one];
        assert.ok(setsRefresh(won), `one of them rotated: ${cookies(one).join(' | ')} / ${cookies(two).join(' | ')}`);
        assert.ok(!setsRefresh(lost), 'Network rotates a token once');
        // The loser's answer may land after the winner's Set-Cookie: a clear here would delete the new 30-day token.
        assert.ok(!touchesRefresh(lost), cookies(lost).join(' | '));
    });

    await check('a refresh token Network calls "already used" (it lost a race a moment ago) is not cleared', async () => {
        s.network.state.refresh.set('rt_used', ada);
        const first = await s.get('/', { cookie: 'ov_refresh=rt_used' });
        assert.strictEqual(first.status, 200);
        const res = await s.get('/auth/me', { cookie: 'ov_refresh=rt_used' });
        assert.strictEqual(res.status, 401, res.text);
        assert.ok(!touchesRefresh(res), cookies(res).join(' | '));
    });

    await check('a 400 that is not Network\'s JSON (a proxy\'s HTML page) does not clear a live cookie', async () => {
        s.network.state.refresh.set('rt_live', ada);
        s.network.state.tokenHtml400 = true;
        try {
            const res = await s.get('/auth/me', { cookie: 'ov_refresh=rt_live' });
            assert.strictEqual(res.status, 401, res.text);
            assert.ok(!touchesRefresh(res), cookies(res).join(' | '));
        } finally { s.network.state.tokenHtml400 = false; }
        const back = await s.get('/auth/navbar-token', { cookie: 'ov_refresh=rt_live' });
        assert.strictEqual(back.status, 200, 'the kept cookie still signs the person in');
    });

    // POST /auth/refresh: the middleware has already rotated an expired session's token by the time the route runs, so
    // the route must answer with that rotation, not send the old token again ("already used") and clear the new one.
    const post = (cookie) => s.get('/auth/refresh', { method: 'POST', cookie });
    const clearsSession = (res) => cookies(res).some((c) => /^(ov_refresh|ov_token)=;/.test(c));

    await check('POST /auth/refresh with only a live refresh cookie rotates it once and keeps the session', async () => {
        s.network.state.refresh.set('rt_post', ada);
        const before = grants();
        const res = await post('ov_refresh=rt_post');
        assert.strictEqual(res.status, 200, res.text);
        assert.ok(res.json().token, 'the new access token');
        assert.strictEqual(res.json().user.username, 'ada');
        assert.strictEqual(grants() - before, 1, 'Network was asked once');
        assert.ok(setsRefresh(res), cookies(res).join(' | '));
        assert.ok(!clearsSession(res), cookies(res).join(' | '));
    });

    await check('POST /auth/refresh with a live access cookie too rotates the refresh token', async () => {
        s.network.state.refresh.set('rt_post_live', ada);
        const res = await post(`${s.signIn(ada)}; ov_refresh=rt_post_live`);
        assert.strictEqual(res.status, 200, res.text);
        assert.ok(setsRefresh(res) && !clearsSession(res), cookies(res).join(' | '));
    });

    await check('two POST /auth/refresh at once: the loser clears nothing', async () => {
        s.network.state.refresh.set('rt_post_race', ada);
        const [one, two] = await Promise.all([post('ov_refresh=rt_post_race'), post('ov_refresh=rt_post_race')]);
        const [won, lost] = setsRefresh(one) ? [one, two] : [two, one];
        assert.strictEqual(won.status, 200, won.text);
        assert.ok(!touchesRefresh(lost) && !clearsSession(lost), cookies(lost).join(' | '));
    });

    await check('POST /auth/refresh with a token Network refuses ends the session; with Network down it keeps it', async () => {
        const res = await post('ov_refresh=rt_refused_post');
        assert.strictEqual(res.status, 401, res.text);
        assert.ok(cleared(res, 'ov_refresh', '/auth'), cookies(res).join(' | '));
        s.network.state.refresh.set('rt_post_down', ada);
        s.network.setDown(true);
        try {
            const down = await post('ov_refresh=rt_post_down');
            assert.strictEqual(down.status, 502, down.text);
            assert.ok(!touchesRefresh(down), cookies(down).join(' | '));
        } finally { s.network.setDown(false); }
        const none = await post('');
        assert.strictEqual(none.status, 401);
    });

    // GET /auth/me on the page where the refresh happens: the middleware has rotated the session, and the navbar must
    // show that person, not a 401 read from the request's old (expired or missing) access cookie.
    await check('GET /auth/me with only a live refresh cookie shows the person and rotates once', async () => {
        s.network.state.refresh.set('rt_me', ada);
        const before = grants();
        const res = await s.get('/auth/me', { cookie: 'ov_refresh=rt_me' });
        assert.strictEqual(res.status, 200, res.text);
        assert.strictEqual(res.json().user.username, 'ada');
        assert.strictEqual(res.json().user.subject_id, ada.subject);
        assert.strictEqual(grants() - before, 1, 'Network was asked once');
        assert.ok(setsRefresh(res) && !clearsSession(res), cookies(res).join(' | '));
        assert.match(res.headers.get('cache-control') || '', /private/);
    });

    await check('GET /auth/me with an expired access cookie and a live refresh cookie shows the person', async () => {
        s.network.state.refresh.set('rt_me_expired', ada);
        const expired = s.network.userToken(ada, { ttl: -60 });
        const res = await s.get('/auth/me', { cookie: `ov_token=${expired}; ov_refresh=rt_me_expired` });
        assert.strictEqual(res.status, 200, res.text);
        assert.strictEqual(res.json().user.username, 'ada');
    });

    await check('two GET /auth/me at once with one refresh cookie: one shows the person, the other clears nothing', async () => {
        s.network.state.refresh.set('rt_me_race', ada);
        const [one, two] = await Promise.all([s.get('/auth/me', { cookie: 'ov_refresh=rt_me_race' }), s.get('/auth/me', { cookie: 'ov_refresh=rt_me_race' })]);
        const [won, lost] = setsRefresh(one) ? [one, two] : [two, one];
        assert.strictEqual(won.status, 200, won.text);
        assert.strictEqual(won.json().user.username, 'ada');
        assert.strictEqual(lost.status, 401, lost.text);
        assert.ok(!touchesRefresh(lost) && !clearsSession(lost), cookies(lost).join(' | '));
    });

    await check('GET /auth/me with a bearer header that does not verify stays 401, even with a live refresh cookie', async () => {
        s.network.state.refresh.set('rt_me_bearer', ada);
        const res = await s.get('/auth/me', { cookie: 'ov_refresh=rt_me_bearer', headers: { authorization: 'Bearer not-a-token' } });
        assert.strictEqual(res.status, 401, res.text);
    });

    await check('GET /auth/me with a refresh cookie Network refuses, or Network down, is still 401', async () => {
        const refused = await s.get('/auth/me', { cookie: 'ov_refresh=rt_me_refused' });
        assert.strictEqual(refused.status, 401, refused.text);
        s.network.state.refresh.set('rt_me_down', ada);
        s.network.setDown(true);
        try {
            const down = await s.get('/auth/me', { cookie: 'ov_refresh=rt_me_down' });
            assert.strictEqual(down.status, 401, down.text);
        } finally { s.network.setDown(false); }
    });

    await s.close();
    done();
})();
