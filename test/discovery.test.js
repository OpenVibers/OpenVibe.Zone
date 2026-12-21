'use strict';
// Crawl artifacts (server/http/discovery.js): robots.txt keeps crawlers off sign-in, the API and people's projects; the
// sitemap lists the public pages only; llms.txt says what a zone is and where the S3 endpoint is; llms-full.txt lists
// every public page.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    try {
        await check('robots.txt keeps crawlers off sign-in, the API and projects, and names the sitemap', async () => {
            const r = await t.get('/robots.txt');
            assert.strictEqual(r.status, 200);
            for (const p of ['/auth/', '/api/', '/projects', '/p/']) assert.ok(r.text.includes(`Disallow: ${p}`), p);
            assert.match(r.text, /Sitemap: https:\/\/openvibe\.zone\/sitemap\.xml/);
        });

        await check('the sitemap lists the public pages and nothing of anyone\'s project', async () => {
            const r = await t.get('/sitemap.xml');
            assert.match(r.headers.get('content-type'), /xml/);
            for (const loc of ['/', '/docs', '/updates']) assert.ok(r.text.includes(`<loc>https://openvibe.zone${loc}</loc>`), loc);
            assert.doesNotMatch(r.text, /\/p\/|\/projects/);
        });

        await check('llms.txt says what a zone is and names the S3 endpoint', async () => {
            const r = await t.get('/llms.txt');
            assert.match(r.text, /^# OpenVibe\.Zone/m);
            assert.match(r.text, /https:\/\/s3\.openvibe\.media/);
            assert.match(r.text, /Using OpenVibe\.Zone/);
            // AGT-5: own pages at their Markdown twins, files as they are, ## Optional last.
            assert.match(r.text, /\(https?:\/\/[^)]*\/docs\.md\)/);
            assert.match(r.text, /\(https?:\/\/[^)]*\/index\.md\)/);
            assert.match(r.text, /\(https?:\/\/[^)]*\/sitemap\.xml\)/);
            assert.ok(r.text.includes('\n## Optional\n') && r.text.lastIndexOf('\n## ') === r.text.indexOf('\n## Optional\n'), 'Optional is last');
            assert.match(r.text, /## Command line/);
            assert.ok(r.text.includes(`curl -fsS "https://openvibe.zone/openapi.json" | jq '.paths | keys'`));
            assert.ok(r.text.includes(`curl -fsS "https://openvibe.zone/.well-known/agent.json" | jq '{name, api, openapi}'`));
            assert.ok(r.text.includes(`curl -fsS -H "Accept: text/markdown" "https://openvibe.zone/docs" | head -20`));
            assert.ok(r.text.indexOf('## Command line') < r.text.indexOf('## Optional\n'), 'command line comes before Optional');
        });

        await check('llms-full.txt lists every public page', async () => {
            const r = await t.get('/llms-full.txt');
            for (const s of ['OpenVibe.Zone home', 'Using OpenVibe.Zone', 'What shipped on OpenVibe.Zone']) assert.ok(r.text.includes(s), s);
            // SEO-33: the guide in full, as text (it was one line a page, 493 characters).
            assert.match(r.text, /The S3 endpoint/);
            assert.ok(r.text.length > 2000, `${r.text.length} characters`);
            assert.ok(!/<\/?(h1|h2|p|ul|li|code|section)\b[^>]*>/i.test(r.text), 'text, no markup');
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
