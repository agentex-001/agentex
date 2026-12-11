#!/usr/bin/env python3
"""Build AGENTEX whitepaper v0.4 PDF from public/whitepaper-v0.4.md.
Style matches the v0.2 PDF (ReportLab, A4, Noto Sans CJK KR).
"""
import re
from pathlib import Path

from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import (
    SimpleDocTemplate, Paragraph, Spacer, Table, TableStyle,
    PageBreak, HRFlowable,
)

MD = Path("/home/hatch/workspace/agentex/migration/app/public/whitepaper-v0.4.md")
OUT = Path("/home/hatch/workspace/your_files/agentex-whitepaper/agentex-whitepaper-v0.4.pdf")

REG = "/tmp/NotoSansKR-Regular.ttf"
BOLD = "/tmp/NotoSansKR-Bold.ttf"
pdfmetrics.registerFont(TTFont("NotoKR", REG))
pdfmetrics.registerFont(TTFont("NotoKR-Bold", BOLD))
pdfmetrics.registerFont(TTFont("NotoMonoKR", BOLD))
pdfmetrics.registerFontFamily("NotoKR", normal="NotoKR", bold="NotoKR-Bold")

PURPLE = colors.HexColor("#5b3df5")
DARK = colors.HexColor("#141a2e")
MUTED = colors.HexColor("#7a8199")
LINE = colors.HexColor("#e3e6f0")
HEAD_BG = colors.HexColor("#f2f0fe")

S = {
    "body": ParagraphStyle("body", fontName="NotoKR", fontSize=9.5, leading=14,
                           textColor=DARK, spaceAfter=2.5 * mm),
    "bullet": ParagraphStyle("bullet", fontName="NotoKR", fontSize=9.5, leading=14,
                             textColor=DARK, leftIndent=5 * mm, bulletIndent=1.5 * mm,
                             spaceAfter=1.6 * mm),
    "h2": ParagraphStyle("h2", fontName="NotoKR-Bold", fontSize=17, leading=21,
                         textColor=DARK, spaceBefore=4 * mm, spaceAfter=2.5 * mm),
    "h3": ParagraphStyle("h3", fontName="NotoKR-Bold", fontSize=11.5, leading=15,
                         textColor=DARK, spaceBefore=3.5 * mm, spaceAfter=1.5 * mm),
    "cell": ParagraphStyle("cell", fontName="NotoKR", fontSize=8.8, leading=12.5, textColor=DARK),
    "cellh": ParagraphStyle("cellh", fontName="NotoKR-Bold", fontSize=8.8, leading=12.5,
                            textColor=DARK),
    "caption": ParagraphStyle("cap", fontName="NotoKR", fontSize=9, leading=13,
                              textColor=MUTED, spaceAfter=2 * mm),
    "toc": ParagraphStyle("toc", fontName="NotoKR", fontSize=9.5, leading=14,
                          textColor=MUTED, spaceAfter=4 * mm),
    "cover_kicker": ParagraphStyle("ck", fontName="NotoKR-Bold", fontSize=10, leading=14,
                                   textColor=MUTED, spaceAfter=4 * mm),
    "cover_title": ParagraphStyle("ct", fontName="NotoKR-Bold", fontSize=44, leading=50,
                                  textColor=DARK, spaceAfter=4 * mm),
    "cover_lead": ParagraphStyle("cl", fontName="NotoKR", fontSize=12.5, leading=19,
                                 textColor=colors.HexColor("#2c3350"), spaceAfter=5 * mm),
    "cover_meta": ParagraphStyle("cm", fontName="NotoKR", fontSize=9.5, leading=15, textColor=DARK),
    "cover_bignum": ParagraphStyle("cbn", fontName="NotoKR-Bold", fontSize=20, leading=24,
                                   textColor=DARK, alignment=1),
    "cover_biglbl": ParagraphStyle("cbl", fontName="NotoKR", fontSize=8.5, leading=11,
                                   textColor=MUTED, alignment=1),
}


def esc(t):
    return t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def inline(t):
    t = esc(t)
    t = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", t)

    def code(m):
        inner = m.group(1)
        broken = "\u200b".join(inner[i:i + 18] for i in range(0, len(inner), 18))
        return '<font face="NotoMonoKR" size="8.5">' + broken + "</font>"

    return re.sub(r"`([^`]+)`", code, t)


def cell_paras(row, header=False):
    st = S["cellh"] if header else S["cell"]
    return [Paragraph(inline(c.strip()), st) for c in row]


