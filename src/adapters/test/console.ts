/**
 * Test adapter web console — a localhost-only rehearsal UI.
 *
 * node:http only (zero dependencies). The server binds 127.0.0.1 on the port
 * the adapter config names and is started **only** when `channels.test` is
 * enabled *and* `console.enabled` is true. There is no autostart path from any
 * live config: the adapter itself refuses to start unless the test channel is
 * explicitly enabled.
 *
 * Endpoints
 *   GET  /            → the page
 *   GET  /api/state   → caps, knobs, stats, messages, events
 *   POST /api/knobs   → merge a partial settings object and return the state
 *   POST /api/inbound → synthesize an Inbound through AdapterCtx.onInbound
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

export interface ConsoleHooks {
  snapshot(): unknown
  update(partial: unknown): unknown
  inbound(input: Record<string, unknown>): unknown
  /** Bounded gateway log lines (test-only; absent on old adapters). */
  logs?(limit?: number): unknown
  /** Live session trace for the console's room. */
  trace?(): unknown
  /** Store real bytes and return a FileRef. */
  upload?(input: Record<string, unknown>): unknown
  /** Synthesize a Telegram-style button tap. */
  callback?(value: string): unknown
}

export interface ConsoleOptions {
  /** 0 chooses an ephemeral port. Host is always 127.0.0.1. */
  port: number
  log?: { info(msg: string): void; warn(msg: string): void }
}

export interface ConsoleHandle {
  url: string
  port: number
  close(): Promise<void>
}

const MAX_BODY_BYTES = 256 * 1024

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = `${JSON.stringify(value)}\n`
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  })
  res.end(body)
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "cache-control": "no-store",
  })
  res.end(html)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error("request body too large")
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString("utf8")
  if (text.trim() === "") return {}
  return JSON.parse(text) as unknown
}

/**
 * Start the console. Resolves with the bound URL; rejects only on a bind
 * failure (a busy port is a config error the operator can see and fix).
 */
