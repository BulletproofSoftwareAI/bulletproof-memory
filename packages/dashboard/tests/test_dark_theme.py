"""The dark theme: when it applies, that it is readable, and that charts and print follow."""
import json
import re
import shutil
import subprocess
from pathlib import Path

import jinja2
import pytest

from test_light_theme import HEX, PAGES, _contrast, _root_tokens

APP = Path(__file__).resolve().parent.parent / "app"
CHART_THEME = APP / "static" / "chart-theme.js"
NODE = shutil.which("node")
BY_SYSTEM = '@media screen and (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {'
BY_CHOICE = '@media screen { :root[data-theme="dark"] {'
TEXT = ["--text", "--text-2", "--text-muted", "--placeholder", "--primary-ink", "--success",
        "--warning", "--danger", "--info", "--meta", "--pink", "--orange"]
WASHES = [("--primary-ink", "--primary-wash"), ("--success", "--success-wash"), ("--meta", "--meta-wash"),
          ("--warning", "--warning-wash"), ("--danger", "--danger-wash")]


def _css(name: str) -> str:
    env = jinja2.Environment(loader=jinja2.FileSystemLoader(APP / "templates"), autoescape=True)
    env.globals.update(base="", nonce=lambda: "", read_only=lambda: False, team_mode=lambda: False)
    page = env.get_template(name).render()
    return " ".join(re.search(r"<style>(.*?)</style>", page, re.S).group(1).split())


def _dark(css: str, opening: str = BY_CHOICE) -> dict:
    assert css.count(opening) == 1, opening
    return dict(re.findall(r"([a-z0-9-]+): ([^;]+);", css.split(opening, 1)[1].split("}", 1)[0]))


@pytest.mark.parametrize("name", ["layout.html", "login.html"])
def test_dark_follows_the_system_and_a_choice_wins(name):
    css = _css(name)
    dark = _dark(css)
    assert dark == _dark(css, BY_SYSTEM)
    assert dark["color-scheme"] == "dark"
    # every colour of the light theme has a dark value; the rest of the light block is no colour
    light = _root_tokens(css)
    assert {k for k in light if k not in dark} <= {"--font", "--sidebar-w"}
    # both dark rules are for the screen, so print stays light
    assert css.count("prefers-color-scheme") == css.count('data-theme="dark"') == 1


def test_dark_text_contrast_is_at_least_4_5():
    dark = _dark(_css("layout.html"))
    pairs = [(ink, ground) for ink in TEXT for ground in ("--surface", "--bg", "--surface-hover")] + WASHES
    faint = {p: round(_contrast(dark[p[0]], dark[p[1]]), 2) for p in pairs
             if _contrast(dark[p[0]], dark[p[1]]) < 4.5}
    assert faint == {}
    for fill in ("--primary-fill", "--primary-hover", "--danger-fill"):  # white on a button
        assert _contrast("#ffffff", dark[fill]) >= 4.5, fill


def test_dark_controls_focus_and_chart_parts_are_at_least_3():
    dark = _dark(_css("layout.html"))
    parts = {name: dark[name] for name in ("--control-border", "--primary", "--primary-fill", "--danger-fill")}
    parts["ring"] = re.search(HEX, dark["--focus-ring"]).group(0)
    for name in ("dashboard.html", "graph.html"):  # the bars, rings and nodes: the same in both themes
        parts.update({name + c: c for c in re.findall(HEX, (APP / "templates" / name).read_text())})
    assert len(parts) > 10
    for name, colour in parts.items():
        assert _contrast(colour, dark["--surface"]) >= 3, name
        if name.startswith("--c") or name == "ring":
            assert _contrast(colour, dark["--bg"]) >= 3, name


def test_every_token_a_page_uses_is_set():
    light = set(_root_tokens(_css("layout.html")))
    for page in PAGES:
        known = set(_root_tokens(_css("login.html"))) if page.name == "login.html" else light
        # with a fallback ("--x, none") a token may be set in the dark only
        assert set(re.findall(r"var\((--[a-z0-9-]+)\)", page.read_text())) <= known, page.name


def test_no_page_uses_a_text_colour_as_a_button_fill():
    """In the dark a text colour is light, and white on it cannot be read."""
    for page in PAGES:
        assert not re.search(r"background:\s*var\(--(primary-ink|danger)\)", page.read_text()), page.name


def test_the_chart_script_comes_after_the_styles_and_chart_js_and_before_the_pages_script():
    layout = (APP / "templates" / "layout.html").read_text()
    order = [layout.index(x) for x in ("chart-4.4.7.umd.js", "</style>", "static/chart-theme.js", "{% block scripts %}")]
    assert order == sorted(order)


RUN = """
var LIGHT = {"--text-2": "ink-l", "--border": "line-l", "--surface": "paper-l", "--font": "f"};
var DARK = {"--text-2": "ink-d", "--border": "line-d", "--surface": "paper-d", "--font": "f"};
var attr = null, dark = false, on = {}, watch, seen = [];
var document = {documentElement: {
  getAttribute: function () { return attr; },
  setAttribute: function (n, v) { attr = v; }, removeAttribute: function () { attr = null; }}};
function getComputedStyle() { return {getPropertyValue: function (n) {
  return " " + ((attr ? attr === "dark" : dark) ? DARK : LIGHT)[n]; }}; }
function MutationObserver(run) { watch = run; this.observe = function (el, o) { seen.push(o.attributeFilter[0]); }; }
var bar = {options: {scales: {x: {ticks: {}, grid: {}, border: {}}}}, update: function () {}};
var ring = {options: {}, update: function () {}};
var Chart = {defaults: {font: {}, elements: {arc: {}}}, instances: {0: bar, 1: ring}};
var window = {Chart: Chart, addEventListener: function (n, run) { on[n] = run; },
  matchMedia: function () { return {addEventListener: function (n, run) { on.system = run; }}; }};
function look() { var x = bar.options.scales.x, d = Chart.defaults;
  seen.push([d.color, d.borderColor, d.elements.arc.borderColor, x.ticks.color, x.grid.color, x.border.color].join(" ")); }
"""
STEPS = """
look();
dark = true; on.system(); look();
on.beforeprint(); look(); on.afterprint(); look(); seen.push(attr);
attr = "light"; watch(); look();
attr = "dark"; dark = false; watch(); look();
on.beforeprint(); look(); on.afterprint(); look(); seen.push(attr);
console.log(JSON.stringify(seen));
"""


@pytest.mark.skipif(NODE is None, reason="node runs the script")
def test_charts_follow_the_theme_and_print_in_light():
    ran = subprocess.run([NODE], input=RUN + CHART_THEME.read_text() + STEPS,
                         capture_output=True, text=True, timeout=30)
    assert ran.returncode == 0, ran.stderr
    light, dark = ("ink-{0} line-{0} paper-{0} ink-{0} line-{0} line-{0}".format(t) for t in "ld")
    assert json.loads(ran.stdout) == ["data-theme", light, dark, light, dark, None, light, dark, light, dark, "dark"]