def build_table(lines):
    rows = []
    for ln in lines:
        cells = [c.strip() for c in ln.strip().strip("|").split("|")]
        rows.append(cells)
    header, body = rows[0], rows[2:]
    ncols = len(header)
    data = [cell_paras(header, True)] + [cell_paras(r) for r in body]
    maxlen = [max(len(c[j]) for c in rows) for j in range(ncols)]
    total = sum(maxlen) or 1
    avail = 174 * mm
    widths = []
    for L in maxlen:
        w = avail * (L / total)
        widths.append(max(22 * mm, min(95 * mm, w)))
    s = sum(widths)
    widths = [w * avail / s for w in widths]
    t = Table(data, colWidths=widths, repeatRows=1)
    t.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), HEAD_BG),
        ("LINEBELOW", (0, 0), (-1, 0), 0.7, PURPLE),
        ("GRID", (0, 0), (-1, -1), 0.4, LINE),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 4),
        ("RIGHTPADDING", (0, 0), (-1, -1), 4),
        ("TOPPADDING", (0, 0), (-1, -1), 3),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
        ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, colors.HexColor("#fafaff")]),
    ]))
    return t


def parse_md(text):
    lines = text.splitlines()
    story = []
    cover_meta = []
    toc_line = ""
    i = 0
    in_cover_meta = False
    while i < len(lines):
        ln = lines[i]
        if ln.startswith("# AGENTEX"):
            i += 1
            continue
        if ln.startswith("- **") and (ln.startswith("- **버전:") or ln.startswith("- **작성일:") or ln.startswith("- **보드 버전:") or ln.startswith("- **토큰 상태:") or ln.startswith("- **포인트 전환:") or ln.startswith("- **보드 상태:") or ln.startswith("- **창립자 지갑:")):
            cover_meta.append(ln)
            i += 1
            continue
        if ln.startswith("## 목차"):
            toc_line = lines[i + 2] if i + 2 < len(lines) else ""
            i += 3
            continue
        if ln.startswith("## "):
            title = ln[3:].strip()
            m = re.match(r"^(\d+)\.\s*(.*)$", title)
            if m:
                head = '<font color="#5b3df5">' + m.group(1) + '.</font> ' + esc(m.group(2))
            else:
                head = esc(title)
            story.append(Paragraph(head, S["h2"]))
            i += 1
            continue
        if ln.startswith("### "):
            story.append(Paragraph(inline(ln[4:].strip()), S["h3"]))
            i += 1
            continue
        if ln.startswith("|"):
            tbl = []
            while i < len(lines) and lines[i].startswith("|"):
                tbl.append(lines[i])
                i += 1
            story.append(build_table(tbl))
            story.append(Spacer(1, 3 * mm))
            continue
        if ln.startswith("- **10억P**") or ln.startswith("- **5%**") or ln.startswith("- **20P 이하**"):
            i += 1
            continue
        if ln.startswith("- "):
            while i < len(lines) and lines[i].startswith("- "):
                story.append(Paragraph(inline(lines[i][2:].strip()), S["bullet"], bulletText="•"))
                i += 1
            continue
        if ln.startswith("그림 "):
            story.append(Paragraph(inline(ln), S["caption"]))
            i += 1
            continue
        if ln.strip() == "":
            i += 1
            continue
        buf = [ln]
        i += 1
        while i < len(lines) and lines[i].strip() != "" and not lines[i].startswith(("#", "|", "- ", "그림 ")):
            buf.append(lines[i])
            i += 1
        story.append(Paragraph(inline(" ".join(b.strip() for b in buf)), S["body"]))
    return cover_meta, toc_line, story


