// The rules every workflow follows that changes memories. n8n Code nodes cannot import a file, so this block stands
// word for word in each of them, between the two markers; tests/workflow-memory-rules.test.ts compares them.
// >>> memory rules
const RULES_VERSION = '3.5.1';
const store = (method, path, body) => helpers.httpRequest({ method, url: `http://qdrant:6333/collections/${path}`,
  headers: { 'api-key': $env.QDRANT_API_KEY || '', 'Content-Type': 'application/json' }, body: JSON.stringify(body), json: true });
const isMissing = (e) => [e?.status, e?.statusCode, e?.httpCode, e?.response?.status, e?.cause?.response?.status].some((s) => Number(s) === 404);
const plainId = (v) => {
  const hex = String(v).trim().toLowerCase().replace(/^urn:uuid:/, '').replace(/[{}-]/g, '');
  return /^[0-9a-f]{32}$/.test(hex) ? hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5') : String(v);
};
// A delete notes what it deletes before it begins (audit_log, delete_started). Of these ids: which, and when it began.
// A log that does not exist has no notes. One that cannot be read is an error: then nothing may be changed.
async function deleteNotes(ids) {
  const notes = new Map(), wanted = new Set(ids.map(plainId)), all = [...wanted];
  for (let i = 0; i < all.length; i += 200) {
    for (let offset = null, seen = new Set(); ;) {
      const body = { limit: 1000, with_payload: true, with_vector: false, filter: { must: [
        { key: 'action', match: { value: 'delete_started' } }, { key: 'details.memory_ids', match: { any: all.slice(i, i + 200) } } ] } };
      if (offset !== null) body.offset = offset;
      let page;
      try { page = (await store('POST', 'audit_log/points/scroll', body)).result || {}; } catch (e) { if (isMissing(e)) return notes; throw e; }
      for (const p of page.points || []) for (const id of p.payload?.details?.memory_ids || []) {
        const at = Date.parse(p.payload.started_at);
        if (wanted.has(plainId(id)) && !(notes.get(plainId(id)) >= at)) notes.set(plainId(id), at);
      }
      offset = page.next_page_offset ?? null;
      if (offset === null) break;
      if (seen.has(offset)) throw new Error('Qdrant gave the same page twice: the notes of deletes could not be read to their end.');
      seen.add(offset);
    }
  }
  return notes;
}
// A memory made after the delete began, under the same id, is a new one.
const isBeingDeleted = (notes, id, payload) => notes.has(plainId(id)) && !(Date.parse(payload?.created_at) > notes.get(plainId(id)));
// The condition that a memory is as it was read, belongs to the same people, and was not pinned since. The store checks it as it writes.
const asRead = (point) => ({ must: [{ has_id: [point.id] }, ...['content', 'text', 'updated_at', 'copied_by', 'expires_at', 'unfinished_until', 'retired_by_rollback', 'owner', 'owner_assurance', 'visibility'].map((key) => {
  const v = point.payload?.[key];
  return v === undefined || v === null ? { is_empty: { key } } : { key, match: { value: v } };
})], must_not: [{ key: 'pinned', match: { value: true } }] });
// One record per workflow of the version that ran last, for the operator. Where n8n may not write to that collection, only the log of the run says so.
async function reportRun(id, workflow) {
  const put = () => store('PUT', 'workflow_runs/points?wait=true', { points: [{ id, vector: [1, 0, 0, 0], payload: { workflow, version: RULES_VERSION, ran_at: new Date().toISOString() } }] });
  try {
    try { await put(); } catch (e) { if (!isMissing(e)) throw e; await store('PUT', 'workflow_runs', { vectors: { size: 4, distance: 'Dot' } }); await put(); }
  } catch (e) { console.log(`workflow_runs: ${e.message}`); }
}
// <<< memory rules

