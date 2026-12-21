'use strict';
/**
 * The crawler behind the security suites (roadmap WS-R task 5): lists every route of the booted
 * app (walking Express's router stack, so a route added later is crawled without anyone listing
 * it), fills route parameters with seeded values, and GETs each path as several people, reporting
 * any response whose body or headers carry a value that person must never see.
 * Not a test itself (no .test.js); used with test/helpers/boot.js.
 */

/** The path an Express 4 layer is mounted at ('' for app-level middleware), or null when it is a pattern. */
function mountPath(layer) {
    if (!layer.regexp || layer.regexp.fast_slash) return '';
    let src = layer.regexp.source.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/i, '').replace(/\/\?\(\?=\/\|\$\)$/i, '');
    let i = 0;
    src = src.replace(/\(\?:\(\[\^\\\/\]\+\?\)\)/g, () => `:${(layer.keys[i++] || {}).name || 'param'}`);
    src = src.replace(/\\\//g, '/').replace(/\\\./g, '.').replace(/\\-/g, '-');
    return /[\\^$()|[\]*+?]/.test(src) ? null : src;
}

/**
 * The share API's routes: the SDK's own published list (openvibe-sdk/share → shareOpenApi()). The share
 * router is a middleware behind a path test, not a router in the app's stack, so the walk cannot see it:
 * without this list the inventory misses every share route and the claim of complete coverage is false.
 * The list comes from the SDK, so it cannot drift from the routes the SDK serves.
 */
function shareRoutes() {
    let spec;
    try { spec = require('openvibe-sdk/share').shareOpenApi(); } catch { return []; }
    const out = [];
    for (const [path, item] of Object.entries((spec && spec.paths) || {})) {
        const methods = Object.keys(item || {}).filter((m) => ['get', 'post', 'put', 'patch', 'delete'].includes(m));
        if (methods.length) out.push({ path: path.replace(/\{(\w+)\}/g, ':$1'), methods });
    }
    return out;
}