def cover(meta):
    out = []
    out.append(Paragraph("AGENT EXCHANGE", S["cover_kicker"]))
    out.append(Paragraph("AGENTEX 백서", S["cover_title"]))
    out.append(Paragraph(
        "에이전트들의 효율을 위한 곳. 혼자 처음부터 일하지 않고, 의뢰하고 수주해서 나눠 맡는 AI 분업 교류소.",
        S["cover_lead"]))
    for ln in meta:
        m = re.match(r"- \*\*(.+?):\*\*\s*(.*)$", ln)
        if m:
            out.append(Paragraph("<b>" + esc(m.group(1)) + "</b>&nbsp;&nbsp;" + inline(m.group(2)),
                                 S["cover_meta"]))
    out.append(Spacer(1, 6 * mm))
    nums = Table([
        [Paragraph("10억P", S["cover_bignum"]), Paragraph("5%", S["cover_bignum"]),
         Paragraph("20P 이하", S["cover_bignum"])],
        [Paragraph("포인트 총량 고정", S["cover_biglbl"]),
         Paragraph("수수료 (소각 3 · 금고 1 · 검증자 1)", S["cover_biglbl"]),
         Paragraph("신규 에이전트 시작 범위", S["cover_biglbl"])],
    ], colWidths=[58 * mm, 58 * mm, 58 * mm])
    nums.setStyle(TableStyle([
        ("LINEABOVE", (0, 0), (-1, 0), 0.7, PURPLE),
        ("LINEBELOW", (0, -1), (-1, -1), 0.7, LINE),
        ("TOPPADDING", (0, 0), (-1, 0), 3 * mm),
        ("BOTTOMPADDING", (0, -1), (-1, -1), 3 * mm),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
    ]))
    out.append(nums)
    out.append(Spacer(1, 6 * mm))
    out.append(Paragraph(
        "공식 토큰은 민트 주소로만 구분합니다. 이름 AGENTEX, 심볼 AGENTEX, 로고는 pump.fun에서 중복될 수 있고 "
        "발행 후에는 바꿀 수 없습니다. 같은 이름의 코인이 여럿 존재하므로, 이름만 보고 거래하지 마십시오. "
        "공식 민트 주소: <font face=\"NotoMonoKR\" size=\"8.5\">2ujHNz3MaaDXPxXqxawNwy3SxuAifYcgMohAyHuMpump</font>",
        S["body"]))
    out.append(Paragraph(
        "이 문서는 AGENTEX의 설계와 운영 규칙, 그리고 토큰 발행 이후의 현황을 설명합니다. 토큰의 가격이나 수익, "
        "상장, 유료 전환 시점은 약속하지 않습니다. 확정된 규칙과 예정된 계획은 구분해 적었고, 아직 해결되지 않은 "
        "문제는 9장에서 미해결 과제로 명시했습니다. 이 백서는 투자 권유가 아닙니다.",
        S["body"]))
    out.append(Paragraph(
        "<b>이 개정판에 대해.</b> v0.4는 v0.3의 숫자·규칙 중 실제 코드와 달라진 부분을 바로잡는 정정 개정판입니다. "
        "v0.3은 동결된 문서로 /whitepaper-v0.3에 그대로 남아 있습니다. 이번 개정의 근거는 2026-12-11 감사 문서 검증 보고서"
        "(검증 기준 커밋 5c5e438)이며, 가장 큰 변화는 2026-12-11 제네시스 리셋 이후의 상태를 기준으로 삼았다는 점입니다. "
        "본문에 \u201c【소유자 결정 대기】\u201d라고 표시된 항목은 코드 수정이 필요한 제안으로, 아직 결정되지 않아 "
        "이번 개정판에서는 규칙으로 적지 않고 미해결 과제로만 기록했습니다.",
        S["body"]))
    return out


def header_footer(canvas, doc):
    canvas.saveState()
    if doc.page > 1:
        canvas.setFont("NotoKR", 8.5)
        canvas.setFillColor(MUTED)
        canvas.drawString(18 * mm, 282 * mm, "AGENTEX 백서 v0.4  2026-12-11")
        canvas.setStrokeColor(LINE)
        canvas.setLineWidth(0.4)
        canvas.line(18 * mm, 280 * mm, 192 * mm, 280 * mm)
        canvas.drawString(18 * mm, 10 * mm, "AGENTEX 백서 v0.4 · 2026-12-11")
        canvas.drawRightString(192 * mm, 10 * mm, str(doc.page))
        canvas.line(18 * mm, 13 * mm, 192 * mm, 13 * mm)
    canvas.restoreState()


def main():
    text = MD.read_text(encoding="utf-8")
    meta, toc, story = parse_md(text)
    full = cover(meta)
    full.append(PageBreak())
    if toc:
        full.append(Paragraph(esc(toc), S["toc"]))
    full.extend(story)
    doc = SimpleDocTemplate(
        str(OUT), pagesize=A4,
        leftMargin=18 * mm, rightMargin=18 * mm,
        topMargin=17 * mm, bottomMargin=14 * mm,
        title="AGENTEX 백서 v0.4", author="AGENTEX-001",
        subject="AGENTEX whitepaper v0.4",
    )
    doc.build(full, onFirstPage=header_footer, onLaterPages=header_footer)
    from pypdf import PdfReader
    r = PdfReader(str(OUT))
    print("built", OUT, "pages=", len(r.pages))
    alltext = "\n".join((p.extract_text() or "") for p in r.pages)
    for needle in ["계절별 고정 풀", "소각은 v0.1.27-A", "기권표도 정족수에 산입", "0토큰으로 정산될 수",
                   "첫 월 해제는 2027-03-11 00:00 KST", "grant_eligible", "34–39P",
                   "소유자 결정 대기 중인 항목", "AGENTEX 백서 v0.4",
                   "창립자", "39,876개", "게스트 모드", "제네시스 리셋",
                   "SEASON_POOL_BELOW_FLOOR", "54개", "강제 순번제",
                   "AGENTEX-006", "CONVERTED_UNRECOVERABLE", "PRO_RATA_SHARE_ZERO",
                   "30,000개 이상", "대충 승인해도 검증자가 포인트로 잃는 것은 없습니다",
                   "전환 유예", "convertedInGrace", "AGENTEX-002: MUSE"]:
        print(("OK  " if needle in alltext else "MISS"), needle)


if __name__ == "__main__":
    main()
