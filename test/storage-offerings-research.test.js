'use strict';
/**
 * The storage and memory offerings shortlist (docs/storage-offerings-research.md, plan card 65) is research only.
 * Every entry names its owner, its deletion path, its limits and its gate, and says it is not built, offered or priced.
 * No price appears, and the server has no route or capability for any of it, so nothing on the list is switched on.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { check, done } = require('./helpers/boot');

const ROOT = path.join(__dirname, '..');
const DOC = path.join(ROOT, 'docs', 'storage-offerings-research.md');

function files(dir) {
    const out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) out.push(...files(p)); else out.push(p);
    }
    return out;
}

function entries(text) {
    const shortlist = text.split(/^## Shortlist\s*$/m)[1];
    assert.ok(shortlist, 'the document has a Shortlist section');
    const body = shortlist.split(/^## /m)[0];
    return body.split(/^### /m).slice(1).map((s) => ({ title: s.split('\n')[0].trim(), text: s }));
}

(async () => {
    const text = fs.existsSync(DOC) ? fs.readFileSync(DOC, 'utf8') : '';

    await check('the shortlist exists and has at least three entries', async () => {
        assert.ok(text, 'docs/storage-offerings-research.md exists');
        assert.ok(entries(text).length >= 3, 'three or more entries');
    });

    await check('every entry names its owner, deletion, limits and gate, and is research only', async () => {
        for (const e of entries(text)) {
            for (const field of ['What', 'Owner', 'Deletion', 'Limits', 'Gate']) {
                assert.match(e.text, new RegExp(`^- \\*\\*${field}:\\*\\* \\S`, 'm'), `${e.title}: ${field}`);
            }
            assert.match(e.text, /^- \*\*Status:\*\* research only\. Not built, not offered, not priced\.$/m, `${e.title}: status`);
        }
    });

    await check('every deletion goes through Media\'s one deletion path', async () => {
        for (const e of entries(text)) {
            const deletion = e.text.match(/^- \*\*Deletion:\*\* (.*(?:\n {2}.*)*)/m)[1];
            assert.match(deletion, /Media's one path/, `${e.title}: Media's one path`);
        }
    });

    await check('the memory connector belongs to the person who consented and keeps ordinary memory in AI', async () => {
        const memory = entries(text).find((e) => /memory/i.test(e.title));
        assert.ok(memory, 'a memory entry');
        assert.match(memory.text, /\*\*Owner:\*\* the person who said yes, never the project/);
        assert.match(memory.text, /Forget/);
        assert.match(memory.text, /test records only/);
        assert.match(memory.text, /OpenVibe\.AI keeps ordinary memory/);
    });

    await check('no price appears anywhere in the document', async () => {
        assert.ok(text);
        assert.doesNotMatch(text, /[$€£]\s*\d|\d\s*(?:USD|EUR|GBP|cents?)\b|\bper (?:GB|TB|month|request)\b/i);
    });

    await check('nothing is switched on: no collection or memory route or capability in the server', async () => {
        const hits = files(path.join(ROOT, 'server'))
            .filter((f) => /\/collections\b|\/memory\b|zone\.(?:collection|memory)\.|scratch|locked zone/i.test(fs.readFileSync(f, 'utf8')));
        assert.deepStrictEqual(hits.map((f) => path.relative(ROOT, f)), []);
    });

    await check('the README points operators to the shortlist', async () => {
        assert.match(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'), /\(docs\/storage-offerings-research\.md\)/);
    });

    done();
})();
