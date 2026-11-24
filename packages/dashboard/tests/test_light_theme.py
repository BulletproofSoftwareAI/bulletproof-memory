"""The dashboard's pages use the home app's light theme, and only it (W24, 1.1.26).

The pages are shown inside the BulletproofSoftware.ai frame and in their own tab; they must
look like the home app around them: its light tokens, no dark backgrounds, no dark theme.
"""
import re
from pathlib import Path

TEMPLATES = Path(__file__).resolve().parent.parent / "app" / "templates"
PAGES = sorted(TEMPLATES.glob("*.html"))

# The home app's light tokens (bulletproofsoftware home/bphome/static/bphome.css).
HOME_LIGHT = {"--bg": "#f8fafc", "--surface": "#ffffff", "--text": "#0f1b2d",
              "--border": "#dbe3ee", "--primary": "#3b82f6"}

# Every colour of the old dark theme, in any template, inline styles and scripts included.
OLD_DARK = ["#0f1117", "#1a1d27", "#242836", "#2a2e3a", "#e4e4e7", "#8b8d97", "#d1d5db",
            "#1e3a5f", "#1a3d2e", "#3b1e1e", "#065f46", "#064e3b", "#4a4a4a", "#4c1d95"]


def _root_tokens(html: str) -> dict:
    block = re.search(r":root\s*\{(.*?)\}", html, re.S).group(1)
    return dict(re.findall(r"(--[a-z0-9-]+)\s*:\s*([^;]+);", block))


def test_layout_root_is_the_home_apps_light_palette():
    tokens = _root_tokens((TEMPLATES / "layout.html").read_text())
    for name, value in HOME_LIGHT.items():
        assert tokens[name].strip().lower() == value, name
    assert "color-scheme: light" in (TEMPLATES / "layout.html").read_text()


def test_login_root_is_light_too():
    tokens = _root_tokens((TEMPLATES / "login.html").read_text())
    assert tokens["--bg"].strip().lower() == "#f8fafc"
    assert tokens["--surface"].strip().lower() == "#ffffff"
    assert tokens["--text"].strip().lower() == "#0f1b2d"


def test_no_template_keeps_a_dark_theme_colour():
    found = [(p.name, c) for p in PAGES for c in OLD_DARK if c in p.read_text().lower()]
    assert found == []


def _luminance(hex_colour: str) -> float:
    h = hex_colour.lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    def lin(v: float) -> float:
        v /= 255
        return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4
    r, g, b = (int(h[i:i + 2], 16) for i in (0, 2, 4))
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)


def _contrast(a: str, b: str) -> float:
    la, lb = sorted((_luminance(a), _luminance(b)), reverse=True)
    return (la + 0.05) / (lb + 0.05)


HEX = r"#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b"


def test_every_text_token_reads_on_the_light_surfaces():
    tokens = {k: v.strip() for k, v in _root_tokens((TEMPLATES / "layout.html").read_text()).items()}
    text = ["--text", "--text-2", "--text-muted", "--primary-ink", "--success", "--warning",
            "--danger", "--info", "--meta", "--pink", "--orange"]
    for name in text:
        for ground in ("--surface", "--bg"):
            assert _contrast(tokens[name], tokens[ground]) >= 4.5, (name, ground)
    # the table header's ink on its hover-grey band
    assert _contrast(tokens["--text-2"], tokens["--surface-hover"]) >= 4.5
    # each wash carries its own ink
    for ink, wash in (("--primary-ink", "--primary-wash"), ("--success", "--success-wash"),
                      ("--warning", "--warning-wash"), ("--danger", "--danger-wash"),
                      ("--meta", "--meta-wash")):
        assert _contrast(tokens[ink], tokens[wash]) >= 4.5, (ink, wash)


def test_no_text_colour_literal_is_faint_on_white():
    # A literal colour given to text (CSS "color:", a script's ".style.color =" or a card's
    # colour) must read on the white surface; white text sits on a blue or red button.
    pattern = re.compile(r"(?<![-\w])color\s*[:=]\s*['\"]?(" + HEX + ")")
    # graph.html's "color" entries are node and legend-dot fills (graphics, not text): the
    # legend paints item.color only as a dot's background, and its words in the page ink.
    graph = (TEMPLATES / "graph.html").read_text()
    assert "background:' + item.color" in graph
    assert graph.count("item.color") == 1
    faint = []
    for p in PAGES:
        if p.name == "graph.html":
            continue
        for m in pattern.finditer(p.read_text()):
            colour = m.group(1).lower()
            if colour in ("#fff", "#ffffff"):
                continue
            if _contrast(colour, "#ffffff") < 4.5:
                faint.append((p.name, colour))
    assert faint == []
    # the Analytics cards and health line take tokens, never a literal colour
    assert re.search(HEX, (TEMPLATES / "analytics.html").read_text()) is None


def test_no_literal_background_is_dark():
    pattern = re.compile(r"background(?:-color)?\s*[:=]\s*['\"]?(" + HEX + ")")
    dark = [(p.name, m.group(1)) for p in PAGES for m in pattern.finditer(p.read_text())
            if _luminance(m.group(1)) < 0.2]
    assert dark == []


def test_there_is_no_dark_theme_to_switch_to():
    for p in PAGES:
        text = p.read_text()
        assert "prefers-color-scheme" not in text, p.name
        assert 'data-theme' not in text, p.name


def test_charts_take_light_axis_grid_and_legend_colours_from_the_layout():
    layout = (TEMPLATES / "layout.html").read_text()
    assert "Chart.defaults.color = '#44546b'" in layout
    assert "Chart.defaults.borderColor = '#dbe3ee'" in layout
    # the Chart defaults come after Chart.js is loaded, before any page's own script
    assert layout.index("chart-4.4.7.umd.js") < layout.index("Chart.defaults.color")
    assert layout.index("Chart.defaults.color") < layout.index("{% block scripts %}")
    for p in PAGES:
        if p.name != "layout.html":
            assert "Chart.defaults" not in p.read_text(), p.name
