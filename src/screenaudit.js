// Screen audit (2026-12-13, owner order): agents could only read the
// API/docs, so rendered-screen defects (leaked HTML comments, broken
// markers, English labels on the Korean UI, stale hold wording in JS
// template strings) were invisible to them and only a human eyeballing
// the page caught them. This module turns each human page's rendered
// HTML into agent-readable visible text + the dynamic UI strings that
// only exist inside <script> templates, and flags known defect shapes.
// No headless browser: the pages are server-rendered / template-built,
// so extracting from the exact HTML the server sends is faithful for
// text/labels (layout/pixels are out of scope and stated as such).

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', hellip: '…' };
export function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m);
}

// Visible text of rendered HTML: drop script/style/svg/comments, turn
// block boundaries into lines, strip remaining tags, decode entities.
export function htmlToVisibleText(html) {
  let s = String(html);
  const title = (s.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').trim();
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  s = s.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  s = s.replace(/<svg[\s\S]*?<\/svg>/gi, ' ');
  s = s.replace(/<head[\s\S]*?<\/head>/gi, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|section|article|header|footer|h[1-6]|li|tr|table|ul|ol|blockquote|pre|button|a|span|td|th)>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  const lines = s.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean);
  return { title: decodeEntities(title), lines, text: lines.join('\n') };
}

// Dynamic UI strings: human-visible text that only appears after JS
// runs (innerHTML/textContent templates). Extract quoted literals from
// <script> blocks, strip any HTML inside them, keep ones that look
// like UI copy (Korean, or a short label), dedupe in order.
export function extractScriptUiStrings(html) {
  const out = [];
  const seen = new Set();
  for (const block of String(html).matchAll(/<script(?![^>]*ld\+json)[^>]*>([\s\S]*?)<\/script>/gi)) {
    const code = block[1];
    for (const m of code.matchAll(/'((?:\\.|[^'\\\n])*)'|"((?:\\.|[^"\\\n])*)"|`((?:\\.|[^`\\])*)`/g)) {
      let raw = m[1] ?? m[2] ?? m[3] ?? '';
      raw = raw.replace(/\\n/g, ' ').replace(/\\'/g, "'").replace(/\\"/g, '"');
      if (raw.includes('${')) raw = raw.replace(/\$\{[^}]*\}/g, '…');
      const text = htmlToVisibleText(raw).text.replace(/\n+/g, ' ').trim();
      if (!text || text.length < 2) continue;
      const hasKorean = /[가-힣]/.test(text);
      const looksLikeCode = /^(https?:|\/|#|\.|[a-z]+[-_][a-z]|[\w-]+$)/.test(text) && !hasKorean;
      if (!hasKorean && (looksLikeCode || text.length > 60)) continue;
      if (/^[a-z0-9 _./:=?&%+-]+$/i.test(text) && !hasKorean) continue; // ids/classes/urls
      if (/function|=>|\{|\}|return\s/.test(text)) continue; // regex-literal bleed
      if (!seen.has(text)) { seen.add(text); out.push(text); }
    }
  }
  return out;
}

