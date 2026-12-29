'use strict';
/**
 * ADR-033: Zone's part of an account export and deletion, through the signed POST /internal/events route with the
 * stand-in Network. Ada's telemetry goes in her export (her own samples only), her deletion takes the subject off
 * them, and Bo's samples stay theirs. The guard fails when a new table with a person column is neither covered nor
 * exempted with a reason.
 */
const assert = require('assert');
const { uncovered } = require('openvibe-sdk/account-data');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/boot');
const { TABLES, extraErase } = require('../server/account-data');

const SECRET = `whsec_${'fixture'.repeat(6)}`;
const A = 'usr_01JZ0000000000000000000AAA';
const B = 'usr_01JZ0000000000000000000BBB';
const C = 'usr_01JZ0000000000000000000CCC';
const D = 'usr_01JZ0000000000000000000DDD';
const DEL_C = 'del_01JZ0000000000000000000DEC';
const E = 'usr_01JZ0000000000000000000EEE';
const F = 'usr_01JZ0000000000000000000FFF';
const EXP = 'exp_01JZ0000000000000000000EXP';
const DEL = 'del_01JZ0000000000000000000DEX';

const ev = (id, type, payload) => ({ event_id: id, event_type: type, source: 'network', version: 1, timestamp: new Date().toISOString(), payload });