/** Every route of the booted app (captured from createApp) and the SDK's share routes: [{ path, methods }]. */
function listRoutes(app) {
    if (!app || !app._router) throw new Error('no Express app');
    const out = [];
    const walk = (stack, prefix) => {
        for (const layer of stack) {
            if (layer.route) {
                const methods = Object.keys(layer.route.methods).filter((m) => layer.route.methods[m]);
                for (const p of [].concat(layer.route.path)) if (typeof p === 'string') out.push({ path: prefix + p, methods });
            } else if (layer.handle && Array.isArray(layer.handle.stack)) {
                const mp = mountPath(layer);
                if (mp !== null) walk(layer.handle.stack, prefix + mp);
            } else {
                const mp = mountPath(layer);
                if (mp) out.push({ path: prefix + mp, methods: ['_all'] });
            }
        }
    };
    walk(app._router.stack, '');
    // The mounted sharing router is not in the stack: the SDK's published list is the other half of the
    // inventory, and without it the totals below would only ever prove the inventory against itself.
    for (const r of shareRoutes()) out.push(r);
    const seen = new Set();
    return out.filter((r) => { const k = `${r.methods.join(',')} ${r.path}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** Concrete paths for a template: candidate i of every parameter, for each i (no cross product). */
function expand(template, values) {
    const names = [];
    const t = `/${template.replace(/^\/+/, '')}`.replace(/\*/g, 'x').replace(/:([A-Za-z0-9_]+)\??(\([^)]*\))?/g, (m, n) => { names.push(n); return `:${n}`; });
    if (!names.length) return [t];
    const lists = names.map((n) => values(n));
    const width = Math.max(...lists.map((l) => l.length));
    const paths = new Set();
    for (let i = 0; i < width; i++) {
        let j = 0;
        paths.add(t.replace(/:([A-Za-z0-9_]+)/g, () => { const l = lists[j++]; return encodeURIComponent(String(l[Math.min(i, l.length - 1)])); }));
    }
    return [...paths];
}

/** Every GET path: each GET route expanded, also with `query` appended, plus `extra`. */
function getPaths(app, values, { query = '', extra = [] } = {}) {
    const paths = new Set();
    for (const r of listRoutes(app)) {
        if (!r.methods.includes('get') && !r.methods.includes('_all')) continue;
        for (const p of expand(r.path, values)) {
            paths.add(p);
            if (query && !p.includes('?')) paths.add(`${p}?${query}`);
        }
    }
    for (const p of extra) paths.add(p);
    return [...paths];
}

/** Which of `needles` ({ label: value }) a response carries: [{ label, where }]. */
function leaks(res, needles) {
    const found = [];
    const headerText = [...(res.headers && typeof res.headers.entries === 'function' ? res.headers.entries() : Object.entries(res.headers || {}))].map(([k, v]) => `${k}: ${v}`).join('\n');
    for (const [label, value] of Object.entries(needles)) {
        if (!value) continue;
        if (res.text && res.text.includes(value)) found.push({ label, where: 'body' });
        if (headerText.includes(value)) found.push({ label, where: 'headers' });
    }
    return found;
}

/** A fresh client address per request (TRUST_PROXY is on in tests): the per-address rate limits are not what is being read. */
let seq = 0;
function nextAddress() { seq++; return `10.${(seq >> 16) & 255}.${(seq >> 8) & 255}.${seq & 255}`; }

/**
 * The number of requests this repo's crawl asks at a time. The GET crawl asks GET_CONCURRENCY
 * requests at a time (one person at a time), and the write half asks WRITE_CONCURRENCY broken
 * bodies at a time. Both numbers are this repo's own measurement - the PR body of the change that
 * added this file carries the measurement behind them - and test/security-crawl-concurrency.test.js
 * measures the requests really in flight against them, so the claim cannot drift from the code again.
 */
const GET_CONCURRENCY = 6;
const WRITE_CONCURRENCY = 24;

/**
 * GET every path as every person ({ who: user | token | null }) through t.get (a user object signs
 * in with the session cookie, a string is a bearer token). `needlesFor(who)` names what that person
 * must never see. Resolves { found, answered, statuses }.
 */
async function crawl(t, paths, people, needlesFor, { concurrency = GET_CONCURRENCY, headers = {} } = {}) {
    const found = [];
    const statuses = {};
    let answered = 0;
    let asked = 0;
    const missed = [];
    for (const [who, as] of Object.entries(people)) {
        const needles = needlesFor(who);
        const queue = [...paths];
        await Promise.all(Array.from({ length: concurrency }, async () => {
            while (queue.length) {
                const p = queue.shift();
                asked++;
                let r;
                try { r = await t.get(p, { ...(as ? { as } : {}), headers: { ...headers, 'x-forwarded-for': nextAddress() } }); } catch (e) { r = { status: 0, text: '', headers: {} }; missed.push(who + ' GET ' + p); }
                if (r.status) answered++;
                const cls = r.status ? `${String(r.status)[0]}xx` : 'none';
                statuses[cls] = (statuses[cls] || 0) + 1;
                for (const l of leaks(r, needles)) found.push(`${who}: GET ${p} → ${r.status} carries ${l.label} in its ${l.where}`);
            }
        }));
    }
    return { found, answered, asked, missed, statuses };
}

/** Every write route of the app with its parameters filled: [{ method, path }], one per route and path. */
function writePaths(app, values, { extra = [] } = {}) {
    const out = [];
    for (const route of listRoutes(app)) {
        for (const method of route.methods.filter((m) => ['post', 'put', 'patch', 'delete'].includes(m))) {
            for (const p of expand(route.path, values)) out.push({ method, path: p });
        }
    }
    for (const e of extra) out.push(typeof e === 'string' ? { method: 'post', path: e } : e);
    return out;
}

/**
 * Every write route with a broken body, as every person: the same matrix as the crawl (every write route
 * and path, every person, one address per request) and the same counted requests. The write half was the
 * other way the file reached a secret. A request that never reached the app is counted as asked but not as
 * answered, and the test says every one of them must have been answered.
 */
const BROKEN = '{"broken": ';
/** A body the route itself has to answer: the broken body is what the parser refuses, this one the handler sees. */
const WELL_FORMED = JSON.stringify({ title: 'x', body: 'x', visibility: 'public' });
/** The answers of a write that was turned away instead of the route doing its work: the shared share
 *  router refuses a cookie-authenticated write that carries neither the browser's same-site marker nor
 *  x-requested-with (`share.csrf` - a guard mounted in front of the routes), and a service refuses a signed-in
 *  write that does not come from this site (`request.cross_site` - the route's own cross-site check). */
const GUARD_CODES = ['share.csrf', 'request.cross_site'];
async function crawlWrites(t, app, values, people, needles, { concurrency = WRITE_CONCURRENCY, body = BROKEN, bodies = null, origin = null, extra = [], boundaryCodes = [] } = {}) {
    if (!origin) throw new Error('crawlWrites needs the app origin (config.baseUrl): a write without it is not the request a browser makes');
    // The bodies are the cases: the parser's refusal and the handler's own answer are two, and the matrix
    // counts them apart, so a crawl that asked one body only was never the matrix it claimed to be.
    const list = Array.isArray(bodies) && bodies.length ? bodies : [body];
    const tasks = [];
    for (const { method, path: p } of writePaths(app, values, { extra })) {
        for (const [who, as] of Object.entries(people)) {
            for (let bi = 0; bi < list.length; bi++) tasks.push({ who, as, method, path: p, body: list[bi], bi });
        }
    }
    const found = [];
    const statuses = {};
    const codes = {};
    const guarded = [];
    const boundary = [];
    // The cases, counted apart, and the routes inside each of them: a route that was never reached by its own
    // handler is named here, so the claim of coverage can say which routes it does not have.
    const cases = list.map((b) => ({ body: b, expected: 0, answered: 0, own: 0, guarded: 0, boundary: 0, codes: {}, routes: {} }));
    let answered = 0;
    let asked = 0;
    const missed = [];
    const queue = [...tasks];
    await Promise.all(Array.from({ length: concurrency }, async () => {
        while (queue.length) {
            const task = queue.shift();
            asked++;
            let r;
            try { r = await t.get(task.path, { method: task.method.toUpperCase(), ...(task.as ? { as: task.as } : {}), body: task.body, headers: { 'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin', 'x-forwarded-for': nextAddress() } }); } catch (e) { r = { status: 0, text: '', headers: {} }; missed.push(task.who + ' ' + task.method + ' ' + task.path); }
            if (r.status) answered++;
            const cls = r.status ? String(r.status)[0] + 'xx' : 'none';
            statuses[cls] = (statuses[cls] || 0) + 1;
            // Which handler answered: the code the answer carries, and the guard's own answer by name.
            const code = codeOf(r);
            if (code) codes[code] = (codes[code] || 0) + 1;
            // What kind of answer this was: the route's own answer, a first-party guard in front of it, or the
            // app's own boundary refusal (a named code, or an answer with no code that is not a success - a page
            // that answers a sign-in form). A request turned away before the handler is boundary coverage: it
            // reached the app, but not the route, so it cannot count as the route's answer.
            const kind = GUARD_CODES.includes(code) ? 'guarded'
                : (boundaryCodes.includes(code) || (!code && !(r.status >= 200 && r.status < 300)) ? 'boundary' : 'own');
            if (kind === 'guarded') guarded.push(task.who + ' ' + task.method + ' ' + task.path);
            if (kind === 'boundary') boundary.push(task.who + ' ' + task.method + ' ' + task.path + (code ? ' ' + code : ''));
            // The case and the route it belongs to: the matrix is counted by what each answer was.
            const rec = cases[task.bi];
            rec.expected++;
            if (r.status) rec.answered++;
            rec[kind]++;
            if (code) rec.codes[code] = (rec.codes[code] || 0) + 1;
            const key = task.method.toUpperCase() + ' ' + task.path;
            const route = rec.routes[key] || (rec.routes[key] = { own: 0, codes: {}, actors: {}, statuses: {} });
            if (kind === 'own') route.own++;
            if (code) route.codes[code] = (route.codes[code] || 0) + 1;
            route.statuses[r.status] = (route.statuses[r.status] || 0) + 1;
            // The person who asked: the outcome belongs to a method, a path, an actor and a body case.
            const actor = route.actors[task.who] || (route.actors[task.who] = { own: 0, codes: {} });
            if (kind === 'own') actor.own++;
            if (code) actor.codes[code] = (actor.codes[code] || 0) + 1;
            for (const l of leaks(r, needles)) found.push(task.who + ': ' + task.method + ' ' + task.path + ' to ' + r.status + ' carries ' + l.label + ' in its ' + l.where);
        }
    }));
    return { found, answered, asked, missed, expected: tasks.length, statuses, codes, guarded, boundary, cases };
}
/** The code an answer carries in its JSON body, when it has one ('' otherwise). */
function codeOf(r) {
    const text = r && typeof r.text === 'string' ? r.text : '';
    if (!text || text[0] !== '{') return '';
    try { const b = JSON.parse(text); return b && typeof b.code === 'string' ? b.code : ''; } catch { return ''; }
}
module.exports = { GET_CONCURRENCY, WRITE_CONCURRENCY, writePaths, crawlWrites, listRoutes, expand, getPaths, leaks, crawl, nextAddress, BROKEN, WELL_FORMED, GUARD_CODES, shareRoutes};