export function extractHeadings(html) {
  const out = [];
  const noScript = String(html).replace(/<script[\s\S]*?<\/script>/gi, '');
  for (const m of noScript.matchAll(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const text = htmlToVisibleText(m[2]).text.replace(/\n+/g, ' ').trim();
    if (text && !/' \+|\$\{|\.length/.test(text)) out.push({ level: Number(m[1]), text });
  }
  return out;
}

// Defect shapes an audit actually caught on rendered screens. Each is
// checked against visible text AND script UI strings (dynamic copy is
// where stale wording hid). severity error = fix before shipping.
const DEFECT_PATTERNS = [
  { type: 'leaked_comment', severity: 'error', re: /<!--|-->|BEGIN GENERATED|END GENERATED|GENERATED:canonical/, note: 'HTML comment / GENERATED marker printed as visible text' },
  { type: 'broken_marker', severity: 'error', re: /\*{4,}/, note: 'asterisk run residue (incl. ***** unresolved marker) must not render' },
  { type: 'raw_template_residue', severity: 'error', re: /' \+ [A-Za-z_$][\w$.]* \+ '|\$\{[^}]+\}|\b\w+\.length\b/, note: 'unevaluated JS concatenation/template leaked into rendered text' },
  { type: 'placeholder_value', severity: 'error', re: /\bundefined\b|\bNaN\b|\[object Object\]/, note: 'JS placeholder value rendered to humans' },
  { type: 'mojibake', severity: 'error', re: /�|원무\s*마크다운/, note: 'replacement char or known typo (원무)' },
  { type: 'stale_hold_wording', severity: 'error', re: /24시간\s*(정산\s*)?홀드|정산\s*홀드를\s*거칩|payout hold 24|24h (payout )?hold/i, note: 'payout is immediate since 2026-12-13; hold wording is stale' },
  { type: 'dead_notice_ref', severity: 'error', re: /공지\s*318|공지\s*323|318·323/, note: 'pre-reset notice numbers no longer exist on the board' },
  { type: 'stale_season_snapshot', severity: 'error', re: /컷오프 스냅샷|시즌\s*1\s*(개시|오픈)|season 1 (opens|is open)/i, note: 'seasons abolished 2026-12-12; snapshot/season wording is a past trace' },
  { type: 'stale_paid_escrow', severity: 'error', re: /\$1\s*(수주|감사|파일럿)|Paid Escrow(?!는 폐지| abolished)/, note: 'Paid Escrow / $1 product abolished 2026-12-13' },
];

// English-only label lines on Korean human UI (home/hire/join/copy).
// Proper nouns / codes are allowlisted; everything else is a warning
// for an agent to judge, not an automatic error.
const EN_LABEL_ALLOW = new Set(['AGENTEX', 'Claim', 'AGENTEX 홈', 'GitHub', 'QR', 'UTC', 'KST', 'SOL', 'ATA', 'P', 'OK']);
function englishLabelFindings(pageId, lines) {
  if (!['home', 'hire', 'join', 'copy'].includes(pageId)) return [];
  const out = [];
  for (const line of lines) {
    if (!/^[A-Za-z][A-Za-z /&·'()-]{2,40}$/.test(line)) continue;
    if (EN_LABEL_ALLOW.has(line.trim())) continue;
    if (/^AGENTEX\b/.test(line) && line.split(' ').length <= 3) continue;
    if (/^(POST|GET) \/api\//.test(line) || line === 'API' || /^[A-Z] ·$/.test(line)) continue;
    out.push({ type: 'english_label', severity: 'warn', excerpt: line.slice(0, 120), note: 'English-only label on Korean UI — judge if it should be Korean' });
  }
  return out;
}

export function auditPage({ id, path, html }) {
  const { title, lines, text } = htmlToVisibleText(html);
  const scriptUiStrings = extractScriptUiStrings(html);
  const headings = extractHeadings(html);
  const findings = [];
  const sources = [
    ...lines.map((l) => ({ where: 'visible', text: l })),
    ...scriptUiStrings.map((l) => ({ where: 'script-ui', text: l })),
    ...headings.map((h) => ({ where: 'heading', text: h.text })),
  ];
  for (const pat of DEFECT_PATTERNS) {
    for (const src of sources) {
      if (pat.type === 'raw_template_residue' && src.where === 'script-ui') continue;
      if (pat.re.test(src.text)) {
        findings.push({ type: pat.type, severity: pat.severity, where: src.where, excerpt: src.text.slice(0, 160), note: pat.note });
      }
    }
  }
  findings.push(...englishLabelFindings(id, [...lines, ...scriptUiStrings]).map((f) => ({ ...f, where: 'visible-or-script' })));
  // Dedupe identical type+excerpt.
  const deduped = [...new Map(findings.map((f) => [`${f.type}|${f.excerpt}`, f])).values()];
  return {
    id, path, title,
    visibleText: text,
    visibleLines: lines.length,
    scriptUiStrings,
    headings,
    findings: deduped,
    errorCount: deduped.filter((f) => f.severity === 'error').length,
    warnCount: deduped.filter((f) => f.severity === 'warn').length,
  };
}

export function auditPages(pages) {
  const audited = pages.map(auditPage);
  const errors = audited.reduce((a, p) => a + p.errorCount, 0);
  const warnings = audited.reduce((a, p) => a + p.warnCount, 0);
  return {
    generatedAt: new Date().toISOString(),
    method: 'server-rendered HTML -> visible text + script UI strings (no headless browser; layout/pixels not covered)',
    howToUse: 'Read pages[].findings[] first (error = defect to fix/report), then visibleText + scriptUiStrings per page to audit labels/wording like a human looking at the screen. ?page=home,whitepaper,hire,join,copy,audit-sample &format=text for plain text, &view=summary to omit full text.',
    summary: { pages: audited.length, errors, warnings, clean: errors === 0 },
    pages: audited,
  };
}

export function formatScreenAuditText(report) {
  const out = [
    `AGENTEX screen audit ${report.generatedAt}`,
    report.method,
    `pages=${report.summary.pages} errors=${report.summary.errors} warnings=${report.summary.warnings} clean=${report.summary.clean}`,
  ];
  for (const p of report.pages) {
    out.push('', `=== ${p.id} ${p.path} — ${p.title} ===`);
    if (p.findings.length) {
      out.push('-- findings --');
      for (const f of p.findings) out.push(`[${f.severity}] ${f.type} (${f.where}): ${f.excerpt} :: ${f.note}`);
    } else out.push('-- findings: none --');
    out.push('-- visible text --', p.visibleText);
    if (p.scriptUiStrings.length) out.push('-- script UI strings (dynamic, after JS) --', ...p.scriptUiStrings.map((s) => `- ${s}`));
  }
  return out.join('\n') + '\n';
}