(async () => {
    const t = await boot({ env: { ZONE_EVENTS_SECRET: SECRET } });
    const db = t.ctx.s.db;
    try {
        await check('every table that names a person is covered or exempted with a reason', async () => {
            const missing = await uncovered(db, { tables: TABLES, exempt: {
                account_data_events: 'the ledger of requests itself: which export and deletion Zone applied',
                share_members: 'openvibe-sdk/share: its subject is jsonb, so the SDK table map cannot name it; extraExport/extraErase cover it',
                share_access_requests: 'openvibe-sdk/share: jsonb subject, covered by extraExport/extraErase',
                zone_zones: 'a bucket belongs to its project; its maker is in created_by, which extraErase clears (the bucket stays)',
                zone_share_defaults: 'personal sharing preference, covered by extraExport/extraErase',
            } });
            assert.deepStrictEqual(missing, [], `a table with a person column is neither covered nor exempted: ${missing.join(', ')}`);
        });

        await check('an export carries the person\'s telemetry samples, and nobody else\'s', async () => {
            await db.exec("INSERT INTO zone_share_defaults (subject, audience) VALUES ($1, 'people'), ($2, 'private')", [A, B]);
            for (const [subject, name] of [[A, 'ada'], [B, 'bo']]) {
                await db.exec("INSERT INTO telemetry_samples (at, service, operation, resource, status, latency_ms, subject) VALUES (now(), 'zone', 'http.request', '/zones', '2xx', 12, $1)", [subject]);
            }
            const body = JSON.stringify({ event: ev('evt_01JZ0000000000000000000E01', 'network.account.export_requested', { export_id: EXP, subject: A }), seq: 1 });
            const res = await t.get('/internal/events', { method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
            assert.strictEqual(res.status, 200, res.text);
            assert.strictEqual(res.json().outcome, 'exported');
            const parts = t.network.state.accountParts;
            const part = parts.find((p) => p.id === EXP);
            assert.ok(part, 'the part was posted to Network');
            const samples = part.body.files.find((f) => f.name === 'telemetry.json');
            assert.ok(samples, 'telemetry.json is in the part');
            assert.strictEqual(samples.content.length, 1, JSON.stringify(samples.content));
            assert.strictEqual(samples.content[0].resource, '/zones');
            const defaults = part.body.files.find((f) => f.name === 'share-defaults.json');
            assert.deepStrictEqual(defaults.content.map((row) => row.subject), [A]);
            assert.ok(!JSON.stringify(part.body).includes(B), 'nobody else\'s rows');
        });

        await check('a deletion takes the subject off their samples and confirms once', async () => {
            const body = JSON.stringify({ event: ev('evt_01JZ0000000000000000000D01', 'network.account.deleted', { deletion_id: DEL, subject: A, aliases: [] }), seq: 1 });
            const res = await t.get('/internal/events', { method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
            assert.strictEqual(res.status, 200, res.text);
            assert.strictEqual(res.json().outcome, 'erased');
            assert.strictEqual(await db.value('SELECT subject FROM telemetry_samples WHERE subject = $1', [A]), null, 'her samples keep no subject');
            assert.strictEqual(await db.value('SELECT subject FROM telemetry_samples WHERE subject = $1', [B]), B, 'Bo stays');
            assert.strictEqual(await db.value('SELECT subject FROM zone_share_defaults WHERE subject = $1', [A]), null);
            assert.strictEqual(await db.value('SELECT subject FROM zone_share_defaults WHERE subject = $1', [B]), B);
            const confirmations = t.network.state.accountConfirmations;
            const confirmation = confirmations.find((c) => c.id === DEL);
            assert.ok(confirmation, 'the confirmation was sent');
        });

        await check('a person who shared a bucket with others is erased, and the others\' own shares stay', async () => {
            const owned = 'zon_01JZ0000000000000000000C01', others = 'zon_01JZ0000000000000000000B01';
            const user = (id) => JSON.stringify({ type: 'user', id });
            await db.exec("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('zone', 'zone', $1, $2, 'people'), ('zone', 'zone', $3, $4, 'people')",
                [owned, user(C), others, user(B)]);
            // On Cy's bucket: Bo on the list, Dee asking for access, a transfer offered to Bo.
            await db.exec("INSERT INTO share_members (service, kind, resource_id, subject, role, added_by, added_at) VALUES ('zone', 'zone', $1, $2, 'viewer', $3, now())", [owned, user(B), user(C)]);
            await db.exec("INSERT INTO share_access_requests (id, service, kind, resource_id, subject, requested_at, state) VALUES (gen_random_uuid(), 'zone', 'zone', $1, $2, now(), 'pending')", [owned, user(D)]);
            await db.exec("INSERT INTO share_transfers (id, service, kind, resource_id, from_subject, to_subject, requested_at, expires_at, state) VALUES (gen_random_uuid(), 'zone', 'zone', $1, $2, $3, now(), now() + interval '7 days', 'pending')", [owned, user(C), user(B)]);
            // On Bo's bucket: Dee on the list and Dee's earlier request, which are not Cy's to erase.
            await db.exec("INSERT INTO share_members (service, kind, resource_id, subject, role, added_by, added_at) VALUES ('zone', 'zone', $1, $2, 'viewer', $3, now())", [others, user(D), user(B)]);
            await db.exec("INSERT INTO share_access_requests (id, service, kind, resource_id, subject, requested_at, state) VALUES (gen_random_uuid(), 'zone', 'zone', $1, $2, now(), 'dismissed')", [others, user(D)]);

            const body = JSON.stringify({ event: ev('evt_01JZ0000000000000000000D02', 'network.account.deleted', { deletion_id: DEL_C, subject: C, aliases: [] }), seq: 2 });
            const res = await t.get('/internal/events', { method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
            assert.strictEqual(res.status, 200, res.text);
            assert.strictEqual(res.json().outcome, 'erased');
            assert.ok(t.network.state.accountConfirmations.find((c) => c.id === DEL_C), 'the deletion was confirmed');
            const on = (table, id) => db.value(`SELECT COUNT(*)::int FROM ${table} WHERE resource_id = $1`, [id]);
            assert.strictEqual(await on('shares', owned), 0, 'Cy\'s share is gone');
            for (const table of ['share_members', 'share_access_requests', 'share_transfers']) assert.strictEqual(await on(table, owned), 0, `${table} of Cy's share`);
            assert.strictEqual(await on('shares', others), 1, 'Bo\'s share stays');
            assert.strictEqual(await on('share_members', others), 1, 'Dee stays on Bo\'s list');
            assert.strictEqual(await on('share_access_requests', others), 1, 'Dee\'s request to Bo stays');
        });

        await check('an erasure locks every share the person is on, in key order, before it touches a sharing row', async () => {
            // Eve owns S with Fay on the list and a transfer to Fay; Fay owns T with Eve on the list. Erasing both at once
            // deadlocked when each took member or transfer rows first and a share after: each took a row the other needed.
            const S = 'zon_01JZ0000000000000000000E01', T = 'zon_01JZ0000000000000000000F01';
            const user = (id) => JSON.stringify({ type: 'user', id });
            await db.exec("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('zone', 'zone', $1, $2, 'people'), ('zone', 'zone', $3, $4, 'people')", [S, user(E), T, user(F)]);
            await db.exec("INSERT INTO share_members (service, kind, resource_id, subject, role, added_by, added_at) VALUES ('zone', 'zone', $1, $2, 'viewer', $3, now()), ('zone', 'zone', $4, $5, 'viewer', $6, now())", [S, user(F), user(E), T, user(E), user(F)]);
            await db.exec("INSERT INTO share_transfers (id, service, kind, resource_id, from_subject, to_subject, requested_at, expires_at, state) VALUES (gen_random_uuid(), 'zone', 'zone', $1, $2, $3, now(), now() + interval '7 days', 'pending')", [S, user(E), user(F)]);

            const statements = [];
            let locked = null;
            await db.tx(async (tx) => {
                const rec = {
                    many: async (sql, params) => { statements.push(sql); const rows = await tx.many(sql, params); if (/FOR UPDATE/.test(sql) && !locked) locked = rows; return rows; },
                    exec: (sql, params) => { statements.push(sql); return tx.exec(sql, params); },
                    value: (sql, params) => { statements.push(sql); return tx.value(sql, params); },
                };
                await extraErase(rec, [F]);
            });
            const touchesShares = (sql) => /\b(shares|share_members|share_access_requests|share_transfers)\b/.test(sql);
            const first = statements.find(touchesShares);
            assert.ok(/FOR UPDATE/.test(first) && /ORDER BY service, kind, resource_id/.test(first), `the first sharing statement locks the shares in key order: ${first}`);
            assert.deepStrictEqual(locked.map((r) => r.resource_id), [S, T], 'Eve\'s share Fay is on and Fay\'s own, in key order');
            const on = (table, id) => db.value(`SELECT COUNT(*)::int FROM ${table} WHERE resource_id = $1`, [id]);
            assert.strictEqual(await on('shares', T), 0, 'Fay\'s share is gone');
            assert.strictEqual(await on('shares', S), 1, 'Eve\'s share stays');
            assert.strictEqual(await on('share_members', S), 0, 'Fay is off Eve\'s list');
            assert.strictEqual(await on('share_transfers', S), 0, 'the transfer to Fay is gone');
        });

        await check('an unsigned delivery is refused', async () => {
            const body = JSON.stringify({ event: ev('evt_01JZ0000000000000000000E02', 'network.account.export_requested', { export_id: EXP, subject: A }), seq: 1 });
            const res = await t.get('/internal/events', { method: 'POST', body, headers: { 'content-type': 'application/json' } });
            assert.strictEqual(res.status, 401, res.text);
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
