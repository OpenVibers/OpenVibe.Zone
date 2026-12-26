'use strict';

/**
 * Sharing for Zone buckets (design 2026-11-06, VISIBILITY-EVERYWHERE step 4; openvibe-sdk/share).
 *
 * The SDK owns the model and the rules: the `shares` row next to each bucket, the one access check
 * (canView), members, access requests, transfers, the append-only log and the delivery queue. This
 * file is the wiring a service supplies:
 *
 *   - network.json       Network's identity lookups (@name → subject, and a person's card for the sheet)
 *   - events.publish     OpenVibe.Events, so share.* envelopes go out like every other event
 *   - notify             Network's notification push; a refusal is logged, never allowed to stall the queue
 *   - onAudienceChange   leaves the zone alone (a bucket is private storage: its access is its S3 keys), so only the share
 *                        row decides who may read its console page
 *   - onOwnerChange      moves zone_zones.created_by to the new owner
 *   - memberRole         Network's answer to "is this person in the project, and as what" (zone/clients.js)
 *
 * The project decides, the list follows: a bucket's list counts only while the person it belongs to is still in
 * the bucket's project. When they leave, it opens the bucket for nobody, them included (guardByProject below).
 *
 * A bucket is Only me. The sheet on it can name a teammate ("look at this before I hand over the
 * keys"); a bucket is never Everyone or a public link, because its objects are the project's, not
 * a page's. The project's members keep the S3 access they always had.
 */
const { createShares, ShareError } = require('openvibe-sdk/share');
const { serviceAuth } = require('openvibe-contracts');

const SERVICE = 'zone';
const KIND = 'zone';
const AUDIENCES = ['people', 'private'];
/** Who changes a project's buckets, and so who changes a bucket's list. */
const ADMIN = new Set(['admin', 'owner']);
/** A bucket has no public audience: any narrowing or widening is Only me or the people on its list. */
const TO_SDK = { public: 'private', unlisted: 'private', people: 'people', private: 'private' };
const FROM_SDK = { public: 'private', link: 'private', people: 'people', private: 'private' };

const refOf = (id) => ({ service: SERVICE, kind: KIND, id: String(id) });

/** Blog's viewer as the SDK wants it: a subject object, and the staff bit. */
function shareViewer(v) {
    if (!v || !v.subject) return null;
    if (String(v.subject).startsWith('usr_')) return { subject: { type: 'user', id: v.subject }, staff: !!v.staff };
    if (String(v.subject).startsWith('gst_')) return { subject: { type: 'guest', id: v.subject }, staff: !!v.staff };
    return null;
}

