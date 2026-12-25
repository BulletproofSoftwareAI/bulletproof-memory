// Team mode only (docs/TEAM-MEMORY.md): every request of a page says for whom the page was
// made, so an answer for somebody else who signed in since is not shown in it.
(function() {
    var send = window.fetch.bind(window), told = '';

    // `empty`: nothing of the page stays readable. `address`: where its button leads, else it reloads.
    function tell(text, empty, address) {
        if (told === 'emptied' || (told && !empty)) return;
        told = empty ? 'emptied' : 'signed out';
        var bar = document.createElement('div');
        bar.setAttribute('role', 'alert');
        bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:200;background:#b91c1c;color:#fff;padding:12px 16px;font-size:14px;display:flex;gap:12px;justify-content:center;align-items:center';
        bar.appendChild(document.createTextNode(text));
        var go = document.createElement('button');
        go.className = 'btn';
        go.textContent = address ? 'Sign in' : 'Reload';
        go.addEventListener('click', function() { if (address) location.href = address; else location.reload(); });
        bar.appendChild(go);
        if (empty) document.body.replaceChildren();
        document.body.appendChild(bar);
    }

    // A page that opens tells the other tabs of this browser for which sign-in it was made: an idle one asks nothing.
    var tabs = new BroadcastChannel('bpm-page'), OUT = 'signed out';
    tabs.addEventListener('message', function(e) {
        if (e.data === OUT) tell('You signed out in another tab.', true, BASE + '/login');
        else if (e.data !== PAGE) tell('There is a new sign-in in this browser. Reload.', true);
    });
    document.addEventListener('DOMContentLoaded', function() { tabs.postMessage(PAGE); });

    window.fetch = function(address, options) {
        options = options || {};
        var headers = new Headers(options.headers || {});
        headers.set('x-bpm-page', PAGE);
        return send(address, Object.assign({}, options, { headers: headers })).then(function(answer) {
            // The sign-in ended by itself: the page stays, with a text being typed.
            if (answer.status === 401) tell('You are signed out.', false, BASE + '/login');
            if (answer.status === 409) {
                answer.clone().json().then(function(b) { if (b.other_person) tell(b.error, true); }).catch(function() { });
            }
            return answer;
        });
    };

    document.addEventListener('DOMContentLoaded', function() {
        var out = document.getElementById('logout'), all = document.getElementById('logout-everywhere');
        if (!out || !all) return;
        out.addEventListener('click', function() { tabs.postMessage(OUT); });
        all.addEventListener('click', function() {
            if (!confirm('Sign out in every browser where you are signed in with a key?')) return;
            fetch(BASE + '/logout/everywhere', { method: 'POST' })
                .then(function(r) { if (r.ok) { tabs.postMessage(OUT); location.href = BASE + '/login'; } else if (r.status !== 401 && r.status !== 409) alert('You are still signed in. Try again.'); })
                .catch(function() { alert('Network error. You are still signed in.'); });
        });
    });
})();

// The Share and Take back buttons of a memory (memories.html). `row`: where they go; `close`: closes its window.
function addSharing(m, row, close) {
    function add(path, label, question) {
        var btn = document.createElement('button');
        btn.className = 'btn btn-ghost';
        btn.textContent = label;
        btn.addEventListener('click', function() { if (confirm(question)) change(path, label, btn); });
        row.appendChild(btn);
    }
    function change(path, label, btn) {
        btn.disabled = true;
        btn.textContent = label + '...';
        fetch(BASE + '/api/memories/' + encodeURIComponent(m.id) + '/' + path, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content_sha256: m.content_sha256 }),
        })
            .then(function(r) { return r.json().then(function(b) { return { status: r.status, body: b }; }); })
            .then(function(res) {
                btn.disabled = false;
                btn.textContent = label;
                if (res.status === 200) {
                    if (res.body.note) alert(res.body.note);
                    close();
                    loadMemories(currentPage);
                } else if (res.body.incomplete && confirm((res.body.error || res.body.note || 'Not everything was changed.') + '\n\nTry again?')) {
                    change(path, label, btn);
                } else if (!res.body.incomplete && !res.body.other_person) {
                    alert('Error: ' + (res.body.error || 'Unknown error'));
                }
            })
            .catch(function() { btn.disabled = false; btn.textContent = label; alert('Network error'); });
    }
    if (m.may && m.may.share) {
        add('share', 'Share', (m.project === 'global' ? 'Everybody' : 'Everybody who may read ' + m.project) + ' will see this memory and its notes.');
    }
    if (m.may && m.may.take_back && m.sharing && m.sharing.shared) {
        add('take-back', 'Take back', 'Teammates no longer find it. What they have read, or copied into their own memories, stays.');
    }
}
