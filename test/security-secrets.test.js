'use strict';
/**
 * The site's secrets never leave in an answer, the database or a log line (roadmap WS-R task 5). The walk is the
 * SDK's (openvibe-sdk/testing crawlRoutes, proved by its own long test there): every route x method of the booted app,
 * as every person, with real and nonsense ids. This file only hands it OpenVibe.Zone: its app (plus the routes that sit
 * behind a path test the router stack cannot show: the share routes the SDK publishes and the agent layer), its
 * people, real ids and the secrets planted in it, and says the walk really covered the site.
 *
 *   node test/security-secrets.test.js
 */
const assert = require('assert');
const express = require('express');
const { crawlRoutes } = require('openvibe-sdk/testing');
const { shareOpenApi } = require('openvibe-sdk/share');
const appModule = require('../server/app');
let capturedApp = null;
const realCreate = appModule.createApp;
appModule.createApp = async (...a) => { const built = await realCreate(...a); capturedApp = built.app; return built; };
const { boot, check, done } = require('./helpers/boot');

/** Planted: the OAuth client secret, the events secret, and an S3 key's secret (shown once, before the walk). */
const SECRETS = {
    OV_OAUTH_CLIENT_SECRET: 'sentinel-not-a-secret-oauth-client',
    ZONE_EVENTS_SECRET: 'sentinel-not-a-secret-events-0123456789abcdef',
    ACCESS_KEY_SECRET: 'sentinel-not-a-secret-access-key-0123456789',
};
const NONSENSE = ['nope', "'\"<x>", 'x'.repeat(300)];

/** Media as Zone calls it (zones apply, keys are kept; only the first key issued carries the planted secret) and Network's member answers. */
function fakeClients(network) {
    const keys = [];
    return {
        provision: async () => ({ applied: true }),
        report: async () => null,
        async issueKey(project, b) {
            const key = { id: `ovk_01JZ0000000000000000000K${String(keys.length).padStart(2, '0')}`, project_id: project, env: b.env || 'sandbox', name: b.name || 'k', permissions: b.permissions, zones: b.zones || [], created_by: b.on_behalf_of, created_at: new Date().toISOString(), last_used_at: null, revoked_at: null };
            keys.push(key);
            return { key, secret: keys.length === 1 ? SECRETS.ACCESS_KEY_SECRET : `fresh-${keys.length}-${'s'.repeat(32)}` };
        },
        listKeys: async (project) => keys.filter((k) => k.project_id === project),
        async revokeKey(project, id) {
            const k = keys.find((x) => x.id === id && x.project_id === project);
            if (!k) throw Object.assign(new Error('no such key'), { status: 404, code: 'media.access_key.unknown' });
            k.revoked_at = new Date().toISOString();
            return k;
        },
        memberRole: async (project, subject) => ((network().state.members.get(project) || new Map()).get(subject) || null),
        projectsOf: async (token) => (await (await fetch(`${network().url}/api/v1/projects`, { headers: { Authorization: `Bearer ${token}` } })).json()).projects,
    };
}

