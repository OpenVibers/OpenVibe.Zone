'use strict';
/**
 * The project decides who sees a bucket, and the bucket's own list follows it: the list counts only while the person it
 * belongs to is in the project. Found and reported by Erlend Røsvik, Intelliapp AS (https://estr.no/en), 2026-12-26.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    let t, networkDown = false, downFor = new Set();
    const media = {
        async provision() { return { applied: true }; },
        async report() { return null; },
        async memberRole(project, subject) {
            if (networkDown || downFor.has(subject)) throw new Error('Network did not answer');
            const m = t.network.state.members.get(project), p = t.network.state.projects.get(project);
            return m && p && !p.archived_at ? (m.get(subject) || null) : null;
        },
        async listKeys() { return []; },
    };
    t = await boot({ clients: media });
    const owen = t.network.addUser('owen'), eve = t.network.addUser('eve'), sam = t.network.addUser('sam'), mia = t.network.addUser('mia');
    const made = await fetch(`${t.network.url}/api/v1/projects`, { method: 'POST', headers: { Authorization: `Bearer ${t.network.userToken(owen)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Shop' }) });
    const project = (await made.json()).id, members = t.network.state.members.get(project);
    members.set(eve.subject, 'admin'); members.set(mia.subject, 'viewer');
    t.network.setEnvironmentPolicy(project, 'sandbox+production');
    const same = { 'sec-fetch-site': 'same-origin' }, sheet = { ...same, 'x-requested-with': 'ov-share' };
    const create = async (as, name) => { const r = await t.get(`/api/v1/projects/${project}/zones`, { as, json: { env: 'production', name, description: `about ${name}` }, headers: same }); assert.strictEqual(r.status, 201, r.text); return r.json().id; };
    const read = async (as, id) => (await t.get(`/api/v1/zones/${id}`, { as })).status;
    const share = (as, id, json) => t.get(`/api/v1/zone/${id}/share`, { as, method: 'PUT', json, headers: sheet });
    const withSam = { audience: 'people', members: [{ subject: { type: 'user', id: sam.subject }, role: 'viewer' }] };
    const shared = async (as) => { const r = await t.get('/api/v1/shared-with-me', { as }); assert.strictEqual(r.status, 200, r.text); return r.json().items.map((i) => i.ref.id); };
    const bucket = await create(eve, 'eve-bucket'), second = await create(eve, 'eve-second'), owners = await create(owen, 'owner-bucket');

    await check('while its maker is in the project, a bucket opens for the people on its list', async () => {
        assert.strictEqual((await share(eve, bucket, withSam)).status, 200);
        assert.strictEqual(await read(eve, bucket), 200);
        assert.strictEqual(await read(sam, bucket), 200);
        assert.deepStrictEqual(await shared(sam), [bucket]);
    });

    await check('a member who may not change buckets does not widen who sees one', async () => {
        members.set(eve.subject, 'viewer');
        assert.strictEqual(await read(eve, bucket), 200);
        const r = await share(eve, bucket, { audience: 'people', members: [...withSam.members, { subject: { type: 'user', id: mia.subject }, role: 'viewer' }] });
        assert.strictEqual(r.status, 403, r.text);
        assert.strictEqual(r.json().code, 'zone.not_admin');
        members.set(eve.subject, 'admin');
    });

    await check('... but the maker still takes access away: a list that counts is never one nobody can close', async () => {
        members.set(eve.subject, 'viewer');
        assert.strictEqual((await share(owen, bucket, { audience: 'private' })).status, 404, 'the project owner cannot change another person\'s list');
        assert.strictEqual((await share(eve, bucket, { audience: 'people', members: [{ ...withSam.members[0], role: 'editor' }] })).status, 403, 'a role raised');
        const removed = await share(eve, bucket, { audience: 'people', members: [] });
        assert.strictEqual(removed.status, 200, removed.text);
        assert.strictEqual(await read(sam, bucket), 404);
        assert.strictEqual((await share(eve, bucket, withSam)).status, 403, 'putting somebody back is a widening');
        const closed = await share(eve, bucket, { audience: 'private' });
        assert.strictEqual(closed.status, 200, closed.text);
        assert.strictEqual((await share(eve, bucket, { audience: 'people' })).status, 403, 'Only me back to Specific people');
        members.set(eve.subject, 'admin');
        assert.strictEqual((await share(eve, bucket, withSam)).status, 200);
        assert.strictEqual(await read(sam, bucket), 200);
    });

    await check('two saves at once: one checked against the list before the other closed it never puts Sam back', async () => {
        assert.strictEqual(await read(sam, bucket), 200);
        members.set(eve.subject, 'viewer');
        // The sheet sends back the ETag it was given (W/ behind gzip): the current one saves, an old one does not.
        const etag = (await t.get(`/api/v1/zone/${bucket}/share`, { as: eve, headers: sheet })).headers.get('etag');
        const echoed = await t.get(`/api/v1/zone/${bucket}/share`, { as: eve, method: 'PUT', json: withSam, headers: { ...sheet, 'if-match': `W/${etag}` } });
        assert.strictEqual(echoed.status, 200, echoed.text);
        assert.strictEqual((await t.get(`/api/v1/zone/${bucket}/share`, { as: eve, method: 'PUT', json: withSam, headers: { ...sheet, 'if-match': etag } })).status, 412, 'an old ETag');
        // Hold the first save just after the guard has read the list, let the second close it, then let the first go on.
        const db = t.ctx.s.db, many = db.many;
        let reached, release;
        const checked = new Promise((r) => { reached = r; }), gate = new Promise((r) => { release = r; });
        db.many = async function (sql, ...rest) {
            const out = await many.call(this, sql, ...rest);
            if (/SELECT subject, role, expires_at FROM share_members/.test(String(sql))) { db.many = many; reached(); await gate; }
            return out;
        };
        try {
            const keep = share(eve, bucket, withSam);
            await checked;
            const closed = await share(eve, bucket, { audience: 'private', members: [] });
            assert.strictEqual(closed.status, 200, closed.text);
            release();
            const late = await keep;
            assert.strictEqual(late.status, 412, late.text);
            assert.strictEqual(late.json().code, 'share.changed');
            assert.strictEqual(await read(sam, bucket), 404, 'the late save did not put Sam back');
            assert.strictEqual((await t.ctx.s.db.maybe('SELECT audience FROM shares WHERE resource_id = $1', [bucket])).audience, 'private');
        } finally { db.many = many; release(); members.set(eve.subject, 'admin'); }
        assert.strictEqual((await share(eve, bucket, withSam)).status, 200);
        assert.strictEqual(await read(sam, bucket), 200);
    });

    await check('a bucket\'s list is handed only to an admin or owner of its project', async () => {
        const offer = async (to) => {
            const r = await t.get(`/api/v1/zone/${second}/share/transfer`, { as: eve, method: 'POST', json: { to: { type: 'user', id: to.subject } }, headers: sheet });
            assert.strictEqual(r.status, 201, r.text); return r.json().transfer.id;
        };
        const answer = (as, what, id) => t.get(`/api/v1/zone/${second}/share/transfer/${what}`, { as, method: 'POST', json: { transfer_id: id }, headers: sheet });
        const a = await offer(sam);
        assert.strictEqual((await answer(sam, 'accept', a)).status, 404, 'never in the project');
        assert.strictEqual((await answer(eve, 'cancel', a)).status, 200);
        const b = await offer(mia);
        assert.strictEqual((await answer(mia, 'accept', b)).status, 403, 'a viewer of the project');
        assert.strictEqual((await answer(mia, 'decline', b)).status, 200);
    });

    await check('the maker leaves the project: their bucket closes to them, like every other bucket of it', async () => {
        members.delete(eve.subject);
        assert.strictEqual((await t.get(`/api/v1/projects/${project}/zones`, { as: eve })).status, 404);
        assert.strictEqual(await read(eve, owners), 404);
        const r = await t.get(`/api/v1/zones/${bucket}`, { as: eve });
        assert.strictEqual(r.status, 404); assert.ok(!r.text.includes('about eve-bucket'));
        assert.strictEqual((await t.get(`/api/v1/zones/${bucket}/usage`, { as: eve })).status, 404);
    });

    await check('... they cannot read or change its list, or hand it on', async () => {
        assert.strictEqual((await t.get(`/api/v1/zone/${bucket}/share`, { as: eve })).status, 404);
        assert.strictEqual((await share(eve, second, withSam)).status, 404);
        assert.strictEqual((await t.get(`/api/v1/zone/${bucket}/share/transfer`, { as: eve, method: 'POST', json: { to: { type: 'user', id: sam.subject } }, headers: sheet })).status, 404);
        assert.strictEqual(await read(sam, second), 404);
    });

    await check('... and the people they had named no longer see it, in the console or in "shared with me"', async () => {
        assert.strictEqual(await read(sam, bucket), 404);
        assert.deepStrictEqual(await shared(sam), []);
        assert.strictEqual((await t.get(`/api/v1/zone/${bucket}/share/requests`, { as: sam, method: 'POST', json: {}, headers: sheet })).status, 404);
    });

    await check('"apply to all my buckets" passes over the project they left', async () => {
        const r = await t.get('/api/v1/share-defaults/zone', { as: eve, method: 'PUT', json: { audience: 'private', apply_to_all: true }, headers: same });
        assert.strictEqual(r.status, 200, r.text); assert.strictEqual(r.json().applied, 0);
        assert.strictEqual((await t.ctx.s.db.maybe('SELECT audience FROM shares WHERE resource_id = $1', [bucket])).audience, 'people');
    });

    await check('the project keeps the bucket: its members still open it', async () => {
        assert.strictEqual(await read(owen, bucket), 200);
        assert.strictEqual(await read(mia, bucket), 200);
    });

    await check('Network not answering never opens a bucket', async () => {
        members.set(eve.subject, 'admin'); assert.strictEqual(await read(sam, bucket), 200, 'back in the project, their list counts again');
        networkDown = true;
        for (const who of [eve, sam]) assert.ok((await read(who, bucket)) >= 500);
        assert.strictEqual((await share(eve, bucket, withSam)).status, 503);
        networkDown = false;
    });

    await check('Network not answering about the maker alone is an error to the people on the list, never "no such zone"', async () => {
        assert.strictEqual(await read(sam, bucket), 200);
        downFor = new Set([eve.subject]);
        const r = await t.get(`/api/v1/zones/${bucket}`, { as: sam });
        assert.strictEqual(r.status, 503, r.text);
        assert.strictEqual(r.json().code, 'share.identity_unavailable');
        assert.strictEqual((await t.get(`/api/v1/zones/${bucket}/usage`, { as: sam })).status, 503);
        assert.strictEqual(await read(mia, bucket), 200, 'a member of the project is not asked about the maker');
        downFor = new Set();
        assert.strictEqual(await read(sam, bucket), 200);
    });

    await t.close(); done();
})();
