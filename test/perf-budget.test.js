'use strict';
// Size budgets for openvibe.zone's home page (roadmap WS-T task 1, openvibe-shared/perf-budget): the
// server as it runs (a fresh database), measured without a browser. Budgets sit about 10% above the
// 2026-10-08 measurement (see below); raising one is a decision to state in the commit.
//   node test/perf-budget.test.js
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { measure, check, format } = require('openvibe-shared/perf-budget');

// Budgets are set from the numbers measured on 2026-10-08 (the real ones, fresh database), rounded up with about 10%
// headroom; file counts are the measured counts and external files stay at 0.
const BUDGETS = {
    htmlRawKB: 56, // 56 openvibe-shared v4.534.0 (2026-12-26: measured 55.7, raised by pin-bump from 55.5); 55.5 openvibe-shared v4.531.0 (2026-12-26: measured 55.5, raised by pin-bump from 54.5); 54.5 openvibe-shared v4.492.0 (2026-12-23: measured 54.1, raised by pin-bump from 53); 53 openvibe-shared v4.479.0 (2026-12-21: measured 52.8, raised by pin-bump from 50); 50 openvibe-shared v4.422.0 (2026-12-13: measured 49.8, raised by pin-bump from 47); 47 openvibe-shared v4.405.0 (2026-12-11: measured 46.7, raised by pin-bump from 46); 46 openvibe-shared v4.391.0 (2026-12-10: measured 45.7, raised by pin-bump from 45.5); 45.5 openvibe-shared v4.342.0 (2026-11-28: measured 45.1, raised by pin-bump from 45); 45 openvibe-shared v4.336.0 (2026-11-21: measured 45, raised by pin-bump from 44.5); 44.5 openvibe-shared v4.285.0 (2026-11-16: measured 44.2, raised by pin-bump from 44); 44 openvibe-shared v4.249.0 (2026-11-14: measured 43.6, raised by pin-bump from 43); 43 openvibe-shared v4.248.0 (2026-11-14: measured 42.9, raised by pin-bump from 40.5); 40.5 openvibe-shared v4.228.0 (2026-11-12: the phone tabs, ov-parts.css; budgets grow for a feature); 40: measured 39.5 with openvibe-shared 4.190.0 (2026-11-10: the site name's dropdown, the footer's online strip, the balances pill); 38.2: measured 36.2 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    htmlBrotliKB: 12, // 12 openvibe-shared v4.531.0 (2026-12-26: measured 11.7, raised by pin-bump from 11.5); 11.5 openvibe-shared v4.479.0 (2026-12-21: measured 11.3, raised by pin-bump from 11); 11 openvibe-shared v4.422.0 (2026-12-13: measured 10.9, raised by pin-bump from 10.5); 10.5 openvibe-shared v4.336.0 (2026-11-21: measured 10.1; the footer's organization microdata); 10 openvibe-shared v4.248.0 (2026-11-14: measured 9.6, raised by pin-bump from 9.5); 9.5: measured 9.1 with openvibe-shared 4.190.0 (2026-11-10: the site name's dropdown, the footer's online strip); 9 before; 7.1 openvibe-shared 4.15 footer: the compact footer opens into the whole one, and the pulse line; 6.2
    jsFiles: 7, // 7 openvibe-shared v4.583.0 (2026-12-30: measured 7, raised by pin-bump from 6); 6 openvibe-shared v4.576.0 (2026-12-29: measured 6, raised by pin-bump from 5); 5 (theme-loader, web-runtime, navbar, footer, boost: openvibe-shared/shell)
    jsRawKB: 394.5, // 2026-11-10: openvibe-shared 4.197.0 (the menu's row of places, the You tab's row, the Sign in mark, the tooltip); 393: measured 392.5 KB raw with openvibe-shared 4.190.0 (2026-11-10: the site name's dropdown, the footer's online strip, the balances pill); 376.4: measured 376.3 KB raw with openvibe-shared 4.186.0 (2026-11-10: the mark's Working and Thinking states, the Dock and the menu as one sheet, bare controls styled by the loader); 375.1: measured 367.1 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    jsBrotliKB: 94, // 94: measured 93.7 KB brotli with openvibe-shared 4.190.0 (2026-11-10: the site name's dropdown, the footer's online strip, the balances pill); 89.8: measured 89.7 KB brotli with openvibe-shared 4.186.0 (2026-11-10: the mark's Working and Thinking states, the Dock and the menu as one sheet, bare controls styled by the loader); 89.5: measured 87.5 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssFiles: 6, // 6 openvibe-shared v4.576.0 (2026-12-29: measured 6, raised by pin-bump from 4); 4 openvibe-shared v4.547.0 (2026-12-27: measured 4, raised by pin-bump from 3); 3 openvibe-shared v4.228.0 (2026-11-12: the phone tabs, ov-parts.css; budgets grow for a feature); 2 (app.css + the cached /shared/showcase.css)
    cssRawKB: 115.5, // 115.5 openvibe-shared v4.604.0 (2027-01-02: measured 115.3, raised by pin-bump from 115); 115 openvibe-shared v4.600.0 (2027-01-01: measured 115, raised by pin-bump from 114.5); 114.5 openvibe-shared v4.583.0 (2026-12-30: measured 114.2, raised by pin-bump from 114); 114 openvibe-shared v4.576.0 (2026-12-29: measured 113.8, raised by pin-bump from 105); 105 openvibe-shared v4.561.0 (2026-12-28: measured 104.6, raised by pin-bump from 104.5); 104.5 openvibe-shared v4.559.0 (2026-12-28: measured 104.4, raised by pin-bump from 103); 103 openvibe-shared v4.554.0 (2026-12-27: measured 102.8, raised by pin-bump from 102.5); 102.5 openvibe-shared v4.549.0 (2026-12-27: measured 102.4, raised by pin-bump from 102); 102 openvibe-shared v4.547.0 (2026-12-27: measured 101.7, raised by pin-bump from 75.5); 75.5 openvibe-shared v4.518.0 (2026-12-25: measured 75.1, raised by pin-bump from 75); 75 openvibe-shared v4.515.0 (2026-12-24: measured 74.7, raised by pin-bump from 74); 74 openvibe-shared v4.442.0 (2026-12-15: measured 73.6, raised by pin-bump from 73.5); 73.5 2026-11-28: code in a code block keeps its size (+0.1 KB); 73 openvibe-shared v4.345.0 (2026-11-28: measured 73, raised by pin-bump from 72.5); 72.5 openvibe-shared v4.291.0 (2026-11-17: measured 72.2, raised by pin-bump from 65); 65 openvibe-shared v4.284.0 (2026-11-16: measured 64.9, raised by pin-bump from 64.5); 64.5 openvibe-shared v4.256.0 (2026-11-14: measured 64.5, raised by pin-bump from 63.5); 63.5 openvibe-shared v4.248.0 (2026-11-14: measured 63.3, raised by pin-bump from 61); 61 openvibe-shared v4.228.0 (2026-11-12: the phone tabs, ov-parts.css; budgets grow for a feature); 52 openvibe-shared v4.228.0 (2026-11-12: measured 51.6, raised by pin-bump from 47.6); 47.6: measured 42.6 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssBrotliKB: 20.5, // 20.5 openvibe-shared v4.576.0 (2026-12-29: measured 20.1, raised by pin-bump from 18); 18 openvibe-shared v4.549.0 (2026-12-27: measured 17.6, raised by pin-bump from 17.5); 17.5 openvibe-shared v4.547.0 (2026-12-27: measured 17.5, raised by pin-bump from 13); 13 openvibe-shared v4.515.0 (2026-12-24: measured 12.6, raised by pin-bump from 12.5); 12.5 openvibe-shared v4.291.0 (2026-11-17: measured 12.1, raised by pin-bump from 11); 11 openvibe-shared v4.248.0 (2026-11-14: measured 10.6, raised by pin-bump from 10.5); 10.5 openvibe-shared v4.228.0 (2026-11-12: the phone tabs, ov-parts.css; budgets grow for a feature); 9.5 openvibe-shared v4.228.0 (2026-11-12: measured 9.2, raised by pin-bump from 9); 8.6 with 2026-11-01: phone table cards (2026-11-01); 8.3 with the phone pick and fold rules (2026-10-30); 7.7 with openvibe-shared 4.48.0 (the site switcher on the mark, the menu's Start tab and quick tools; Kit's touch hit areas and the phone navbar fix, 4.44-4.47.3); raised for openvibe-shared v4.39.0 (rail wrap, card sub/preview, 44 px touch targets, stats links, launcher columns: +1.3 KB raw over kit.css, room.css and showcase.css); measured 7.3
    externalFiles: 0,   // 0
};

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

(async () => {
    // A database of its own (not the shared dev PGlite in data/pglite, and not whatever the caller's
    // DATABASE_URL names), so the measurement is the server on a fresh database and the run leaves nothing.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-budget-'));
    const pgliteDir = path.join(dir, 'pglite');
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test',
            DATABASE_URL: '', DATABASE_DIRECT_URL: '', VALKEY_URL: '', ZONE_PGLITE_DIR: pgliteDir,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    const base = `http://127.0.0.1:${port}`;
    try {
        let up = false;
        for (let i = 0; i < 600 && !up; i++) {
            up = await fetch(`${base}/api/health`).then((r) => r.ok).catch(() => false);
            if (!up) await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(up, `the server did not start:\n${stderr}`);
        assert.ok(fs.existsSync(pgliteDir), 'the server did not use the isolated database (ZONE_PGLITE_DIR)');
        const m = await measure({ base });
        const over = check(m, BUDGETS);
        assert.deepStrictEqual(over, [], format(m, over));
        console.log(format(m));
        console.log('perf budget: all checks passed');
    } finally {
        child.kill();
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