function createSharing({ db, config, memberRole, now = Date.now, fetchImpl = globalThis.fetch, log = console } = {}) {
    if (typeof memberRole !== 'function') throw new TypeError('sharing requires memberRole(project, subject)');
    // Zone has no generic outbox for arbitrary envelopes: share.* events go to Events with their own token.
    const eventsToken = config.events && config.events.url && config.oauth && config.oauth.clientSecret ? serviceAuth.createTokenClient({
        tokenUrl: `${String(config.networkInternalUrl || config.networkUrl).replace(/\/+$/, '')}/oauth/token`,
        clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret, audience: 'openvibe.events', scope: 'events.event.publish', fetchImpl,
    }) : null;
    async function publish(envelope) {
        if (!eventsToken) return;
        const res = await fetchImpl(config.events.url, { method: 'POST', headers: { ...(await eventsToken.authHeaders()), 'Content-Type': 'application/json' },
            body: JSON.stringify(envelope), signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`Events answered ${res.status}`);
    }
    const base = String(config.networkInternalUrl || config.networkUrl || '').replace(/\/+$/, '');
    const tokens = config.oauth && config.oauth.clientSecret ? serviceAuth.createTokenClient({
        tokenUrl: `${base}/oauth/token`,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network',
        scope: 'identity.subject.resolve network.notifications.push',
        fetchImpl,
    }) : null;

    async function networkJson({ path, method = 'GET', json, query } = {}) {
        if (!tokens) throw new Error('Network is not configured for this service');
        const url = new URL(`${base}${path}`);
        for (const [k, v] of Object.entries(query || {})) if (v != null) url.searchParams.set(k, String(v));
        const headers = { Accept: 'application/json', ...(await tokens.authHeaders()) };
        if (json !== undefined) headers['Content-Type'] = 'application/json';
        const res = await fetchImpl(url, { method, headers, body: json === undefined ? undefined : JSON.stringify(json), signal: AbortSignal.timeout(8000) });
        const body = await res.json().catch(() => null);
        if (!res.ok) {
            const err = new Error(`Network ${method} ${path} ${res.status}: ${(body && (body.detail || body.error)) || 'failed'}`);
            err.status = res.status;
            throw err;
        }
        return body;
    }

    /** One notification, addressed by canonical subject. It never carries a post's title or text. */
    async function notify(n) {
        const to = n && n.to;
        if (!to || to.type !== 'user') return;
        const words = {
            'share.added': ['A bucket was shared with you', 'Open it on OpenVibe.Zone.'],
            'share.access_requested': ['Someone asked for access to your bucket', 'Review the request on OpenVibe.Zone.'],
            'share.transfer.requested': ['Someone wants to give you a bucket', 'Accept or decline it on OpenVibe.Zone.'],
            'share.transfer.answered': ['A bucket transfer was answered', 'See what happened on OpenVibe.Zone.'],
        }[n.kind] || ['Sharing on OpenVibe.Zone', 'There is something new for you.'];
        try {
            await networkJson({
                path: '/internal/notifications/push', method: 'POST',
                json: {
                    subject: to.id, type: 'GENERIC', title: words[0], message: words[1],
                    service: 'zone', url: config.baseUrl,
                    category: 'social',
                },
            });
        } catch (err) {
            log.warn('[Sharing] notification not sent:', err.message);
        }
    }



    async function onOwnerChange(ref, from, to, tx) {
        if (ref.service !== SERVICE || ref.kind !== KIND) return;
        const owner = to && to.type === 'user' ? to.id : null;
        await tx.exec('UPDATE zone_zones SET created_by = $1 WHERE id = $2', [owner, ref.id]);
    }

    const shares = createShares({
        db,
        network: { json: networkJson },
        events: { publish },
        notify,
        onOwnerChange,
    });

    // A bucket has no public audience: the sheet offers two, and a hand-made request cannot widen it.
    const onlyPeopleOrPrivate = (body) => {
        if (body && body.audience !== undefined && !['people', 'private'].includes(body.audience)) {
            throw new ShareError(400, 'share.invalid', 'A bucket can be shared with specific people or only you');
        }
    };
    const rawUpdate = shares.update, rawSetAudience = shares.setAudience;
    shares.update = (viewer, ref, body, opts) => { onlyPeopleOrPrivate(body); return rawUpdate(viewer, ref, body, opts); };
    shares.setAudience = (viewer, ref, audience) => {
        if (!['people', 'private'].includes(audience)) throw new ShareError(400, 'share.invalid', 'A bucket can be shared with specific people or only you');
        return rawSetAudience(viewer, ref, audience);
    };

    /** This person's role in the project, or null. Network not answering is an error, never a yes. */
    async function roleIn(project, person) {
        if (!person || person.type !== 'user') return null;
        try { return await memberRole(project, person.id) || null; } catch (err) {
            log.warn('[Sharing] project role not read:', err.message);
            throw new ShareError(503, 'share.identity_unavailable', 'Network could not say who is in this project; try again in a moment');
        }
    }

    /** The bucket behind a ref, with the person its list belongs to and that person's role in its project now. */
    async function standing(ref) {
        const row = ref && ref.service === SERVICE && ref.kind === KIND ? await db.maybe(`SELECT z.project_id, s.owner_subject FROM zone_zones z
            JOIN shares s ON s.service = $1 AND s.kind = $2 AND s.resource_id = z.id WHERE z.id = $3`, [SERVICE, KIND, String(ref.id)]) : null;
        return row ? { project: row.project_id, role: await roleIn(row.project_id, row.owner_subject) } : { project: null, role: null };
    }

    /**
     * Does this change only take access away? The SDK's own rule for staff (store.js update): Only me, a removal, never an
     * addition, a role raised or an expiry pushed out. The list's person may always do this while their list counts, so a
     * list they can no longer widen is never one nobody can close.
     *
     * A save judged against the list as it is now answers { revision }: the list it was judged against. The caller hands
     * that revision to the SDK, which checks it inside its own transaction, so a save held up while another closed the
     * list is refused (412), never applied to the list it would now widen.
     */
    async function onlyNarrows(name, ref, rest) {
        if (['removeMember', 'dismiss', 'cancel'].includes(name)) return true;
        if (name === 'setAudience') return rest[0] === 'private';
        if (name !== 'update') return false;
        const body = rest[0];
        if (!body || typeof body !== 'object' || Array.isArray(body) || body.envelope !== undefined || body.envelope_ref !== undefined) return false;
        // Only me, or everybody off the list, narrows whatever the list is by the time it is written.
        if ((body.audience === undefined || body.audience === 'private') && (body.members === undefined || (Array.isArray(body.members) && !body.members.length))) return true;
        const key = [SERVICE, KIND, String(ref.id)];
        // The revision first: anything that changes the list after this read moves it, and the SDK then refuses the save.
        const row = await db.maybe('SELECT audience, revision FROM shares WHERE service = $1 AND kind = $2 AND resource_id = $3', key);
        if (!row) return false;
        const judged = { revision: row.revision };
        if (body.audience !== undefined && body.audience !== 'private' && !(body.audience === 'people' && row.audience === 'people')) return false;
        if (body.members === undefined) return judged;
        if (!Array.isArray(body.members)) return false;
        const have = await db.many(`SELECT subject, role, expires_at FROM share_members WHERE service = $1 AND kind = $2 AND resource_id = $3
            AND (expires_at IS NULL OR expires_at > $4)`, [...key, new Date(now()).toISOString()]);
        return body.members.every((m) => {
            if (!m || typeof m !== 'object' || !m.subject || typeof m.subject !== 'object') return false;
            const cur = have.find((h) => h.subject && h.subject.type === m.subject.type && h.subject.id === m.subject.id);
            if (!cur || (m.role !== cur.role && m.role !== 'viewer')) return false;
            if (cur.expires_at == null) return true;
            return m.expires_at != null && Date.parse(m.expires_at) <= new Date(cur.expires_at).getTime();
        }) && judged;
    }

    /**
     * The project's membership comes before every answer the share row gives. One place, on the SDK's own object, so the
     * share API, the console's fallback and "shared with me" cannot disagree.
     */
    function guardByProject() {
        const hidden = () => { throw new ShareError(404, 'share.not_found', 'Not found'); };
        for (const name of ['canView', 'canEdit']) {
            const raw = shares[name];
            shares[name] = async (viewer, ref) => ((await standing(ref)).role ? raw(viewer, ref) : false);
        }
        // Reading the sheet, asking for access and answering a transfer need the list's person to be in the project ...
        for (const name of ['get', 'getWithRevision', 'requestAccess', 'decline']) {
            const raw = shares[name];
            shares[name] = async (viewer, ref, ...rest) => { if (!(await standing(ref)).role) hidden(); return raw(viewer, ref, ...rest); };
        }
        // ... widening it needs what changing the bucket needs, and only somebody who could change the bucket takes it over;
        // taking access away needs only the list's own person (the SDK checks that), so a demoted maker can still close it.
        for (const name of ['update', 'setAudience', 'addMembers', 'removeMember', 'dismiss', 'transfer', 'cancel', 'accept']) {
            const raw = shares[name];
            shares[name] = async (viewer, ref, ...rest) => {
                const { project, role } = await standing(ref);
                if (!role) hidden();
                const mine = await roleIn(project, viewer && viewer.subject);
                if (!mine) hidden();
                if (ADMIN.has(mine)) return raw(viewer, ref, ...rest);
                const narrows = await onlyNarrows(name, ref, rest);
                if (!narrows) throw new ShareError(403, 'zone.not_admin', 'Only an admin or owner of the project changes who sees its buckets');
                if (narrows.revision === undefined) return raw(viewer, ref, ...rest);
                // Written only to the list it was judged against: the SDK compares this revision under its row lock.
                const opts = rest[1] || {}, judged = `"${narrows.revision}"`;
                if (opts.ifMatch !== undefined && String(opts.ifMatch).trim().replace(/^W\//, '') !== judged) throw new ShareError(412, 'share.changed', 'Sharing changed; reload and try again');
                return raw(viewer, ref, rest[0], { ...opts, ifMatch: judged });
            };
        }
        const rawShared = shares.sharedWithMe;
        shares.sharedWithMe = async (viewer, opts) => {
            const page = await rawShared(viewer, opts);
            const stands = await Promise.all(page.items.map(async (item) => !!(await standing(item.ref)).role));
            return { ...page, items: page.items.filter((_, i) => stands[i]) };
        };
    }
    guardByProject();

    const sv = (viewer) => shareViewer(viewer);
    const at = (id) => refOf(id);

    async function defaultFor(subject) {
        const row = await db.maybe('SELECT audience FROM zone_share_defaults WHERE subject = $1', [subject]);
        return row ? row.audience : 'private';
    }

    async function saveDefault(subject, audience, { apply = false } = {}) {
        if (!/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(subject || '')) || !AUDIENCES.includes(audience)) {
            throw new ShareError(400, 'share.invalid', 'Choose Specific people or Only me');
        }
        await db.exec(`INSERT INTO zone_share_defaults (subject, audience, updated_at) VALUES ($1, $2, now())
            ON CONFLICT (subject) DO UPDATE SET audience = EXCLUDED.audience, updated_at = EXCLUDED.updated_at`, [subject, audience]);
        let applied = 0;
        if (apply) {
            // A bucket belongs to a project, but its Share sheet belongs to its maker (or transferee).
            // Never change the project's default buckets or a teammate's named buckets.
            // A project they left, or no longer administer, keeps its buckets as they are.
            const rows = await db.many(`SELECT z.id, z.project_id FROM zone_zones z JOIN shares s
                ON s.service = $1 AND s.kind = $2 AND s.resource_id = z.id
                WHERE s.owner_subject->>'type' = 'user' AND s.owner_subject->>'id' = $3
                  AND NOT z.is_default AND z.state NOT IN ('deleting', 'deleted') ORDER BY z.id`, [SERVICE, KIND, subject]);
            const roles = new Map();
            for (const row of rows) {
                if (!roles.has(row.project_id)) roles.set(row.project_id, await roleIn(row.project_id, { type: 'user', id: subject }));
                if (!ADMIN.has(roles.get(row.project_id))) continue;
                await shares.setAudience(sv({ subject }), at(row.id), audience);
                applied++;
            }
        }
        return { audience, applied };
    }

    return {
        shares,
        SERVICE,
        KIND,
        AUDIENCES,
        refOf,
        shareViewer,
        defaultFor,
        saveDefault,
        /** Register a post with the sharing system (inside the post's own transaction). */
        register: async (viewer, id, audience = 'private') => await shares.register(at(id), {
            owner_subject: viewer && viewer.subject ? { type: String(viewer.subject).startsWith('gst_') ? 'guest' : 'user', id: viewer.subject } : { type: 'service', id: SERVICE },
            audience: TO_SDK[audience] || 'private',
        }),
        /**
         * The service's own audience move (a create form, the editor's select, a publish). The caller
         * has already passed access.canWrite and owns the column and the Search sync; this only keeps
         * the share row in step. The SDK's owner check is for people using the sheet.
         */
        syncAudience: async (id, audience) => {
            const next = TO_SDK[audience] || 'private';
            await db.tx(async (t) => {
                const row = await t.maybe('SELECT audience FROM shares WHERE service = $1 AND kind = $2 AND resource_id = $3 FOR UPDATE', [SERVICE, KIND, String(id)]);
                if (!row || row.audience === next) return;
                await t.exec('UPDATE shares SET audience = $1, revision = revision + 1 WHERE service = $2 AND kind = $3 AND resource_id = $4', [next, SERVICE, KIND, String(id)]);
            });
        },
        shareOf: async (id) => await db.maybe('SELECT * FROM shares WHERE service = $1 AND kind = $2 AND resource_id = $3', [SERVICE, KIND, String(id)]),
        canView: async (viewer, id) => await shares.canView(sv(viewer), at(id)),
        canEdit: async (viewer, id) => await shares.canEdit(sv(viewer), at(id)),
        get: async (viewer, id) => await shares.get(sv(viewer), at(id)),
        getWithRevision: async (viewer, id) => await shares.getWithRevision(sv(viewer), at(id)),
        setAudience: async (viewer, id, audience) => await shares.setAudience(sv(viewer), at(id), TO_SDK[audience] || 'private'),
        addMembers: async (viewer, id, list) => await shares.addMembers(sv(viewer), at(id), list),
        removeMember: async (viewer, id, subject) => await shares.removeMember(sv(viewer), at(id), subject),
        update: async (viewer, id, body, opts) => await shares.update(sv(viewer), at(id), body, opts),
        requestAccess: async (viewer, id) => await shares.requestAccess(sv(viewer), at(id)),
        dismiss: async (viewer, id, requestId) => await shares.dismiss(sv(viewer), at(id), requestId),
        transfer: async (viewer, id, input) => await shares.transfer(sv(viewer), at(id), input),
        accept: async (viewer, id, transferId) => await shares.accept(sv(viewer), at(id), transferId),
        decline: async (viewer, id, transferId) => await shares.decline(sv(viewer), at(id), transferId),
        cancel: async (viewer, id, transferId) => await shares.cancel(sv(viewer), at(id), transferId),
        lookup: async (viewer, name) => await shares.lookup(sv(viewer), name),
        sharedWithMe: async (viewer, opts) => await shares.sharedWithMe(sv(viewer), { service: SERVICE, ...(opts || {}) }),
        /** Expire members and transfers, then send queued events and notifications. */
        work: async ({ flush = true } = {}) => {
            let expired = 0;
            try { expired = await shares.expireMembers(); } catch (err) { log.warn('[Sharing] expiry sweep:', err.message); }
            let sent = 0;
            if (flush) { try { sent = await shares.flush(); } catch (err) { log.warn('[Sharing] deliveries:', err.message); } }
            return { expired, sent };
        },
    };
}

/** The uniform API's describe(ref): the sheet shows the post's title and link to its owner. */
function describeRef(db, config) {
    return async (ref) => {
        if (ref.service !== SERVICE || ref.kind !== KIND) return {};
        const zone = await db.maybe('SELECT id, project_id, name, env FROM zone_zones WHERE id = $1', [ref.id]);
        if (!zone) return {};
        return {
            title: `${zone.name} (${zone.env})`,
            link: `${String(config.baseUrl || '').replace(/\/+$/, '')}/p/${zone.project_id}#${zone.id}`,
            roles: ['viewer'],
            audiences: AUDIENCES,
            transferable: true,
        };
    };
}

module.exports = { createSharing, describeRef, shareViewer, refOf, AUDIENCES, TO_SDK, FROM_SDK, SERVICE, KIND };
