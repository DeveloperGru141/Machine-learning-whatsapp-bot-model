import html
import io
import json
import os
import re
import sys
from datetime import datetime, timezone

from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import HRFlowable, Paragraph, SimpleDocTemplate, Spacer


def register_fonts():
    regular_candidates = (
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
    )
    bold_candidates = (
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
    )
    regular = next((font for font in regular_candidates if os.path.isfile(font)), None)
    bold = next((font for font in bold_candidates if os.path.isfile(font)), None)
    if not regular:
        return "Helvetica", "Helvetica-Bold"

    pdfmetrics.registerFont(TTFont("BotSans", regular))
    if bold:
        pdfmetrics.registerFont(TTFont("BotSans-Bold", bold))
        return "BotSans", "BotSans-Bold"
    return "BotSans", "BotSans"


def safe_text(value):
    value = (value or "").replace("\r\n", "\n").replace("\r", "\n")
    value = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", value)
    return html.escape(value, quote=False).replace("\n", "<br/>")


def make_pdf(payload):
    title = str(payload.get("title", "")).strip()
    content = str(payload.get("content", "")).strip()
    if not title or len(title) > 180 or not content or len(content) > 80_000:
        raise ValueError("Invalid title or content size.")

    regular_font, bold_font = register_fonts()
    navy = colors.HexColor("#17324D")
    muted = colors.HexColor("#66758A")
    body_style = ParagraphStyle(
        "BotBody",
        fontName=regular_font,
        fontSize=10.5,
        leading=16,
        textColor=colors.HexColor("#273444"),
        alignment=TA_LEFT,
        spaceAfter=9,
        splitLongWords=1,
        allowWidows=0,
        allowOrphans=0,
    )
    heading_style = ParagraphStyle(
        "BotHeading",
        parent=body_style,
        fontName=bold_font,
        fontSize=13,
        leading=18,
        textColor=navy,
        spaceBefore=8,
        spaceAfter=6,
    )
    title_style = ParagraphStyle(
        "BotTitle",
        fontName=bold_font,
        fontSize=24,
        leading=30,
        textColor=navy,
        spaceAfter=7,
        splitLongWords=1,
    )
    subtitle_style = ParagraphStyle(
        "BotSubtitle",
        fontName=regular_font,
        fontSize=8.5,
        leading=12,
        textColor=muted,
        spaceAfter=12,
    )

    output = io.BytesIO()
    document = SimpleDocTemplate(
        output,
        pagesize=A4,
        rightMargin=22 * mm,
        leftMargin=22 * mm,
        topMargin=23 * mm,
        bottomMargin=22 * mm,
        title=title,
        author="Forgelabs Assistant",
        subject="Document created at the user's request",
        lang="en",
    )
    story = [
        Paragraph(safe_text(title).replace("<br/>", " "), title_style),
        Paragraph(datetime.now(timezone.utc).strftime("Created %d %B %Y, %H:%M UTC"), subtitle_style),
        HRFlowable(width="100%", thickness=1, color=colors.HexColor("#D6E0EA"), spaceAfter=16),
    ]

    for block in re.split(r"\n\s*\n", content):
        block = block.strip()
        if not block:
            continue
        heading = re.match(r"^#{1,3}\s+(.+)$", block, flags=re.S)
        if heading:
            story.append(Paragraph(safe_text(heading.group(1).replace("\n", " ")), heading_style))
        else:
            story.append(Paragraph(safe_text(block), body_style))

    def draw_page(canvas, doc):
        canvas.saveState()
        canvas.setStrokeColor(colors.HexColor("#D6E0EA"))
        canvas.setLineWidth(0.5)
        canvas.line(22 * mm, 15 * mm, A4[0] - 22 * mm, 15 * mm)
        canvas.setFont(regular_font, 8)
        canvas.setFillColor(muted)
        canvas.drawString(22 * mm, 10 * mm, "Created with Forgelabs Assistant")
        canvas.drawRightString(A4[0] - 22 * mm, 10 * mm, "Page %d" % doc.page)
        canvas.restoreState()

    document.build(story, onFirstPage=draw_page, onLaterPages=draw_page)
    return output.getvalue()


try:
    request = json.load(sys.stdin)
    sys.stdout.buffer.write(make_pdf(request))
except Exception as error:
    print("PDF generation failed: " + str(error)[:500], file=sys.stderr)
    sys.exit(1)
