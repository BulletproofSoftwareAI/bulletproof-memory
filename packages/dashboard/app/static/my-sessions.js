// The past sessions of the person who is signed in (sessions.html, team mode).
// What a session holds is untrusted text: it is set with textContent, never parsed as HTML.
(function() {
    var box = document.getElementById('my-sessions'), query = document.getElementById('session-query');

    function el(tag, text) {
        var e = document.createElement(tag);
        if (text != null) e.textContent = String(text);
        return e;
    }

    function table(names, rows, open) {
        var wrap = el('div'), t = el('table'), head = el('thead'), body = el('tbody'), hr = el('tr');
        wrap.className = 'table-wrap';
        names.forEach(function(n) { hr.appendChild(el('th', n)); });
        head.appendChild(hr);
        rows.forEach(function(r) {
            var tr = el('tr');
            r.cells.forEach(function(c) { tr.appendChild(el('td', c)); });
            var td = el('td'), b = el('button', 'Read');
            b.className = 'btn btn-ghost';
            b.addEventListener('click', function() { open(r.id, r.turn); });
            td.appendChild(b);
            tr.appendChild(td);
            body.appendChild(tr);
        });
        t.appendChild(head);
        t.appendChild(body);
        wrap.appendChild(t);
        return wrap;
    }

    function ask(path, body) {
        return fetch(BASE + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}).then(function(r) {
            return r.json().then(function(b) {
                if (!r.ok) throw new Error(b.error || 'Your past sessions could not be read.');
                return b;
            });
        });
    }

    function failed(err) { box.replaceChildren(el('p', err.message || 'Your past sessions could not be read.')); }

    function list() {
        var words = query.value.trim();
        // The words go in the body: a web server's log keeps every address.
        ask('/api/my-sessions', words ? { query: words } : null).then(function(b) {
            var rows = words
                ? (b.hits || []).map(function(h) { return { id: h.session_id, turn: h.turn, cells: [h.date, h.project, h.snippet] }; })
                : (b.sessions || []).map(function(s) { return { id: s.session_id, cells: [s.date, s.project, s.turns] }; });
            // jsonl, the files on the server's disk, is never read for a person; the other two are in Postgres.
            var unread = ['summary', 'transcript'].some(function(s) { return ((b.sources || {})[s] || {}).status === 'unavailable'; });
            if (!rows.length && unread) throw new Error('Your past sessions could not be read.');
            if (!rows.length) box.replaceChildren(el('p', words ? 'No session of yours has these words.' : 'No past session is stored for you yet.'));
            else box.replaceChildren(table(words ? ['Date', 'Project', 'Text', ''] : ['Date', 'Project', 'Turns', ''], rows, read));
            if (unread) box.appendChild(el('p', 'Some of your past sessions could not be read.'));
        }).catch(failed);
    }

    function read(id, turn) {
        ask('/api/my-sessions/' + encodeURIComponent(id) + (turn ? '?from_turn=' + turn : '')).then(function(b) {
            var back = el('button', 'Back to the list'), turns = b.turns || [];
            back.className = 'btn btn-ghost';
            back.addEventListener('click', list);
            box.replaceChildren(back);
            turns.forEach(function(t) {
                box.appendChild(el('h4', t.role));
                var text = el('div', t.text);
                text.style.cssText = 'white-space:pre-wrap;word-break:break-word;margin-bottom:12px;font-size:13px';
                box.appendChild(text);
                if (t.cut) box.appendChild(el('p', 'This turn is longer; the rest is not shown.'));
            });
            // A server from before `more` and `cut` says only `truncated`.
            if ((b.more || (b.truncated && !turns.some(function(t) { return t.cut; }))) && turns.length) {
                var more = el('button', 'Next part');
                more.className = 'btn btn-ghost';
                more.addEventListener('click', function() { read(id, turns[turns.length - 1].index + 1); });
                box.appendChild(more);
            }
        }).catch(failed);
    }

    document.getElementById('session-search').addEventListener('click', list);
    query.addEventListener('keydown', function(e) { if (e.key === 'Enter') list(); });
    list();
})();
