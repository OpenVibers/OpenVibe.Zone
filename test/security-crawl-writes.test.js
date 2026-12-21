'use strict';
// The write half of the crawler, on its own: a write request that never reached the app is not coverage, and
// every write request carries the app's own Origin - as every person, with a broken body and with a well-formed
// one - so the routes that answer an origin differently are really reached.
const assert = require('assert');
const { crawlWrites, writePaths, BROKEN, WELL_FORMED, GUARD_CODES } = require('./security-crawl');

/** The app's own origin: the write half sends it, or the crawl refuses to run. */
const ORIGIN = 'https://openvibe.zone';
/** An app with one route that has a parameter: the crawler needs its router stack. */
const APP = { _router: { stack: [{ route: { path: '/thing/:id', methods: { get: true, post: true } } }] } };
/** The people of the matrix. */
const PEOPLE = { anonymous: null, dev: 'D' };

(async () => {
    // The matrix is counted from the inventory, not assumed: the crawler's write matrix is every write route
    // and path of the app (its own stack plus the share routes the SDK publishes), as every person.
    const paths = writePaths(APP, () => ['x']);
    const matrix = paths.length * Object.keys(PEOPLE).length;

    // A write request that never reached the app is not coverage.
    const dead = { get: async () => { throw new Error('the socket died before the answer'); } };
    const missed = await crawlWrites(dead, APP, () => ['x'], PEOPLE, {}, { origin: ORIGIN });
    assert.equal(missed.expected, matrix, 'every write route and path of the app, as every person (' + missed.expected + ' of ' + matrix + ')');
    assert.equal(missed.asked, matrix, 'every one of them was asked');
    assert.equal(missed.answered, 0, 'not one of them got an answer');
    assert.equal(missed.missed.length, matrix, 'all of them are listed as missed');

    // A write request that got an answer is coverage.
    const alive = { get: async () => ({ status: 200, text: 'ok', headers: {} }) };
    const answered = await crawlWrites(alive, APP, () => ['x'], PEOPLE, {}, { origin: ORIGIN });
    assert.equal(answered.answered, answered.expected, 'every request got an answer');
    assert.deepStrictEqual(answered.missed, [], 'none of them is missed');

    // Every write request carries the app origin, as every person and with both bodies.
    const sent = [];
    const t = { get: async (path, o = {}) => { sent.push({ who: o.as ? 'author' : 'anonymous', body: o.body, origin: (o.headers || {}).origin, marker: (o.headers || {})['sec-fetch-site'] }); return { status: 200, text: 'ok', headers: {} }; } };
    for (const body of [BROKEN, WELL_FORMED]) {
        await crawlWrites(t, APP, () => ['x'], { anonymous: null, author: 'A' }, {}, { body, origin: ORIGIN });
    }
    assert.equal(sent.length, paths.length * 2 * 2, 'every write route and path, as two people, with both bodies (' + sent.length + ' of ' + paths.length * 4 + ')');
    for (const who of ['anonymous', 'author']) {
        for (const body of [BROKEN, WELL_FORMED]) {
            const one = sent.find((s) => s.who === who && s.body === body);
            assert.ok(one, 'the request as ' + who + ' with ' + (body === BROKEN ? 'a broken' : 'a well-formed') + ' body was made');
            assert.equal(one.origin, ORIGIN, 'and it carries the app origin');
            // The same-site marker is what lets the write reach the route's own authorization: the share
            // router's CSRF guard answers 403 'share.csrf' for a cookie-authenticated write without it.
            assert.equal(one.marker, 'same-origin', 'and it carries the browser same-site marker');
        }
    }

    // Both bodies in one crawl: the matrix counts them apart, and the answers are named by their code.
    const both = await crawlWrites(alive, APP, () => ['x'], PEOPLE, {}, { bodies: [BROKEN, WELL_FORMED], origin: ORIGIN });
    assert.equal(both.expected, paths.length * Object.keys(PEOPLE).length * 2, 'both bodies: every write route and path, as every person, twice (' + both.expected + ')');
    assert.equal(both.asked, both.expected, 'every one of them was asked');
    assert.deepStrictEqual(both.guarded, [], 'no write was answered by the first-party guard');
    // The two cases are counted apart, and each route inside each of them is named: a route that reached its
    // own handler is told from one that was turned away before it.
    assert.equal(both.cases.length, 2, 'the two body cases are counted apart');
    for (const rec of both.cases) {
        assert.equal(rec.expected, both.expected / 2, 'each case asked every write route and path, as every person');
        assert.equal(rec.answered, rec.expected, 'every request of the case got an answer');
        assert.equal(rec.own, rec.expected, 'every write of the case reached its own handler');
        assert.deepStrictEqual(rec.boundary, 0, 'and none of them was turned away before it');
    }
    assert.deepStrictEqual(both.cases.map((c) => c.body), [BROKEN, WELL_FORMED], 'the cases are the bodies, in order');

    // The share router is mounted behind a path test, so the walk cannot see it: the inventory names it from
    // the SDK's own list. A router that is NOT mounted must fail the claim - the path falls through to the
    // app's not-found answer, which is a refusal in front of the route and not the route's own answer.
    const SHARE_APP = { _router: { stack: [{ route: { path: '/api/v1/share/people', methods: { post: true } } }] } };
    const own = { status: 200, text: JSON.stringify({ ok: true }), headers: {} };
    const notFound = { status: 404, text: JSON.stringify({ code: 'route.not_found' }), headers: {} };
    const mounted = await crawlWrites({ get: async (p) => (p === '/api/v1/share/people' ? own : notFound) }, SHARE_APP, () => ['x'], { anonymous: null }, {}, { bodies: [WELL_FORMED], origin: ORIGIN, boundaryCodes: ['route.not_found'] });
    assert.equal(mounted.cases[0].routes['POST /api/v1/share/people'].own, 1, 'the mounted share route reached its own handler');
    assert.ok(mounted.cases[0].boundary > 0, 'and the share routes that are not mounted are boundary coverage (' + mounted.cases[0].boundary + ')');
    const unmounted = await crawlWrites({ get: async () => notFound }, SHARE_APP, () => ['x'], { anonymous: null }, {}, { bodies: [WELL_FORMED], origin: ORIGIN, boundaryCodes: ['route.not_found'] });
    assert.strictEqual(unmounted.cases[0].routes['POST /api/v1/share/people'].own, 0, 'an unmounted share router reached no handler');
    assert.deepStrictEqual(Object.keys(unmounted.cases[0].codes), ['route.not_found'], 'and every refusal is named');
    assert.equal(unmounted.cases[0].boundary, unmounted.cases[0].expected, 'and every one of them is boundary coverage, not the route\'s answer');

    // An answer with no code is not the route's own answer unless it is a success: a page that answers a
    // sign-in or a refusal is a refusal in front of the handler, and a page that answers its own work is not.
    const refused = await crawlWrites({ get: async () => ({ status: 403, text: '<!doctype html><p>Refused</p>', headers: {} }) }, APP, () => ['x'], { anonymous: null }, {}, { bodies: [WELL_FORMED], origin: ORIGIN });
    assert.equal(refused.cases[0].own, 0, 'a refusal page with no code is not the route\'s own answer');
    assert.equal(refused.cases[0].boundary, refused.cases[0].expected, 'every one of them is boundary coverage');
    const worked = await crawlWrites({ get: async () => ({ status: 200, text: '<!doctype html><p>Saved</p>', headers: {} }) }, APP, () => ['x'], { anonymous: null }, {}, { bodies: [WELL_FORMED], origin: ORIGIN });
    assert.equal(worked.cases[0].own, worked.cases[0].expected, 'a page that answers its own work is the route\'s own answer');

    // A server error is not the route's own answer either: it is a refusal, and the mounted test fails a
    // route that answers only with server errors.
    const broken = await crawlWrites({ get: async () => ({ status: 500, text: '<!doctype html><p>Error</p>', headers: {} }) }, APP, () => ['x'], { anonymous: null }, {}, { bodies: [WELL_FORMED], origin: ORIGIN });
    assert.equal(broken.cases[0].own, 0, 'a server error is not the route\'s own answer');
    assert.equal(broken.cases[0].boundary, broken.cases[0].expected, 'it is a refusal');

    // A write answered by a first-party guard is listed: that answer is not the route's own.
    for (const guard of GUARD_CODES) {
        const guarded = await crawlWrites({ get: async () => ({ status: 403, text: JSON.stringify({ code: guard }), headers: {} }) }, APP, () => ['x'], { anonymous: null }, {}, { bodies: [BROKEN, WELL_FORMED], origin: ORIGIN });
        assert.equal(guarded.guarded.length, guarded.expected, 'every write was answered by ' + guard + ' and is listed (' + guarded.guarded.length + ' of ' + guarded.expected + ')');
        assert.deepStrictEqual(guarded.codes, { [guard]: guarded.expected }, 'the answers are counted by their code');
    }

    // A write crawl without the app origin does not run at all.
    let thrown = null;
    try { await crawlWrites(alive, APP, () => ['x'], { anonymous: null }, {}, {}); } catch (e) { thrown = e; }
    assert.ok(thrown, 'the crawl refused to run without the origin');
    assert.ok(/origin/i.test(String(thrown.message)), 'and it says why');

    console.log('security-crawl-writes: the write half asks, counts and carries the origin and the same-site marker');
})().catch((e) => { console.error(e); process.exit(1); });
