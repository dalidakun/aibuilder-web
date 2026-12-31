#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把缠中说禅《教你炒股票》108 课原文（含插图）生成为可下载的 PDF。

数据来源：site/data/chan-lessons.json（与阅读页同一份数据）
输出：site/assets/chan/chan-108.pdf

用法：
    python tools/build_chan_pdf.py
    python tools/build_site.py --sync

依赖：reportlab、Pillow（site 构建本来就用 Pillow）。
修改了 chan-lessons.json 或插图后，需要重新运行本脚本生成 PDF，再构建站点。
"""

from __future__ import annotations

import argparse
import json
import shutil
import tempfile
from datetime import date
from html import escape
from pathlib import Path

from PIL import Image as PILImage
from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_JUSTIFY
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import BaseDocTemplate, Frame, Image, PageBreak, PageTemplate, Paragraph, Spacer
from reportlab.platypus.flowables import HRFlowable
from reportlab.platypus.tableofcontents import TableOfContents

ROOT = Path(__file__).resolve().parent.parent
SITE = ROOT / "site"
DATA = SITE / "data" / "chan-lessons.json"
OUT = SITE / "assets" / "chan" / "chan-108.pdf"

PAGE_W, PAGE_H = A4
MARGIN_X = 54
MARGIN_TOP = 62
MARGIN_BOTTOM = 54
FRAME_W = PAGE_W - 2 * MARGIN_X
FRAME_H = PAGE_H - MARGIN_TOP - MARGIN_BOTTOM
FIGURE_W = FRAME_W * 0.88

INK = colors.HexColor("#1F2921")
ACCENT = colors.HexColor("#2F5B3D")
MUTED = colors.HexColor("#7B7566")
RULE = colors.HexColor("#CFC8B5")

FONT_BODY = "ChanSong"
FONT_HEAD = "ChanHei"


def register_fonts() -> None:
    """注册宋体正文 / 黑体标题。找不到系统字体时退回 reportlab 的简体 CID 字体。"""
    registered = set(pdfmetrics.getRegisteredFontNames())
    if FONT_BODY in registered and FONT_HEAD in registered:
        return

    windows = Path(r"C:\Windows\Fonts")
    song = windows / "simsun.ttc"
    hei = windows / "simhei.ttf"
    if song.is_file() and hei.is_file():
        pdfmetrics.registerFont(TTFont(FONT_BODY, str(song), subfontIndex=0))
        pdfmetrics.registerFont(TTFont(FONT_HEAD, str(hei)))
        return

    # 非 Windows 环境：能用哪个中文字体就用哪个，至少保证 PDF 能生成。
    from reportlab.pdfbase.cidfonts import UnicodeCIDFont

    for name in (FONT_BODY, FONT_HEAD):
        if name not in registered:
            pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))


def styles() -> dict:
    def p(name: str, **kw) -> ParagraphStyle:
        return ParagraphStyle(name, **kw)

    return {
        "cover_kicker": p("ChanCoverKicker", fontName=FONT_HEAD, fontSize=12.5, leading=18,
                          alignment=TA_CENTER, textColor=ACCENT),
        "cover_author": p("ChanCoverAuthor", fontName=FONT_BODY, fontSize=36, leading=50,
                          alignment=TA_CENTER, textColor=INK),
        "cover_title": p("ChanCoverTitle", fontName=FONT_HEAD, fontSize=33, leading=46,
                         alignment=TA_CENTER, textColor=INK),
        "cover_sub": p("ChanCoverSub", fontName=FONT_BODY, fontSize=15, leading=24,
                       alignment=TA_CENTER, textColor=colors.HexColor("#4F5B4D")),
        "cover_meta": p("ChanCoverMeta", fontName=FONT_BODY, fontSize=10.5, leading=18,
                        alignment=TA_CENTER, textColor=MUTED),
        "toc_title": p("ChanTocTitle", fontName=FONT_HEAD, fontSize=24, leading=32,
                       textColor=INK, spaceAfter=4),
        "toc_note": p("ChanTocNote", fontName=FONT_BODY, fontSize=9.2, leading=15,
                      textColor=MUTED, spaceAfter=6),
        "toc_entry": p("ChanTocEntry", fontName=FONT_BODY, fontSize=9.7, leading=16.2,
                       textColor=INK, leftIndent=0, firstLineIndent=0, spaceBefore=0, spaceAfter=0),
        "lesson_no": p("ChanLessonNo", fontName=FONT_HEAD, fontSize=10.2, leading=15,
                       textColor=ACCENT, spaceAfter=2),
        "lesson_title": p("ChanLessonTitle", fontName=FONT_HEAD, fontSize=21, leading=29,
                          textColor=INK, wordWrap="CJK", spaceAfter=2),
        "lesson_meta": p("ChanLessonMeta", fontName=FONT_BODY, fontSize=8.7, leading=13,
                         textColor=MUTED, spaceAfter=2),
        "body": p("ChanBody", fontName=FONT_BODY, fontSize=10.5, leading=19.0,
                  textColor=INK, alignment=TA_JUSTIFY, firstLineIndent=21,
                  spaceAfter=3.4, wordWrap="CJK", allowWidows=0, allowOrphans=0),
        "caption": p("ChanCaption", fontName=FONT_BODY, fontSize=8.3, leading=12.5,
                     textColor=MUTED, alignment=TA_CENTER, spaceBefore=4, spaceAfter=7),
    }


class ChanDoc(BaseDocTemplate):
    """带目录 / 书签 / 页眉页脚的 A4 文档模板。"""

    def __init__(self, filename: str, **kw):
        super().__init__(
            filename,
            pagesize=A4,
            leftMargin=MARGIN_X,
            rightMargin=MARGIN_X,
            topMargin=MARGIN_TOP,
            bottomMargin=MARGIN_BOTTOM,
            title="缠中说禅《教你炒股票》108 课",
            author="缠中说禅",
            subject="《教你炒股票》108 课原文与插图",
            creator="缠学社 · 缠论读书会",
            **kw,
        )
        frame = Frame(
            self.leftMargin, self.bottomMargin, self.width, self.height,
            leftPadding=0, rightPadding=0, topPadding=0, bottomPadding=0, id="normal",
        )
        self.addPageTemplates([PageTemplate(id="main", frames=[frame], onPage=self._page_decor)])

    def _page_decor(self, canvas, doc) -> None:
        page_no = canvas.getPageNumber()
        if page_no == 1:
            return
        canvas.saveState()
        canvas.setStrokeColor(RULE)
        canvas.setLineWidth(0.45)
        canvas.line(MARGIN_X, PAGE_H - 41, PAGE_W - MARGIN_X, PAGE_H - 41)
        canvas.setFillColor(MUTED)
        canvas.setFont(FONT_BODY, 8)
        canvas.drawString(MARGIN_X, PAGE_H - 35, "缠中说禅《教你炒股票》108 课")
        canvas.drawRightString(PAGE_W - MARGIN_X, PAGE_H - 35, "缠学社 · 缠论读书会")
        canvas.setFillColor(MUTED)
        canvas.setFont(FONT_BODY, 8.5)
        canvas.drawCentredString(PAGE_W / 2, 29, f"— {page_no} —")
        canvas.restoreState()

    def afterFlowable(self, flowable) -> None:
        no = getattr(flowable, "_lesson_no", None)
        if no is None:
            return
        title = flowable.getPlainText()
        key = f"chan-lesson-{no:03d}"
        self.canv.bookmarkPage(key)
        self.canv.addOutlineEntry(f"第 {no} 课　{title}", key, level=0, closed=False)
        self.notify("TOCEntry", (0, f"第 {no} 课　{title}", self.page, key))


def _text(value: str) -> str:
    return escape(str(value or "")).strip()


def _lesson_header(lesson: dict, st: dict) -> list:
    no = int(lesson["no"])
    title_para = Paragraph(_text(lesson.get("short") or lesson.get("title") or ""), st["lesson_title"])
    title_para._lesson_no = no
    meta = []
    if lesson.get("date"):
        meta.append(_text(lesson["date"]))
    minutes = max(1, round((lesson.get("chars") or 0) / 480))
    meta.append(f"约 {minutes} 分钟")
    meta.append(f"{int(lesson.get('chars') or 0):,} 字")
    return [
        Paragraph(f"第 {no} 课", st["lesson_no"]),
        title_para,
        Paragraph("　·　".join(meta), st["lesson_meta"]),
        HRFlowable(width="100%", thickness=0.7, color=RULE, spaceBefore=2, spaceAfter=10),
    ]


def _jpg_for(source: Path, target: Path, quality: int) -> tuple[int, int]:
    """把原图转成 JPEG（reportlab 可直接嵌入，不会把 webp 解成巨大的无损流）。"""
    with PILImage.open(source) as im:
        w, h = im.size
        rgb = im.convert("RGB")
        rgb.save(target, "JPEG", quality=quality, optimize=True)
    return w, h


def build_pdf(out: Path, quality: int = 85) -> None:
    register_fonts()
    st = styles()
    lessons = json.loads(DATA.read_text(encoding="utf-8"))
    total_chars = sum(int(l.get("chars") or 0) for l in lessons)
    total_imgs = sum(1 for l in lessons for b in l["blocks"] if b.get("t") == "img")
    today = date.today()

    tmp = Path(tempfile.mkdtemp(prefix="chan_pdf_"))
    out.parent.mkdir(parents=True, exist_ok=True)
    try:
        # 1) 预处理：把实际用到的插图转成 JPEG，供 reportlab 以 DCT 流直接嵌入。
        jpgs = {}
        for lesson in lessons:
            for bi, block in enumerate(lesson["blocks"]):
                if block.get("t") != "img":
                    continue
                src = SITE / block["src"]
                if src.as_posix() in jpgs:
                    continue
                jpg = tmp / f"img-{len(jpgs):03d}.jpg"
                _jpg_for(src, jpg, quality)
                jpgs[src.as_posix()] = jpg

        story: list = []
        # 2) 封面
        story.extend([
            Spacer(1, 150),
            Paragraph("缠 学 社　·　缠 论 读 书 会", st["cover_kicker"]),
            Spacer(1, 30),
            Paragraph("缠中说禅", st["cover_author"]),
            Spacer(1, 2),
            Paragraph("《教你炒股票》", st["cover_title"]),
            Spacer(1, 1),
            Paragraph("108 课全集", st["cover_title"]),
            Spacer(1, 16),
            HRFlowable(width="38%", thickness=1.1, color=ACCENT, hAlign="CENTER", spaceAfter=16),
            Paragraph("原文 · 插图 · 完整收录", st["cover_sub"]),
            Spacer(1, 112),
            Paragraph(f"{len(lessons)} 课　·　约 {total_chars / 10000:.1f} 万字　·　{total_imgs} 幅原文插图", st["cover_meta"]),
            Spacer(1, 4),
            Paragraph(
                f'在线阅读：<a href="https://aibuilder.top/chan/index.html" color="#2F5B3D">aibuilder.top/chan/index.html</a>',
                st["cover_meta"],
            ),
            Spacer(1, 2),
            Paragraph(f"{today.year} 年 {today.month} 月", st["cover_meta"]),
            PageBreak(),
        ])

        # 3) 目录（页码由 reportlab 的 multiBuild 自动回填）
        toc = TableOfContents()
        toc.levelStyles = [st["toc_entry"]]
        toc.dotsMinLevel = 0
        toc.rightColumnWidth = 28
        story.extend([
            Paragraph("目　录", st["toc_title"]),
            Paragraph("点击课程标题可以直接跳到对应页面。", st["toc_note"]),
            toc,
            PageBreak(),
        ])

        # 4) 108 课正文
        for li, lesson in enumerate(lessons):
            if li:
                story.append(PageBreak())
            story.extend(_lesson_header(lesson, st))
            fig_no = 0
            for block in lesson["blocks"]:
                kind = block.get("t")
                if kind == "img":
                    fig_no += 1
                    src = SITE / block["src"]
                    w, h = block.get("w") or 0, block.get("h") or 0
                    if not w or not h:
                        with PILImage.open(src) as im:
                            w, h = im.size
                    wpt = FIGURE_W
                    hpt = wpt * h / w
                    max_h = FRAME_H * 0.72
                    if hpt > max_h:
                        wpt *= max_h / hpt
                        hpt = max_h
                    img = Image(str(jpgs[src.as_posix()]), width=wpt, height=hpt, lazy=1)
                    img.hAlign = "CENTER"
                    cap = block.get("cap") or f"图 {fig_no}"
                    story.append(Spacer(1, 4))
                    story.append(img)
                    story.append(Paragraph(_text(cap), st["caption"]))
                else:
                    text = block.get("x")
                    if text:
                        story.append(Paragraph(_text(text), st["body"]))

        doc = ChanDoc(str(out))
        doc.multiBuild(story)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main() -> None:
    ap = argparse.ArgumentParser(description="生成《教你炒股票》108 课 PDF")
    ap.add_argument("--out", default=str(OUT), help="输出 PDF 路径（默认 site/assets/chan/chan-108.pdf）")
    ap.add_argument("--quality", type=int, default=85, help="插图 JPEG 质量（默认 85）")
    args = ap.parse_args()
    out = Path(args.out)
    build_pdf(out, quality=args.quality)
    print(f"缠论 PDF  {out.relative_to(ROOT) if out.is_relative_to(ROOT) else out}  "
          f"{out.stat().st_size / 1024 / 1024:.1f} MB")


if __name__ == "__main__":
    main()
