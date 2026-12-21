'use strict';
/**
 * The service's own secrets never leave in a response, an event or a log line (roadmap WS-R task 5, the
 * internal-secret class). Its environment holds one: its Network OAuth client secret, a sentinel here. Every route
 * the booted app has (listed from Express's router stack) is requested as anonymous, a signed-in person and a Network
 * admin with real and nonsense ids, plus the sign-in callback with a forged code (it posts the client secret to
 * Network), unknown paths and every write route with a broken and a well-formed body. No body or header may carry it, nor may the
 * database or the captured log lines.
 *
 *   node test/security-secrets.test.js
 */
const assert = require('assert');
const appModule = require('../server/app');
let capturedApp = null;
const realCreate = appModule.createApp;
appModule.createApp = async (...a) => { const built = await realCreate(...a); capturedApp = built.app; return built; };
const { boot, check, done } = require('./helpers/boot');
const { crawlWrites, getPaths, crawl, listRoutes, expand, leaks, nextAddress, BROKEN, WELL_FORMED, shareRoutes } = require('./security-crawl');

const SECRETS = { OV_OAUTH_CLIENT_SECRET: 'sentinel-not-a-secret-oauth-client' };

/** The app's own origin: the write half sends it, or the crawl refuses to run. */
const ORIGIN = 'https://openvibe.zone';

(async () => {
    const t = await boot({ env: SECRETS });
    const dev = t.network.addUser('dev');
    const staff = t.network.addUser('root', { role: 'admin' });

    await check('every GET route, as three people, with real and nonsense ids: no sentinel', async () => {
        const nonsense = ['nope', "'\"<x>", 'x'.repeat(300)];
        const values = () => ['zone-id', ...nonsense];
        const paths = getPaths(capturedApp, values, {
            query: 'q=x&code=forged&state=forged&next=%2F',
            extra: ['/api/health', '/api/ready', '/metrics', '/release.json', '/auth/callback?code=forged&state=forged', '/callback?code=forged&state=forged', '/api/nope', '/nope', '/.env', '/api/%'],
        });
        const r = await crawl(t, paths, { anonymous: null, dev, staff }, () => SECRETS);
        // The app's router stack cannot show the mounted sharing router (it is a middleware behind a path
        // test), so the inventory is the stack plus the SDK's own published share list. The claim of complete
        // coverage stands only if that list is really in the matrix, and this says so by name.
        const share = shareRoutes();
        assert.ok(share.length, 'the SDK publishes its share routes');
        for (const route of share) {
            const inInventory = listRoutes(capturedApp).find((r) => r.path === route.path);
            assert.ok(inInventory, 'the share route ' + route.path + ' is in the inventory');
            for (const m of route.methods) {
                assert.ok(inInventory.methods.includes(m), 'the share route ' + route.path + ' is a ' + m.toUpperCase() + ' route of the inventory');
            }
        }
        // A share route that reads is asked in the GET matrix; the ones that write are asked in the write
        // matrix, and the write check below says so by name.
        for (const route of share.filter((r) => r.methods.includes('get'))) {
            const concrete = route.path.replace(/:([A-Za-z0-9_]+)/g, (_, n) => String(values(n)[0]));
            assert.ok(paths.includes(concrete), 'the share route ' + route.path + ' is in the GET matrix (' + concrete + ')');
        }
        const matrix = paths.length * Object.keys({ anonymous: null, dev, staff }).length;
        assert.equal(r.asked, matrix, "every path was asked as every person (" + r.asked + " of " + matrix + ")");
        assert.equal(r.answered, matrix, "every request got a response (" + r.answered + " of " + matrix + ")");
        assert.deepStrictEqual(r.missed, [], "every request reached the app and its answer could be read: " + r.missed.join(", "));
        process.stdout.write("  " + matrix + " requests: " + paths.length + " paths as " + Object.keys({ anonymous: null, dev, staff }).length + " people\n");
        assert.ok(r.answered >= paths.length * 2, `${r.answered} answers`);
        assert.deepStrictEqual(r.found, []);
    });

    await check('every write route, broken and well-formed, anonymous and as the developer: no sentinel in the answer', async () => {
        const people = { anonymous: null, dev };
        // Both bodies: the parser's refusal and the handler's own answer are two cases, and the matrix counts
        // them apart, so a crawl that asked one body only was never the matrix it claimed to be.
        const r = await crawlWrites(t, capturedApp, () => ['x'], people, SECRETS, { origin: ORIGIN, bodies: [BROKEN, WELL_FORMED] });
        // The matrix is counted, not assumed: every write route and path of the app was asked, as every
        // person, each request with its own address, and each one must have reached the app.
        const writePairs = [];
        for (const route of listRoutes(capturedApp)) {
            for (const method of route.methods.filter((m) => ["post", "put", "patch", "delete"].includes(m))) {
                for (const p of expand(route.path, () => ['x'])) writePairs.push(method + " " + p);
            }
        }
        // The share routes the SDK publishes are in the write matrix, by name: the ones that write are asked
        // with both bodies, as every person.
        for (const route of shareRoutes().filter((r) => r.methods.some((m) => ['post', 'put', 'patch', 'delete'].includes(m)))) {
            for (const m of route.methods.filter((x) => ['post', 'put', 'patch', 'delete'].includes(x))) {
                for (const p of expand(route.path, () => ['x'])) {
                    assert.ok(writePairs.includes(m + " " + p), "the share write " + m.toUpperCase() + " " + route.path + " is in the write matrix (" + p + ")");
                }
            }
        }
        assert.equal(r.expected, writePairs.length * Object.keys(people).length * 2, "every write route and path of the app is in the matrix, with both bodies (" + r.expected + " of " + writePairs.length + " x " + Object.keys(people).length + " x 2)");
        assert.equal(r.asked, r.expected, "every write route and path was asked as every person (" + r.asked + " of " + r.expected + ")");
        assert.equal(r.answered, r.expected, "every write request got a response (" + r.answered + " of " + r.expected + ")");
        assert.deepStrictEqual(r.missed, [], "every write request reached the app and its answer could be read: " + r.missed.join(", "));
        // The route's own answer, not the first-party guard's: a write the share router's CSRF guard refuses
        // never reached the route, so that answer is not the route's response.
        assert.deepStrictEqual(r.guarded, [], "every write reached the route's own answer: " + r.guarded.join(", "));
        // Which handler answered: no write was turned away by a first-party guard (the share router's CSRF
        // guard in front of the routes, or the service's own cross-site refusal), so every write that was answered
        // reached the route's own answer; and the answers are counted by their code, so the handler is named.
        assert.ok(Object.keys(r.codes).length, "the answers are named by the code of the handler that answered (" + JSON.stringify(r.codes) + ")");
        process.stdout.write("  " + r.asked + " write requests: " + writePairs.length + " write routes and paths as " + Object.keys(people).length + " people, with both bodies; the answers by code: " + JSON.stringify(r.codes) + "\n");
        assert.deepStrictEqual(r.found, []);
    });

    await check('the database and the captured log lines carry no sentinel', async () => {
        const text = await t.dbDump() + t.logs();
        for (const [k, v] of Object.entries(SECRETS)) assert.ok(!text.includes(v), `${k} in the database or the logs`);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