(async () => {
    let t = null;
    const media = fakeClients(() => t.network);
    t = await boot({ env: SECRETS, clients: media });
    const dev = t.network.addUser('dev');
    const staff = t.network.addUser('root', { role: 'admin' });
    const same = { 'sec-fetch-site': 'same-origin' };

    // Real ids: dev's project, a zone in it, an S3 key (its one answer carries the secret), and the project's app.
    const project = (await (await fetch(`${t.network.url}/api/v1/projects`, { method: 'POST', headers: { Authorization: `Bearer ${t.network.userToken(dev)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Shop' }) })).json()).id;
    const made = await t.get(`/api/v1/projects/${project}/zones`, { as: dev, json: { env: 'sandbox', name: 'assets' }, headers: same });
    assert.strictEqual(made.status, 201, made.text);
    const zone = made.json();
    const issued = await t.get(`/p/${project}/keys`, { as: dev, form: { env: 'sandbox', name: 'ci' }, headers: same });
    assert.ok(issued.text.includes(SECRETS.ACCESS_KEY_SECRET), 'the key secret is shown once, when it is issued');
    const keyId = (await media.listKeys(project))[0].id;
    const appRow = await (await fetch(`${t.network.url}/api/v1/projects/${project}/apps`, { method: 'POST', headers: { Authorization: `Bearer ${t.network.userToken(dev)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'deployer', environment: 'sandbox' }) })).json();
    const appToken = t.network.mintApp(appRow.id, 'openvibe.zone', ['zone.zone.create', 'zone.zone.list', 'zone.zone.read', 'zone.zone.manage', 'zone.zone.delete', 'zone.usage.read']);

    const people = { anonymous: null, dev: { cookie: t.signIn(dev) }, staff: { cookie: t.signIn(staff) }, app: appToken };
    // Every person's own sign-in is a secret to every other one.
    const own = { dev: people.dev.cookie, staff: people.staff.cookie, app: appToken };
    const secrets = (who) => ({ ...SECRETS, ...Object.fromEntries(Object.entries(own).filter(([w]) => w !== who).map(([w, v]) => [`${w}'s sign-in`, v])) });
    const ids = { project, zone: zone.id, key: keyId, ovrn: zone.ovrn, kind: 'zone', id: zone.id, requestId: 'req' };
    const params = (name) => (name in ids ? [ids[name], ...NONSENSE] : undefined);

    // Behind a path test: the share routes (the SDK's published list) and the agent layer. They are asked through the
    // real app; the stand-in handlers here only name them and never run.
    const hidden = express.Router();
    for (const [p, item] of Object.entries(shareOpenApi().paths)) {
        for (const m of Object.keys(item).filter((x) => ['get', 'put', 'post', 'delete', 'patch'].includes(x))) hidden[m](p.replace(/\{(\w+)\}/g, ':$1'), () => {});
    }
    hidden.get(['/.well-known/agent.json', '/docs.md', '/updates.md'], () => {});
    const site = Object.assign((req, res) => capturedApp(req, res), { _router: capturedApp._router, stack: hidden.stack });
    const walk = (extra) => crawlRoutes(site, { identities: people, secrets, writes: { origin: 'https://openvibe.zone' }, fixtures: { params, query: 'q=x&code=forged&state=forged&next=%2F' }, ...extra });

    await check('every route as four people, with real and nonsense ids and a well-formed body: no secret, every cell asked', async () => {
        const r = (await walk()).assert();
        const seen = new Set(r.routes.map((x) => `${x.method} ${x.path}`));
        for (const want of ['GET /auth/callback', 'GET /p/:project', 'POST /p/:project/keys', 'DELETE /api/v1/zones/:zone', 'GET /api/v1/shared-with-me', 'PUT /api/v1/:kind/:id/share']) assert.ok(seen.has(want), `${want} is walked`);
        const shareAnswer = r.cells.find((c) => c.identity === 'dev' && c.method === 'GET' && c.path.startsWith(`/api/v1/zone/${zone.id}/share`));
        assert.strictEqual(shareAnswer.status, 200, 'the share router is mounted: dev reads the zone\'s share');
        assert.ok(r.cells.some((c) => c.identity === 'dev' && c.path.startsWith(`/p/${project}?`) && c.status === 200), 'dev reaches the real project page');
        assert.ok(r.cells.some((c) => c.path.startsWith('/.well-known/agent.json') && c.status === 200), 'the agent layer answers');
        // Every answer was read and none is a server error, but the two that report Network's answer: the mock Network
        // refuses the planted client secret, so readiness and the sign-in health rightly say not ready.
        const broken = r.cells.filter((c) => c.outcome !== 'answered' || c.status >= 500).map((c) => `${c.method} ${c.path.split('?')[0]} ${c.outcome} ${c.status}`);
        assert.deepStrictEqual([...new Set(broken)], ['GET /api/ready answered 503', 'GET /auth/health answered 503']);
        assert.deepStrictEqual(r.leaked, [], r.cells.filter((c) => c.leaks.length).map((c) => `${c.identity} ${c.method} ${c.path}: ${c.leaks}`).join('\n'));
        process.stdout.write(`  ${r.cells.length} requests: ${r.routes.length} routes as ${r.identities.length} people\n`);
    });

    await check('every write with a broken body, anonymous and as the developer: no secret', async () => {
        const r = (await walk({ identities: { anonymous: null, dev: people.dev }, fixtures: { params: (n) => (n in ids ? ids[n] : undefined) }, writes: { origin: 'https://openvibe.zone', body: '{"broken": ', headers: { 'content-type': 'application/json' } } })).assert();
        assert.deepStrictEqual(r.leaked, []);
    });

    await check('the database and the captured log lines carry no secret', async () => {
        const text = await t.dbDump() + t.logs();
        for (const [k, v] of Object.entries(SECRETS)) assert.ok(!text.includes(v), `${k} in the database or the logs`);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