export async function startConsole(
  hooks: ConsoleHooks,
  options: ConsoleOptions,
): Promise<ConsoleHandle> {
  const server = createServer((req, res) => {
    void handle(req, res, hooks, options).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: message })
      else res.end()
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen({ host: "127.0.0.1", port: options.port }, () => {
      server.off("error", reject)
      resolve()
    })
  })

  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : options.port
  const url = `http://127.0.0.1:${port}/`

  return {
    url,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        // Safety valve: a hung keep-alive connection must not hold shutdown.
        const timer = setTimeout(() => {
          server.closeAllConnections?.()
          resolve()
        }, 1_000)
        timer.unref?.()
      }),
  }
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  hooks: ConsoleHooks,
  options: ConsoleOptions,
): Promise<void> {
  const method = req.method ?? "GET"
  const url = new URL(req.url ?? "/", "http://127.0.0.1")

  if (method === "GET" && url.pathname === "/") {
    sendHtml(res, PAGE)
    return
  }
  if (method === "GET" && url.pathname === "/api/state") {
    sendJson(res, 200, { ok: true, state: hooks.snapshot() })
    return
  }
  if (method === "POST" && url.pathname === "/api/knobs") {
    const body = await readJsonBody(req)
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: "expected a JSON object" })
      return
    }
    options.log?.info("test console: knobs updated")
    sendJson(res, 200, { ok: true, state: hooks.update(body) })
    return
  }
  if (method === "POST" && url.pathname === "/api/inbound") {
    const body = await readJsonBody(req)
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: "expected a JSON object" })
      return
    }
    sendJson(res, 200, { ok: true, inbound: hooks.inbound(body as Record<string, unknown>) })
    return
  }
  if (method === "GET" && url.pathname === "/api/logs") {
    const limit = Number.parseInt(url.searchParams.get("limit") ?? "200", 10)
    sendJson(res, 200, { ok: true, logs: hooks.logs?.(Number.isFinite(limit) ? limit : 200) ?? [] })
    return
  }
  if (method === "GET" && url.pathname === "/api/trace") {
    sendJson(res, 200, { ok: true, trace: (await hooks.trace?.()) ?? null })
    return
  }
  if (method === "POST" && url.pathname === "/api/upload") {
    const body = await readJsonBody(req)
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: "expected a JSON object" })
      return
    }
    if (hooks.upload === undefined) {
      sendJson(res, 501, { ok: false, error: "uploads are not supported by this adapter" })
      return
    }
    sendJson(res, 200, { ok: true, file: hooks.upload(body as Record<string, unknown>) })
    return
  }
  if (method === "POST" && url.pathname === "/api/callback") {
    const body = await readJsonBody(req)
    const value = typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>).value
      : undefined
    if (typeof value !== "string" || value === "") {
      sendJson(res, 400, { ok: false, error: "expected {value:string}" })
      return
    }
    if (hooks.callback === undefined) {
      sendJson(res, 501, { ok: false, error: "callbacks are not supported by this adapter" })
      return
    }
    sendJson(res, 200, { ok: true, inbound: hooks.callback(value) })
    return
  }

  sendJson(res, 404, { ok: false, error: `no route for ${method} ${url.pathname}` })
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Waseet test channel</title>
<style>
  :root { color-scheme: dark; --bg:#101418; --panel:#171d23; --line:#2a333c; --ink:#dbe4ec; --muted:#8a98a6; --in:#4fc3f7; --out:#a5e075; --warn:#ffb74d; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:14px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace; }
  header { padding:12px 16px; border-bottom:1px solid var(--line); display:flex; gap:12px; align-items:baseline; }
  header h1 { font-size:15px; margin:0; letter-spacing:.04em; }
  header span { color:var(--muted); font-size:12px; }
  main { display:grid; grid-template-columns: minmax(0,1fr) 380px; min-height:calc(100vh - 49px); }
  #chat { padding:16px; overflow:auto; max-height:calc(100vh - 49px); }
  aside { border-left:1px solid var(--line); padding:16px; overflow:auto; max-height:calc(100vh - 49px); background:var(--panel); }
  h2 { font-size:12px; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); margin:18px 0 8px; }
  h2:first-child { margin-top:0; }
  .bubble { border:1px solid var(--line); border-radius:8px; padding:8px 10px; margin:0 0 8px; max-width:760px; white-space:pre-wrap; word-break:break-word; }
  .bubble.in { border-left:3px solid var(--in); }
  .bubble.out { border-left:3px solid var(--out); margin-left:auto; }
  .bubble.drop { border-left:3px solid var(--warn); opacity:.6; }
  .meta { color:var(--muted); font-size:11px; margin-bottom:4px; }
  .tag { display:inline-block; border:1px solid var(--line); border-radius:99px; padding:0 6px; margin-left:6px; font-size:10px; }
  label { display:block; color:var(--muted); font-size:11px; margin:8px 0 2px; }
  input[type=text], input[type=number], select, textarea { width:100%; background:#0c1014; color:var(--ink); border:1px solid var(--line); border-radius:5px; padding:5px 6px; font:inherit; }
  input[type=checkbox] { margin-right:6px; }
  .row { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
  .checks { display:grid; grid-template-columns:1fr 1fr; gap:4px 10px; margin-top:6px; }
  .checks label { display:flex; align-items:center; margin:0; color:var(--ink); font-size:12px; }
  button { background:#1f6feb; color:#fff; border:0; border-radius:5px; padding:7px 12px; font:inherit; cursor:pointer; }
  button.secondary { background:#2a333c; }
  button:hover { filter:brightness(1.1); }
  .actions { display:flex; gap:8px; margin-top:12px; }
  #stats { color:var(--muted); font-size:11px; white-space:pre-wrap; }
  .err { color:#ff8a80; }
  .logline { font-size:11px; white-space:pre-wrap; word-break:break-word; color:var(--muted); padding:1px 0; }
  .logline.warn { color:var(--warn); }
  .logline.error { color:#ff8a80; }
  .tg { border:1px solid var(--line); border-radius:6px; padding:8px 10px; margin:6px 0; background:#0c1014; }
  .tg p { margin:0 0 6px; }
  .tg code, .tg pre { background:#1b232b; padding:4px 6px; border-radius:4px; }
  hr { border:0; border-top:1px solid var(--line); margin:16px 0; }
</style>
</head>
<body>
<header><h1>Waseet · test channel</h1><span id="hint">localhost only · synthetic Inbound via AdapterCtx.onInbound</span></header>
<main>
  <section id="chat">
    <h2>Conversation</h2>
    <div id="messages"></div>
    <h2>Telegram preview</h2>
    <div id="preview"></div>
    <h2>Logs</h2>
    <div id="logs"></div>
    <h2>Trace</h2>
    <div id="trace"></div>
    <h2>Event log</h2>
    <div id="events"></div>
  </section>
  <aside>
    <h2>Composer (inbound)</h2>
    <label>text</label><textarea id="cText" rows="3">hello from the test console</textarea>
    <div class="row"><div><label>channel</label><input id="cChannel" type="text" value="console-room"></div><div><label>kind</label><select id="cKind"><option>dm</option><option>group</option><option>botroom</option></select></div></div>
    <div class="row"><div><label>threadId</label><input id="cThread" type="text" value="console" placeholder="console = dedicated lane"></div><div><label>threadKind</label><select id="cThreadKind"><option value="">—</option><option selected>forum</option><option>dm</option></select></div></div>
    <div class="checks">
      <label><input id="cMentions" type="checkbox">mentionsBot</label>
      <label><input id="cFile" type="checkbox">FileRef</label>
    </div>
    <div class="row"><div><label>file name</label><input id="cName" type="text" value="probe.png"></div><div><label>mime</label><input id="cMime" type="text" value="image/png"></div></div>
    <div class="actions"><button id="send">Send inbound</button></div>

    <hr>
    <h2>Upload real bytes</h2>
    <input id="cUpload" type="file">
    <label>caption</label><input id="cCaption" type="text" placeholder="optional caption">
    <div class="actions"><button id="sendUpload">Send with upload</button></div>

    <hr>
    <h2>Capabilities</h2>
    <div class="checks" id="capsChecks"></div>
    <div class="row"><div><label>maxLen</label><input id="kMaxLen" type="number" min="512"></div><div><label>markdown</label><select id="kMarkdown"><option>none</option><option>limited</option><option>full</option></select></div></div>

    <h2>Fault knobs</h2>
    <div class="row">
      <div><label>latencyMs</label><input id="kLatency" type="number" min="0"></div>
      <div><label>jitterMs</label><input id="kJitter" type="number" min="0"></div>
      <div><label>dropRate 0..1</label><input id="kDrop" type="number" min="0" max="1" step="0.05"></div>
      <div><label>duplicateRate 0..1</label><input id="kDup" type="number" min="0" max="1" step="0.05"></div>
      <div><label>maxSendsPerSec (0=off)</label><input id="kSends" type="number" min="0"></div>
      <div><label>maxEditsPerSec (0=off)</label><input id="kEdits" type="number" min="0"></div>
      <div><label>coalesceMs</label><input id="kCoalesce" type="number" min="0"></div>
      <div><label>maxRetries</label><input id="kRetries" type="number" min="0"></div>
    </div>
    <div class="row">
      <div><label>direction</label><select id="kDirection"><option>both</option><option>inbound</option><option>outbound</option></select></div>
      <div><label>rateLimitMode</label><select id="kRateMode"><option>queue</option><option>error</option></select></div>
    </div>
    <label>editMode</label><select id="kEditMode"><option>edit</option><option>draft</option><option>append</option><option>none</option></select>
    <label>failures JSON ([{at,kind,retryAfterSec}])</label><textarea id="kFailures" rows="3">[]</textarea>
    <div class="actions"><button id="apply">Apply knobs</button><button id="reload" class="secondary">Refresh</button></div>
    <p id="err" class="err"></p>
    <h2>Stats</h2>
    <div id="stats"></div>
  </aside>
</main>
<script>
(function () {
  var CAP_KEYS = ['edit','buttons','threads','files','fileOut','typing','draft'];
  var state = null;

  function el(id) { return document.getElementById(id); }
  function num(id) { var n = Number(el(id).value); return Number.isFinite(n) ? n : 0; }
  function checked(id) { return el(id).checked; }

  function bubble(cls, meta, text) {
    var div = document.createElement('div');
    div.className = 'bubble ' + cls;
    var m = document.createElement('div'); m.className = 'meta'; m.textContent = meta;
    var t = document.createElement('div'); t.textContent = text;
    div.appendChild(m); div.appendChild(t);
    return div;
  }

  function renderMessages(s) {
    var host = el('messages'); host.textContent = '';
    var messages = (s.messages || []).slice().sort(function (a,b) { return (a.at || 0) - (b.at || 0); });
    if (messages.length === 0) { host.appendChild(bubble('out', 'outbound', '(nothing delivered yet)')); }
    messages.forEach(function (m) {
      var meta = 'out · ' + m.ref + ' · ' + new Date(m.at).toLocaleTimeString() + (m.editedAt ? ' · edited' : '');
      var div = bubble('out', meta, m.text);
      if (m.buttons && m.buttons.length > 0) {
        var row = document.createElement('div'); row.className = 'actions';
        m.buttons.forEach(function (b) {
          var btn = document.createElement('button'); btn.textContent = b.label;
          btn.addEventListener('click', function () { void sendCallback(b.value); });
          row.appendChild(btn);
        });
        div.appendChild(row);
      }
      host.appendChild(div);
    });
    renderPreview(messages);
  }

  function renderPreview(messages) {
    var host = el('preview'); host.textContent = '';
    if (messages.length === 0) { host.appendChild(bubble('out', 'telegram preview', '(nothing delivered yet)')); return; }
    messages.slice(-20).forEach(function (m) {
      var wrap = document.createElement('div'); wrap.className = 'bubble out';
      var meta = document.createElement('div'); meta.className = 'meta';
      meta.textContent = 'chunks ' + (m.chunks || 1) + ' · ' + (m.text || '').length + ' chars';
      var rendered = document.createElement('div'); rendered.className = 'tg';
      rendered.innerHTML = m.html || '';
      var raw = document.createElement('pre'); raw.textContent = m.text || '';
      wrap.appendChild(meta); wrap.appendChild(rendered); wrap.appendChild(raw);
      host.appendChild(wrap);
    });
  }

  async function refreshLogs() {
    try {
      var res = await fetch('/api/logs?limit=300');
      var body = await res.json();
      if (!body.ok) return;
      var host = el('logs'); host.textContent = '';
      (body.logs || []).forEach(function (e) {
        var line = document.createElement('div');
        line.className = 'logline ' + (e.level || 'info');
        line.textContent = new Date(e.at).toLocaleTimeString() + ' ' + e.level + ' ' + e.msg +
          (e.fields ? ' ' + JSON.stringify(e.fields) : '');
        host.appendChild(line);
      });
      host.scrollTop = host.scrollHeight;
    } catch (err) { /* keep the last view */ }
  }

  async function refreshTrace() {
    try {
      var res = await fetch('/api/trace');
      var body = await res.json();
      var trace = body.trace;
      var host = el('trace'); host.textContent = '';
      if (!trace) { host.appendChild(bubble('drop', 'trace', '(no active session yet)')); return; }
      host.appendChild(bubble('out', 'session ' + trace.sessionID + ' · ' + trace.messageCount + ' messages',
        (trace.toolCalls || []).length + ' tool call(s)'));
      (trace.toolCalls || []).forEach(function (call) {
        var div = bubble('out', call.name + ' · ' + call.status +
          (call.durationMs !== undefined ? ' · ' + call.durationMs + 'ms' : ''),
          (call.inputGist || '') + (call.error ? '\nerror: ' + call.error : ''));
        host.appendChild(div);
      });
      if (trace.finalText) host.appendChild(bubble('out', 'final answer', trace.finalText));
    } catch (err) { /* keep the last view */ }
  }

  async function sendCallback(value) {
    try {
      await fetch('/api/callback', {
        method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({ value: value })
      });
      setTimeout(refresh, 200);
    } catch (err) { el('err').textContent = String(err); }
  }

  function readBase64(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { var s = String(reader.result); resolve(s.slice(s.indexOf(',') + 1)); };
      reader.onerror = function () { reject(new Error('read failed')); };
      reader.readAsDataURL(file);
    });
  }

  function renderEvents(s) {
    var host = el('events'); host.textContent = '';
    var events = (s.events || []).slice(-120);
    events.forEach(function (e) {
      var dir = e.dir === 'in' ? 'in' : (e.type && e.type.indexOf('dropped') >= 0 ? 'drop' : 'out');
      var meta = e.dir + ' · ' + e.type + ' · ' + new Date(e.at).toLocaleTimeString() + (e.room ? ' · ' + e.room : '');
      var text = e.text || '';
      if (e.file) text += (text ? ' ' : '') + '[file ' + (e.file.name || e.file.id || '?') + ']';
      if (e.draftId !== undefined) text = '(draft ' + e.draftId + ') ' + text;
      host.appendChild(bubble(dir, meta, text || '(no text)'));
    });
  }

  function renderCaps(s) {
    var host = el('capsChecks'); host.textContent = '';
    CAP_KEYS.forEach(function (key) {
      var label = document.createElement('label');
      var box = document.createElement('input'); box.type = 'checkbox'; box.id = 'cap_' + key; box.checked = s.caps[key] === true;
      label.appendChild(box); label.appendChild(document.createTextNode(key));
      host.appendChild(label);
    });
    el('kMaxLen').value = s.caps.maxLen;
    el('kMarkdown').value = s.caps.markdown;
  }

  function renderKnobs(s) {
    var k = s.knobs;
    el('kLatency').value = k.latencyMs; el('kJitter').value = k.jitterMs;
    el('kDrop').value = k.dropRate; el('kDup').value = k.duplicateRate;
    el('kSends').value = k.maxSendsPerSec; el('kEdits').value = k.maxEditsPerSec;
    el('kCoalesce').value = k.coalesceMs; el('kRetries').value = k.maxRetries;
    el('kDirection').value = k.direction; el('kRateMode').value = k.rateLimitMode; el('kEditMode').value = k.editMode;
    el('kFailures').value = JSON.stringify(k.failures || [], null, 0);
    var st = s.stats || {};
    el('stats').textContent = Object.keys(st).map(function (key) { return key + ': ' + st[key]; }).join('\\n');
  }

  function render(s) {
    state = s;
    renderMessages(s); renderEvents(s);
    if (!document.activeElement || document.activeElement.tagName === 'BODY') renderKnobs(s);
    renderCaps(s);
    el('hint').textContent = 'localhost only · enabled=' + s.enabled + ' · console ' + location.host;
  }

  async function refresh() {
    try {
      var res = await fetch('/api/state');
      var body = await res.json();
      if (body.ok) render(body.state);
    } catch (err) { el('err').textContent = String(err); }
  }

  function knobPayload() {
    var caps = {};
    CAP_KEYS.forEach(function (key) { caps[key] = checked('cap_' + key); });
    caps.maxLen = num('kMaxLen'); caps.markdown = el('kMarkdown').value;
    var failures = [];
    try { failures = JSON.parse(el('kFailures').value || '[]'); } catch (err) { throw new Error('failures JSON: ' + err.message); }
    return {
      caps: caps,
      knobs: {
        latencyMs: num('kLatency'), jitterMs: num('kJitter'),
        dropRate: num('kDrop'), duplicateRate: num('kDup'),
        maxSendsPerSec: num('kSends'), maxEditsPerSec: num('kEdits'),
        coalesceMs: num('kCoalesce'), maxRetries: num('kRetries'),
        direction: el('kDirection').value, rateLimitMode: el('kRateMode').value,
        editMode: el('kEditMode').value, failures: failures
      }
    };
  }

  el('apply').addEventListener('click', async function () {
    el('err').textContent = '';
    try {
      var res = await fetch('/api/knobs', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(knobPayload()) });
      var body = await res.json();
      if (!body.ok) throw new Error(body.error || 'update failed');
      render(body.state);
    } catch (err) { el('err').textContent = String(err); }
  });

  el('reload').addEventListener('click', refresh);

  el('send').addEventListener('click', async function () {
    el('err').textContent = '';
    var payload = {
      text: el('cText').value,
      channel: el('cChannel').value,
      kind: el('cKind').value,
      mentionsBot: checked('cMentions')
    };
    if (el('cThread').value.trim() !== '') payload.threadId = el('cThread').value.trim();
    if (el('cThreadKind').value !== '') payload.threadKind = el('cThreadKind').value;
    if (checked('cFile')) {
      payload.file = { name: el('cName').value, mime: el('cMime').value, size: 1024 };
    }
    try {
      var res = await fetch('/api/inbound', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(payload) });
      var body = await res.json();
      if (!body.ok) throw new Error(body.error || 'send failed');
      refresh();
    } catch (err) { el('err').textContent = String(err); }
  });

  el('sendUpload').addEventListener('click', async function () {
    el('err').textContent = '';
    var input = el('cUpload');
    if (!input.files || !input.files[0]) { el('err').textContent = 'pick a file first'; return; }
    var file = input.files[0];
    try {
      var data = await readBase64(file);
      var up = await fetch('/api/upload', {
        method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({ name: file.name, mime: file.type || 'application/octet-stream', data: data })
      });
      var ub = await up.json();
      if (!ub.ok) throw new Error(ub.error || 'upload failed');
      var payload = {
        text: el('cCaption').value || '',
        channel: el('cChannel').value,
        kind: el('cKind').value,
        mentionsBot: true,
        threadId: el('cThread').value || 'console',
        threadKind: 'forum'
      };
      payload.file = ub.file;
      var res = await fetch('/api/inbound', {
        method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(payload)
      });
      var body = await res.json();
      if (!body.ok) throw new Error(body.error || 'send failed');
      refresh(); refreshTrace();
    } catch (err) { el('err').textContent = String(err); }
  });

  refresh(); refreshLogs(); refreshTrace();
  setInterval(refresh, 1000);
  setInterval(refreshLogs, 1500);
  setInterval(refreshTrace, 2500);
})();
</script>
</body>
</html>
`
