// Chart.js draws on a canvas, which no stylesheet reaches: it gets the page's colours here.
// Tick, axis and legend text take --text-2, grid and axis lines --border, and the gap between
// the parts of a ring --surface. Drawn again when the system setting or data-theme on <html>
// changes (the home app sets that on the page in its frame), and in light for print.
(function () {
    'use strict';
    if (!window.Chart) return;
    var root = document.documentElement;
    var beforePrint;

    function paint() {
        var css = getComputedStyle(root);
        var text = css.getPropertyValue('--text-2').trim();
        var line = css.getPropertyValue('--border').trim();
        Chart.defaults.color = text;
        Chart.defaults.borderColor = line;
        Chart.defaults.elements.arc.borderColor = css.getPropertyValue('--surface').trim();
        Object.values(Chart.instances).forEach(function (chart) {
            // A drawn chart keeps a copy of the axis colours it was made with.
            Object.values(chart.options.scales || {}).forEach(function (scale) {
                scale.ticks.color = text;
                scale.grid.color = scale.border.color = line;
            });
            chart.update('none');
        });
    }

    Chart.defaults.font.family = getComputedStyle(root).getPropertyValue('--font').trim();
    paint();
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', paint);
    new MutationObserver(paint).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    window.addEventListener('beforeprint', function () {
        beforePrint = root.getAttribute('data-theme');
        root.setAttribute('data-theme', 'light');
        paint();
    });
    window.addEventListener('afterprint', function () {
        if (beforePrint) root.setAttribute('data-theme', beforePrint);
        else root.removeAttribute('data-theme');
        paint();
    });
}());
