'use strict';
/**
 * The first-caller trial of durable collections (docs/durable-collections-trial.md, plan card 65): one real app's needs
 * written down, and the revision-checked write Media would have to add. It is research: the gate is not called passed,
 * the check is Media's, in its one commit path, and Zone gains no copy, route or capability.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { check, done } = require('./helpers/boot');

const ROOT = path.join(__dirname, '..');
const DOC = path.join(ROOT, 'docs', 'durable-collections-trial.md');
const SHORTLIST = path.join(ROOT, 'docs', 'storage-offerings-research.md');

function section(text, title) {
    const parts = text.split(new RegExp(`^## ${title}\\s*$`, 'm'));
    assert.ok(parts[1], `a "${title}" section`);
    return parts[1].split(/^## /m)[0];
}

function files(dir) {
    const out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) out.push(...files(p)); else out.push(p);
    }
    return out;
}

(async () => {
    const text = fs.existsSync(DOC) ? fs.readFileSync(DOC, 'utf8') : '';

    await check('the trial names one real first caller and the state it keeps today', async () => {
        assert.ok(text, 'docs/durable-collections-trial.md exists');
        const caller = section(text, 'The first caller');
        assert.match(caller, /OpenVibe\.Examples, `examples\/event-subscriber\/subscriber\.js`/);
        assert.match(caller, /`createCursorStore`/);
        assert.match(caller, /- \*\*What breaks today:\*\*[^]*last rename\s+wins/);
    });

    await check('the needs cover records, owner, reads, writes, create, update, conflict, what is not needed and deletion', async () => {
        const needs = section(text, 'Its needs');
        for (const field of ['Records', 'Owner', 'Reads', 'Writes', 'Create', 'Update', 'On a conflict', 'Not needed', 'Deletion']) {
            assert.match(needs, new RegExp(`^- \\*\\*${field}:\\*\\* \\S`, 'm'), field);
        }
        assert.match(needs, /\*\*Owner:\*\* the project\.[^]*no person's data/);
        assert.match(needs, /never merge or compare them/, 'opaque cursors are never merged');
        assert.match(needs, /Media's one path/);
        assert.match(needs, /never touches the zone or any other object/);
    });

    await check('the trial says honestly that the gate is not passed, and why', async () => {
        const found = section(text, 'What the trial found');
        assert.match(found, /`PutObject` ignores `If-Match` and `If-None-Match`/);
        assert.match(found, /the gate is\s+not passed yet/);
        assert.match(found, /MD5 of the bytes, not a counter/);
    });

    await check('the write Media would add: create-only, replace-the-revision-read, refusals, at the commit under the lock', async () => {
        const write = section(text, 'The revision-checked write Media would have to add');
        const rules = write.match(/^\d+\. \*\*[^*]+\*\*/gm) || [];
        assert.ok(rules.length >= 8, 'eight or more numbered rules');
        assert.match(write, /`If-None-Match: \*` writes only if no live object has the key[^]*`412 PreconditionFailed` and nothing changes/);
        assert.match(write, /`If-Match: "<etag>"` writes only if[^]*`412 PreconditionFailed`; no live object answers `404 NoSuchKey`/);
        assert.match(write, /`501 NotImplemented`[^]*never ignored/);
        assert.match(write, /after the tenant's quota lock is\s+held, in the same transaction/);
        assert.match(write, /reads the previous object before\s+`checkQuota` takes that lock/);
        assert.match(write, /`PutObject`, `CompleteMultipartUpload` and the destination of\s+`CopyObject`/);
        assert.match(write, /\*\*Holds still win:\*\*/);
        assert.match(write, /`media\.s3\.precondition_failed`/);
        assert.match(write, /\*\*Zone changes nothing\.\*\* Zone keeps no copy of any record or revision/);
    });

    await check('the shortlist links the trial and still calls durable collections research only', async () => {
        const shortlist = fs.readFileSync(SHORTLIST, 'utf8');
        const entry = shortlist.split(/^### /m).find((s) => /^1\. Durable collections/.test(s));
        assert.ok(entry, 'the durable collections entry');
        assert.match(entry, /^- \*\*Trial:\*\* \[durable-collections-trial\.md\]\(durable-collections-trial\.md\)[^]*Not passed yet/m);
        assert.match(entry, /^- \*\*Status:\*\* research only\. Not built, not offered, not priced\.$/m);
        assert.match(section(shortlist, 'Next'), /\(durable-collections-trial\.md\)/);
    });

    await check('nothing is priced and nothing is switched on in Zone', async () => {
        assert.doesNotMatch(text, /[$€£]\s*\d|\d\s*(?:USD|EUR|GBP|cents?)\b|\bper (?:GB|TB|month|request)\b/i);
        const hits = files(path.join(ROOT, 'server'))
            .filter((f) => /if-none-match|\/collections\b|zone\.collection\.|cursors\//i.test(fs.readFileSync(f, 'utf8')));
        assert.deepStrictEqual(hits.map((f) => path.relative(ROOT, f)), []);
    });

    done();
})();
