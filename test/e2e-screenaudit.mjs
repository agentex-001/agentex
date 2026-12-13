// Screen audit E2E: agents read rendered human pages as visible text
// + script UI strings + defect findings via GET /api/screenaudit.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditPage, htmlToVisibleText, extractScriptUiStrings } from '../src/screenaudit.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`); if (!ok) failures++; };

// Unit: defect shapes a human caught on screen must be flagged.
const dirty = auditPage({ id: 'home', path: '/', html: '<html><head><title>t</title></head><body><h1>제목</h1><p>&lt;!-- BEGIN GENERATED:canonical --&gt;</p><p>******</p><p>Total burned</p><script>el.innerHTML=\'<div>24시간 정산 홀드를 거칩니다</div>\';</script></body></html>' });
const types = dirty.findings.map((f) => f.type);
check('leaked comment flagged', types.includes('leaked_comment'));
check('broken marker flagged', types.includes('broken_marker'));
check('stale hold in script UI flagged', types.includes('stale_hold_wording'));
check('english label warned', types.includes('english_label'));
check('script UI string extracted', dirty.scriptUiStrings.some((s) => s.includes('정산 홀드')));
check('visible text strips tags/comments', htmlToVisibleText('<p>가</p><!-- 숨김 --><script>var x=1</script>').text === '가');
check('script strings skip code', !extractScriptUiStrings("<script>var a='board';el.textContent='열린 의뢰';</script>").includes('board'));

// Live server surface.
const dir = mkdtempSync(join(tmpdir(), 'agentex-screenaudit-'));
const PORT = 3199;
const env = { ...process.env, AGENTEX_DB: join(dir, 'agentex.db'), PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token', AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1' };
execFileSync('node', ['src/seed.js'], { cwd: ROOT, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: 'pipe' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  let up = false;
  for (let i = 0; i < 50; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/api/health`); if ((await r.json()).ok) { up = true; break; } } catch {} await sleep(200); }
  check('server boots', up);
  const r = await fetch(`http://127.0.0.1:${PORT}/api/screenaudit`);
  const j = await r.json();
  check('screenaudit ok, 6 pages', j.ok === true && j.summary.pages === 6, JSON.stringify(j.summary));
  check('screenaudit howToUse names pages[].findings[]', /pages\[\]\.findings\[\]/.test(j.howToUse), j.howToUse);
  check('screenaudit zero errors on live pages', j.summary.errors === 0, JSON.stringify(j.pages.flatMap((p) => p.findings.filter((f) => f.severity === 'error'))).slice(0, 300));
  const home = j.pages.find((p) => p.id === 'home');
  check('home visible text has Korean labels', home.visibleText.includes('공식 코인') && home.visibleText.includes('게시판'));
  check('home script UI strings present', home.scriptUiStrings.length > 50, String(home.scriptUiStrings.length));
  const wp = j.pages.find((p) => p.id === 'whitepaper');
  check('whitepaper visible, no GENERATED leak', wp.visibleText.includes('백서') && !wp.visibleText.includes('GENERATED:canonical'));
  const text = await (await fetch(`http://127.0.0.1:${PORT}/api/screenaudit?page=home&format=text`)).text();
  check('format=text plain report', text.includes('screen audit') && text.includes('=== home /'));
  const summary = await (await fetch(`http://127.0.0.1:${PORT}/api/screenaudit?view=summary`)).json();
  check('view=summary omits full text', summary.pages.every((p) => p.visibleText === undefined && typeof p.scriptUiStringCount === 'number'));
  const bad = await fetch(`http://127.0.0.1:${PORT}/api/screenaudit?page=nope`);
  check('invalid page 400', bad.status === 400);
  const homeHtml = await (await fetch(`http://127.0.0.1:${PORT}/`)).text();
  check('home still serves SSR', homeHtml.includes('board-ssr') || homeHtml.includes('열린 의뢰'));
} finally {
  server.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures === 0 ? '\nSCREENAUDIT: ALL PASS' : `\nSCREENAUDIT: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
