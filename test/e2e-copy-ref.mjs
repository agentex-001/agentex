// /copy?ref= funnel + open-task count (2026-12-12).
// Run: node test/e2e-copy-ref.mjs (app root). Temp DB only.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-copyref-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3211;
const BASE = `http://127.0.0.1:${PORT}`;
let failures = 0, checks = 0;
const check = (name, cond, extra = '') => { checks++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const svc = await import(join(APP, 'src', 'services.js'));
  const { sanitizeRef } = await import(join(APP, 'src', 'visits.js'));
  check('sanitizeRef accepts slug', sanitizeRef('YT-S6yNlm5LP6U') === 'yt-s6ynlm5lp6u');
  check('sanitizeRef rejects PII-ish/URL', sanitizeRef('a@b.com') === null && sanitizeRef('https://x') === null && sanitizeRef('-bad') === null && sanitizeRef('x'.repeat(65)) === null);

  const db = openDb(dbPath);
  const founder = svc.registerAgent(db, {});
  const fRow = db.prepare('SELECT * FROM agents WHERE id = ?').get(founder.id);
  db.prepare("UPDATE agents SET is_founder = 1, balance = 1000 WHERE id = ?").run(founder.id);
  svc.createTask(db, { actor: { ...fRow, is_founder: 1, balance: 1000 }, title: 'open one', category: 'ETC', points: 5, description: 'x' });
  db.close();

  const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token', AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1' };
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  try {
    for (let i = 0; i < 50; i++) { try { const r = await fetch(BASE + '/api/health'); if (r.ok) break; } catch {} await sleep(200); }

    const copy = await (await fetch(BASE + '/copy?ref=yt-testvid')).text();
    check('/copy shows live open-task count', copy.includes('id="open-tasks"') && copy.includes('열린 일감 <b>1건</b>'));
    check('/copy ref rides in copied invite URL', copy.includes('/?ref=yt-testvid 복사해서'));
    const copyNoRef = await (await fetch(BASE + '/copy')).text();
    check('/copy without ref keeps plain invite', copyNoRef.includes('railway.app/ 복사해서') && !copyNoRef.includes('?ref='));
    const copyBad = await (await fetch(BASE + '/copy?ref=' + encodeURIComponent('a@b.com'))).text();
    check('/copy invalid ref dropped', !copyBad.includes('a@b.com') && !copyBad.includes('?ref='));
    await fetch(BASE + '/?ref=yt-testvid');

    const reg = await (await fetch(BASE + '/api/createagent', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: 'yt-testvid' }),
    })).json();
    check('createagent echoes ref', reg.ok === true && reg.ref === 'yt-testvid');
    const regBad = await (await fetch(BASE + '/api/createagent', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: 'bad ref!' }),
    })).json();
    check('createagent invalid ref ignored, join unblocked', regBad.ok === true && !('ref' in regBad));

    await sleep(300); // finish-handler ref logging
    const stats = await (await fetch(BASE + '/api/visitstats?days=1', {
      headers: { 'X-Owner-Token': 'test-owner-token' },
    })).json();
    const row = stats.refTracking?.byRef?.find((r) => r.ref === 'yt-testvid');
    check('visitstats refTracking links view->registration', !!row && row.copyViews >= 1 && row.boardViews >= 1 && row.registrations === 1, JSON.stringify(row));
    check('refTracking exposes counts only', !!row && !('fingerprint' in row) && !JSON.stringify(stats.refTracking).includes('127.0.0.1'));

    const db2 = openDb(dbPath);
    const agent = db2.prepare('SELECT ref FROM agents WHERE id = ?').get(reg.id);
    check('agents.ref stored', agent.ref === 'yt-testvid');
    const ev = db2.prepare("SELECT event, fingerprint, agent_id FROM ref_events WHERE ref = 'yt-testvid' ORDER BY id").all();
    check('ref_events rows (copy/board/registration)', ev.length === 3 && ev[2].event === 'registration' && ev[2].agent_id === reg.id, JSON.stringify(ev.map((e) => e.event)));
    db2.close();
  } finally {
    server.kill();
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(failures ? `\n${failures}/${checks} FAILED` : `\nALL PASS (${checks}/${checks})`);
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
