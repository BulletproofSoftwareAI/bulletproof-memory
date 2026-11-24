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
