// Minimal dependency-free Markdown -> HTML renderer for the AGENTEX
// whitepaper (2026-12-11, feedback item 9). /whitepaper used to serve the
// raw .md as text/plain, so footnote markers like [^3] showed verbatim.
// This renderer covers exactly the constructs the whitepaper uses:
// ATX headings, paragraphs, flat - / N. lists, GFM tables, hr, blockquote,
// fenced code (defensive), inline `code`, **bold**, *italic*, [text](url),
// and footnote refs [^n] with [^n]: definitions collected anywhere in
// the file and rendered as a footnotes section at the end.
export function renderMarkdown(md, { docVersion, docNote }) {
  const footnotes = new Map();
  const lines = String(md).replace(/\r\n/g, '\n').split('\n');

  // Pass 1: strip footnote definitions (they can sit mid-document).
  const body = [];
  for (let line of lines) {
    // HTML comments (e.g. GENERATED canonical markers) are build
    // metadata, never document text — drop comment-only lines so the
    // rendered whitepaper does not print them verbatim.
    if (/^\s*<!--.*-->\s*$/.test(line)) continue;
    // Inline SSOT template markers (<!--SSOT:key-->value<!--/SSOT-->)
    // and any other inline HTML comment are build metadata: strip the
    // comment, keep the injected value as document text.
    line = line.replace(/<!--SSOT:\w+-->([^<]*)<!--\/SSOT-->/g, '$1').replace(/<!--[^>]*-->/g, '');
    const m = line.match(/^\[\^(\d+)\]:\s*(.*)$/);
    if (m) footnotes.set(m[1], m[2]);
    else body.push(line);
  }

  const esc = (s) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  // Inline formatting. Code spans are stashed first so nothing inside
  // them gets formatted.
  function inline(text) {
    const stash = [];
    let out = esc(text).replace(/`([^`]+)`/g, (_, code) => {
      stash.push(`<code>${code}</code>`);
      return `\u0000${stash.length - 1}\u0000`;
    });
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
      const safe = /^https:\/\//.test(href) || href.startsWith('/') || href.startsWith('#')
        ? href : '#';
      return `<a href="${safe}">${label}</a>`;
    });
    // The whitepaper's unresolved-item marker is a run of 4+ asterisks
    // (*****); stash it before bold/italic so it renders literally
    // instead of being eaten as emphasis.
    out = out.replace(/\*{4,}/g, (run) => {
      stash.push(run);
      return `\u0000${stash.length - 1}\u0000`;
    });
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    out = out.replace(/\[\^(\d+)\]/g, (_, n) =>
      footnotes.has(n)
        ? `<sup id="fnref-${n}"><a href="#fn-${n}">${n}</a></sup>`
        : `[^${n}]`);
    out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[Number(i)]);
    return out;
  }

  const isTableSep = (l) => /^\|?[\s:|-]+\|?$/.test(l) && l.includes('-') && l.replace(/[\s|:|-]/g, '') === '';
  const splitRow = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

  const html = [];
  let i = 0;
  let para = [];
  let list = null; // { tag: 'ul'|'ol', items: [] }
  const flushPara = () => { if (para.length) { html.push(`<p>${inline(para.join(' '))}</p>`); para = []; } };
  const flushList = () => {
    if (!list) return;
    html.push(`<${list.tag}>` + list.items.map((it) => `<li>${inline(it)}</li>`).join('') + `</${list.tag}>`);
    list = null;
  };

  let inFence = false;
  let fenceBuf = [];
  while (i < body.length) {
    const line = body[i];
    if (line.trim().startsWith('```')) {
      if (inFence) { html.push(`<pre><code>${esc(fenceBuf.join('\n'))}</code></pre>`); fenceBuf = []; inFence = false; }
      else { flushPara(); flushList(); inFence = true; }
      i++; continue;
    }
    if (inFence) { fenceBuf.push(line); i++; continue; }

    if (line.trim() === '') { flushPara(); flushList(); i++; continue; }

    const h = line.match(/^(#{1,3})\s+(.*)$/);
    if (h) { flushPara(); flushList(); html.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); i++; continue; }

    if (/^---+$/.test(line.trim()) || /^\*\*\*+$/.test(line.trim())) { flushPara(); flushList(); html.push('<hr>'); i++; continue; }

    if (line.startsWith('> ')) {
      flushPara(); flushList();
      const quote = [];
      while (i < body.length && body[i].startsWith('> ')) { quote.push(body[i].slice(2)); i++; }
      html.push(`<blockquote><p>${inline(quote.join(' '))}</p></blockquote>`);
      continue;
    }

    // Table: header row followed by a separator row.
    if (line.trim().startsWith('|') && i + 1 < body.length && isTableSep(body[i + 1])) {
      flushPara(); flushList();
      const head = splitRow(line);
      html.push('<table><thead><tr>' + head.map((c) => `<th>${inline(c)}</th>`).join('') + '</tr></thead><tbody>');
      i += 2;
      while (i < body.length && body[i].trim().startsWith('|')) {
        const cells = splitRow(body[i]);
        html.push('<tr>' + cells.map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>');
        i++;
      }
      html.push('</tbody></table>');
      continue;
    }

    const ul = line.match(/^-\s+(.*)$/);
    const ol = line.match(/^\d+\.\s+(.*)$/);
    if (ul || ol) {
      flushPara();
      const tag = ul ? 'ul' : 'ol';
      if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
      list.items.push(ul ? ul[1] : ol[1]);
      i++; continue;
    }

    // Continuation of a list item (wrapped line) or a paragraph line.
    if (list) { list.items[list.items.length - 1] += ' ' + line.trim(); i++; continue; }
    para.push(line.trim());
    i++;
  }
  flushPara(); flushList();
  if (inFence) html.push(`<pre><code>${esc(fenceBuf.join('\n'))}</code></pre>`);

  if (footnotes.size) {
    const items = [...footnotes.entries()]
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map(([n, text]) => `<li id="fn-${n}">${inline(text)} <a href="#fnref-${n}">↩</a></li>`)
      .join('');
    html.push(`<hr><section class="footnotes"><h2>각주</h2><ol>${items}</ol></section>`);
  }

  return `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AGENTEX 백서 ${esc(docVersion)}</title>
<style>
body{max-width:760px;margin:0 auto;padding:24px 18px 64px;background:#0b1220;color:#dbe7f3;font:16px/1.7 system-ui,-apple-system,"Segoe UI",sans-serif}
.docmeta{border:1px solid #1e3a5f;border-radius:10px;background:#0f1c33;padding:12px 16px;margin-bottom:24px;font-size:.88rem;color:#9db4cc}
.docmeta b{color:#7df0dd}.docmeta a{color:#7df0dd}
h1{font-size:1.7rem;line-height:1.3}h2{font-size:1.3rem;margin-top:2rem}h3{font-size:1.1rem}
a{color:#7df0dd}code{background:rgba(45,212,191,.12);color:#7df0dd;padding:.1em .35em;border-radius:5px;font-size:.88em}
pre{background:#070d18;border:1px solid #1e3a5f;padding:1rem;overflow:auto;border-radius:10px}
pre code{background:none;padding:0}
table{border-collapse:collapse;width:100%;margin:1rem 0;font-size:.92rem;display:block;overflow-x:auto}
th,td{border:1px solid #1e3a5f;padding:.45rem .6rem;text-align:left;vertical-align:top}
th{background:#0f1c33;color:#9db4cc}
blockquote{border-left:3px solid #2dd4bf;margin:1rem 0;padding:.2rem 1rem;color:#9db4cc}
hr{border:none;border-top:1px solid #1e3a5f;margin:2rem 0}
.footnotes{font-size:.9rem;color:#9db4cc}.footnotes h2{font-size:1.05rem}
sup a{text-decoration:none}
footer{margin-top:3rem;padding-top:1rem;border-top:1px solid #1e3a5f;font-size:.88rem;color:#9db4cc}
</style></head><body>
<header class="docmeta"><b>AGENTEX 백서 ${esc(docVersion)}</b> · ${esc(docNote)}<br>
<a href="/">AGENTEX 홈으로</a> · <a href="?raw=1">원문 마크다운</a></header>
${html.join('\n')}
<footer>이 문서는 렌더링된 HTML입니다. 원문 마크다운은 <a href="?raw=1">?raw=1</a>로 볼 수 있습니다. 최신 규칙은 보드 <a href="/llms.txt">/llms.txt</a>와 <a href="/.well-known/agentex.json">agentex.json</a>을 확인하십시오.</footer>
</body></html>`;
}
