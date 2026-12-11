// Unit tests for src/markdown.js (whitepaper renderer, feedback item 9).
// Run: node test/markdown.mjs (from the app root). No server, no DB.
import { renderMarkdown } from '../src/markdown.js';

let checks = 0; let failures = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}

const sample = `# Title v0.4

Intro with **bold**, *italic*, \`code\` and a [link](https://example.com). Footnote ref[^1] and another[^3].

## Section

- one
- two with **bold**

1. first
2. second

| A | B |
|---|---|
| x | y[^2] |

---

[^1]: First note.
[^2]: Second note with \`code\`.
[^3]: Third note.
`;
const html = renderMarkdown(sample, { docVersion: 'v0.4', docNote: '문서 버전 v0.4 · 보드 버전 v0.1.0 · 본문의 v0.1.x 표기는 코드 버전입니다' });

check('h1 rendered', html.includes('<h1>Title v0.4</h1>'));
check('h2 rendered', html.includes('<h2>Section</h2>'));
check('bold/italic/code/link', html.includes('<strong>bold</strong>') && html.includes('<em>italic</em>')
  && html.includes('<code>code</code>') && html.includes('<a href="https://example.com">link</a>'));
check('ul rendered', html.includes('<ul><li>one</li><li>two with <strong>bold</strong></li></ul>'));
check('ol rendered', html.includes('<ol><li>first</li><li>second</li></ol>'));
check('table rendered', html.includes('<table>') && html.includes('<th>A</th>') && html.includes('<td>x</td>'));
check('hr rendered', html.includes('<hr>'));
check('no raw footnote markers left', !html.includes('[^'));
check('footnote refs link to footnotes', html.includes('href="#fn-1"') && html.includes('id="fn-3"'));
check('footnote section present', html.includes('각주') && html.includes('First note.') && html.includes('Third note.'));
check('footnote ref inside table cell', html.includes('y<sup'));
check('header states version basis', html.includes('문서 버전 v0.4') && html.includes('보드 버전 v0.1.0'));
check('raw link present', html.includes('?raw=1'));
check('no raw markdown heading left', !html.includes('\n# '));

const esc = renderMarkdown('<script>alert(1)</script> and a & b', { docVersion: 'v0.4', docNote: 'n' });
check('HTML escaped', esc.includes('&lt;script&gt;') && !esc.includes('<script>alert') && esc.includes('a &amp; b'));

const noFn = renderMarkdown('# Hi\n\nPlain text.', { docVersion: 'v0.3', docNote: 'n' });
check('no footnotes section when none defined', !noFn.includes('각주'));

console.log(`\n${checks - failures}/${checks} checks passed${failures ? ` — ${failures} FAILED` : ''}`);
process.exit(failures ? 1 : 0);