// How a workflow lets the memory server copy a memory or store a text made from memories. The same: word for word in
// each Code node that uses it. The workflow chooses, the server writes. Without the server nothing is written.
// >>> server requests
const SERVER_VERSION = '3.5.1';
const SERVER = ($env.MEMORY_SERVER_URL || 'http://mcp-server:5681').replace(/\/+$/, '');
async function askServer(path, body) {
  let answer, why = 'gave no answer that can be read';
  try {
    answer = await helpers.httpRequest({ method: 'POST', url: `${SERVER}${path}`, json: true,
      headers: { 'x-api-key': $env.GOVERNANCE_API_KEY || '', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch (e) {
    const status = [e?.status, e?.statusCode, e?.httpCode, e?.response?.status, e?.cause?.response?.status].map(Number).find((s) => s >= 100);
    why = status ? `answered ${status}` : 'could not be reached';
  }
  if (answer !== null && typeof answer === 'object') return answer;
  throw new Error(`The memory server at ${SERVER} ${why} (${path}). The workflow does not write to the store in its place. Check that the server runs, that it and Qdrant have the versions in the administrator guide, and that MEMORY_SERVER_URL and GOVERNANCE_API_KEY are set for n8n.`);
}
// `items`: { id, reason }. Goes on with what is left only while the server answers; `problem` says what the run has to report at its end.
async function moveOnServer(workflow, move, items) {
  const out = { moved: 0, unchanged: 0, refused: 0, failed: 0, problem: null }, failedIds = [];
  for (let i = 0; i < items.length; i += 50) {
    const part = items.slice(i, i + 50);
    let r;
    try {
      r = await askServer('/memory/move', { workflow, version: SERVER_VERSION, move, items: part });
      if (!Array.isArray(r.results) || r.results.length !== part.length) throw new Error(`The memory server at ${SERVER} gave another answer than expected (/memory/move).`);
    } catch (e) {
      out.problem = `${move}: ${i} of ${items.length} memories were handled. ${e.message}`;
      return out;
    }
    for (const k of ['moved', 'unchanged', 'refused', 'failed']) out[k] += r[k];
    failedIds.push(...r.results.filter((x) => ['store_error', 'no_embedding'].includes(x.reason)).map((x) => `${x.id} (${x.reason})`));
  }
  if (failedIds.length > 0) out.problem = `${move}: ${failedIds.length} of ${items.length} memories failed, and nothing is lost: ${failedIds.slice(0, 10).join(', ')}. The next run tries them again.`;
  return out;
}
// sha256 of a text in UTF-8. A Code node may not have the crypto module.
function sha256(text) {
  const bytes = Array.from(unescape(encodeURIComponent(String(text).toWellFormed())), (c) => c.charCodeAt(0)), length = bytes.length * 8;
  const rot = (x, n) => (x >>> n) | (x << (32 - n)), H = [], K = [];
  for (let n = 2; K.length < 64; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
    if (!prime) continue;
    const frac = (x) => ((x - Math.floor(x)) * 4294967296) | 0;
    if (H.length < 8) H.push(frac(Math.sqrt(n)));
    K.push(frac(Math.cbrt(n)));
  }
  bytes.push(128);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 7; i >= 0; i--) bytes.push(Math.floor(length / 2 ** (i * 8)) & 255);
  for (let at = 0; at < bytes.length; at += 64) {
    const w = Array.from({ length: 16 }, (_, i) => (bytes[at + 4 * i] << 24) | (bytes[at + 4 * i + 1] << 16) | (bytes[at + 4 * i + 2] << 8) | bytes[at + 4 * i + 3]);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], b = w[i - 2];
      w[i] = (w[i - 16] + (rot(a, 7) ^ rot(a, 18) ^ (a >>> 3)) + w[i - 7] + (rot(b, 17) ^ rot(b, 19) ^ (b >>> 10))) | 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t = (h + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const u = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      [h, g, f, e, d, c, b, a] = [g, f, e, (d + t) | 0, c, b, a, (t + u) | 0];
    }
    [a, b, c, d, e, f, g, h].forEach((x, i) => { H[i] = (H[i] + x) | 0; });
  }
  return H.map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
}
// Stores `text`, made from `points`, only while each of them is as it was read. kind: compaction (they go), principle (they stay).
const deriveOnServer = (workflow, kind, text, points) => askServer('/memory/derive', { workflow, version: SERVER_VERSION, kind, text,
  sources: points.map((p) => ({ id: String(p.id), content_sha256: sha256(p.payload.content) })) });
// <<< server requests

// How a workflow that cannot tell people apart refuses to run in team mode (docs/TEAM-MEMORY.md): a Code node after each
// trigger. The same: word for word. tests/team-mode.test.mjs in this folder says which workflows refuse and why the others may run.
// >>> team mode
// Team mode: BPM_TEAM or BPM_PERSON says so, or a record in the store has an owner (the settings may not reach n8n).
// The collections are those of init/n8n-qdrant-collections.txt.
function teamSetting() {
  let mode, person;
  try { [mode, person] = [$env.BPM_TEAM, $env.BPM_PERSON].map((v) => String(v || '').trim()); }
  catch { throw new Error('The workflow did not run: n8n does not let it read BPM_TEAM. Set N8N_BLOCK_ENV_ACCESS_IN_NODE to "false" for n8n, as docker-compose.yml does.'); }
  return !['', 'off'].includes(mode.toLowerCase()) || person !== '';
}
async function teamMode() {
  if (teamSetting()) return true;
  const missing = (e) => [e?.status, e?.statusCode, e?.httpCode, e?.response?.status, e?.cause?.response?.status].some((s) => Number(s) === 404);
  const collections = 'agent_identities audit_log benchmark_runs benchmarks causal_analysis claude_memories compliance_trends consolidation_cycles discovered_skills episodes learnings memories_cold memories_hot memories_warm memory_links nhi_lifecycle obsidian_docs pheromone_trails predictive_patterns procedures session_recordings short_term_memory trajectories working_memory world_model'.split(' ');
  for (const name of collections) {
    let points;
    try {
      points = (await helpers.httpRequest({ method: 'POST', url: `http://qdrant:6333/collections/${name}/points/scroll`, headers: { 'api-key': $env.QDRANT_API_KEY || '', 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 1, with_payload: ['owner'], with_vector: false, filter: { must_not: [{ is_empty: { key: 'owner' } }] } }), json: true })).result.points;
      if (!Array.isArray(points)) throw new Error('no points');
    } catch (e) {
      if (missing(e)) continue; // no such collection: nothing in it
      throw new Error('The workflow did not run: the store could not be read to see whether several people use it.');
    }
    if (points.length > 0) return true;
  }
  return false;
}
// A workflow with this check reads the memories of everybody, and what it writes or sends does not say whose they were.
async function refuseInTeamMode() {
  if (await teamMode()) throw new Error('This workflow does not run in team mode: it would mix the memories of several people, or show teammates what is private. Deactivate it. (Private memories are hidden from teammates, not encrypted: whoever runs the server can read them.)');
}
// <<< team mode

// How a workflow that answers a person asks the memory server in that person's name: with the key they sent, never with one
// of n8n's. The same: word for word.
// >>> own key
// Gives { status, json }. 401: no key, or none the server knows. 403: a key of n8n itself, or one that may not do this. 502: no answer.
async function askWithOwnKey(key, method, path, body) {
  if (typeof key !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(key)) return { status: 401 };
  if (['WEBHOOK_API_KEY', 'GOVERNANCE_API_KEY', 'BPM_WORKFLOW_KEY', 'QDRANT_API_KEY'].some((name) => $env[name] === key)) return { status: 403 };
  try {
    const json = await helpers.httpRequest({ method, url: `${($env.MEMORY_SERVER_URL || 'http://mcp-server:5681').replace(/\/+$/, '')}${path}`, json: true,
      headers: { 'x-api-key': key, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return json !== null && typeof json === 'object' ? { status: 200, json } : { status: 502 };
  } catch (e) {
    const status = [e?.status, e?.statusCode, e?.httpCode, e?.response?.status, e?.cause?.response?.status].map(Number).find((s) => s >= 100);
    return { status: [400, 401, 403].includes(status) ? status : 502 };
  }
}
const REFUSALS = {
  400: ['Invalid request', 'The memory server does not accept this request.'],
  401: ['Unauthorized', 'Invalid or missing API key'],
  403: ['Refused', 'In team mode this needs your own key, the one that your entry in the access policy names, and that entry has to allow it (docs/TEAM-MEMORY.md).'],
  502: ['Unavailable', 'The memory server gave no usable answer.'],
};
// <<< own key

// How a workflow works in team mode (docs/TEAM-MEMORY.md): not on the store, but through the memory server, for one group of
// records at a time. A group has one owner, one visibility and one project; the server decides whose a result is and who sees it.
// The same: word for word in the Code node after each trigger. With one person that node passes its items on, and the rest of
// the workflow runs as it always did. In team mode it does the work itself.
// >>> team groups
const TEAM_VERSION = '1.0.0';
const TEAM_SERVER = ($env.MEMORY_SERVER_URL || 'http://mcp-server:5681').replace(/\/+$/, '');
// n8n ends a Code node after this time (N8N_RUNNERS_TASK_TIMEOUT, in seconds). A run stops earlier by itself and says so.
const TEAM_ENDS = Date.now() + (Number($env.N8N_RUNNERS_TASK_TIMEOUT) || 300) * 800;
const timeLeft = () => TEAM_ENDS - Date.now();
const stopRun = (message) => Object.assign(new Error(message), { stopsRun: true });
const answeredWith = (e) => [e?.status, e?.statusCode, e?.httpCode, e?.response?.status, e?.cause?.response?.status].map(Number).find((s) => s >= 100);
// No error message has a text of a memory in it: n8n shows them to everybody who may open it.
async function asWorkflow(path, body) {
  const key = String($env.BPM_WORKFLOW_KEY || '').trim();
  if (key === '') throw stopRun('The workflow did not run. In team mode it needs BPM_WORKFLOW_KEY, the same value for the memory server and for n8n (docs/TEAM-MEMORY.md).');
  let answer;
  try {
    answer = await helpers.httpRequest({ method: 'POST', url: `${TEAM_SERVER}${path}`, json: true, timeout: Math.max(timeLeft(), 1000),
      headers: { 'x-api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch (e) {
    const status = answeredWith(e);
    if (status === undefined) throw stopRun(`The memory server at ${TEAM_SERVER} could not be reached or gave no answer in time (${path}). The workflow does not read the store in its place.`);
    if (status === 401) throw stopRun('The memory server does not take BPM_WORKFLOW_KEY. Both need the same value, 32 characters or more, that is no other key; the log of the memory server says what is wrong with it.');
    if (status === 404) throw stopRun(`The memory server at ${TEAM_SERVER} does not know ${path}: it is older than this workflow. Update it.`);
    if (status === 409) throw stopRun('The memory server is not in team mode, or its team settings are wrong; its log says which. n8n is in team mode: BPM_TEAM has to be the same for both.');
    throw new Error(`The memory server answered ${status} (${path})`);
  }
  if (answer !== null && typeof answer === 'object') return answer;
  throw new Error(`The memory server gave no answer that can be read (${path})`);
}
// Runs `work` for one group after the other; a group that fails does not stop the others. In another order every day.
// `turns`: the work has a limit, and a group that has no turn today waits for another day. Without it, that is a failure.
async function inEachGroup(workflow, kind, collections, work, { turns = false } = {}) {
  const run = { workflow, version: TEAM_VERSION };
  const list = await asWorkflow('/workflow/groups', { kind, collections });
  if (!Array.isArray(list.groups)) throw stopRun('The memory server gave another answer than expected (/workflow/groups).');
  const out = { groups: list.groups.length, done: 0, failed: 0, waiting: 0 }, reasons = new Set();
  for (const { group, counts } of list.groups) {
    if (timeLeft() < 5000) { out.waiting++; continue; }
    const call = (path, body) => asWorkflow(path, { ...run, group, ...body });
    const problems = [];
    const api = {
      group, counts, total: list.groups.length,
      // The first `max` records of a collection.
      async read(collection, max) {
        const records = [];
        for (let offset; records.length < max;) {
          const page = await call('/workflow/read', { collection, limit: Math.min(500, max - records.length), ...(offset === undefined ? {} : { offset }) });
          if (!Array.isArray(page.records)) throw new Error('The memory server gave another answer than expected (/workflow/read)');
          records.push(...page.records);
          if (page.next_offset === null || page.next_offset === undefined) break;
          offset = page.next_offset;
        }
        return records;
      },
      // stored, unchanged, held (a person decides about it) or refused (a source was changed meanwhile: the next run sees it anew).
      write: (what, fields, sources = []) => call('/workflow/write', { kind: what, fields, sources: sources.slice(0, 500).map((s) => ({ id: String(s.id), digest: s.digest })) }),
      report: (action, details) => api.write('report', { action, details }),
      tool: async (tool, args) => {
        const answer = await call('/tools/call', { tool, args });
        let result = null;
        try { result = JSON.parse((answer.content || []).map((c) => c.text || '').join('')); } catch {}
        if (answer.isError || result === null) throw new Error(`The tool ${tool} failed`);
        return result;
      },
      // `items`: { id, reason }. A memory that the server could not store is a problem of the group; the others are moved.
      async move(move, items) {
        const sum = { moved: 0, unchanged: 0, refused: 0, failed: 0 };
        for (let i = 0; i < items.length; i += 50) {
          const r = await call('/memory/move', { move, items: items.slice(i, i + 50).map((x) => ({ id: String(x.id), reason: x.reason })) });
          for (const k of Object.keys(sum)) sum[k] += Number(r[k]) || 0;
        }
        if (sum.failed > 0) problems.push(`${move}: ${sum.failed} memories failed, and nothing is lost`);
        return sum;
      },
      async derive(what, text, sources) {
        const r = await call('/memory/derive', { kind: what, text, sources: sources.map((s) => ({ id: String(s.id), content_sha256: s.content_sha256 })) });
        if (r.result === 'held') problems.push(`${what}: a text waits in quarantine`);
        if (r.result === 'refused') problems.push(`${what}: refused, because ${r.reason === 'text_left_out' ? 'the text does not hold the whole text of every memory' : 'a memory was changed meanwhile or another text is stored for them already'}`);
        if ((r.kept || []).length > 0 && r.result === 'stored') problems.push(`${what}: ${r.kept.length} originals are still there`);
        return r;
      },
    };
    try { await work(api); } catch (e) {
      if (e.stopsRun) throw e;
      problems.push(/^The (memory server|tool|language model) /.test(e.message) ? e.message : `an error in the workflow (${e.name})`);
    }
    if (problems.length > 0) { out.failed++; problems.forEach((p) => reasons.add(p)); } else out.done++;
  }
  const missed = out.failed + (turns ? 0 : out.waiting);
  if (missed === 0) return out;
  await asWorkflow('/workflow/system', { ...run, job: 'run_failed', step: 'groups', failed_groups: missed, groups: out.groups }).catch(() => {}); // the run fails anyway
  throw new Error([`${missed} of ${out.groups} groups were not finished; the others are done, and the next run tries again.`, ...[...reasons].slice(0, 5),
    ...(out.waiting > 0 && !turns ? ['The time ran out: raise N8N_RUNNERS_TASK_TIMEOUT for n8n.'] : [])].join(' '));
}
// Who starts a run by its web address has to know WEBHOOK_API_KEY.
function askedWithKey(headers) {
  const key = String($env.WEBHOOK_API_KEY || '');
  if (key === '') throw new Error('The workflow did not run. In team mode a start by web address needs WEBHOOK_API_KEY for n8n.');
  if (String(headers?.['x-api-key'] || '') !== key) throw new Error('The workflow did not run: the request had no valid x-api-key header.');
}
const daysAgo = (time) => (Date.now() - new Date(time || 0).getTime()) / 86400000;
// The texts of a list that is not always one.
const textsOf = (v) => (Array.isArray(v) ? v : []).filter((x) => typeof x === 'string' && x !== '');
// <<< team groups
