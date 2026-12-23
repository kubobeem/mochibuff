// Control UI: a single static page served by the gateway daemon at
// GET /ui — chat with the agent, see status/config, read logs.
// No build step, no external assets; talks to the daemon's JSON API
// (/api/chat, /api/config, /api/logs, /status). When a gateway token
// is configured the page asks for it once and sends it as a header.
export function controlUiHtml() {
  return `<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>mochibuff control</title>
<style>
body{font-family:ui-monospace,monospace;background:#111;color:#ddd;max-width:60em;margin:1em auto;padding:0 1em}
h1{font-size:1.2em}h2{font-size:1em;margin-top:1.5em}
button,input,textarea,select{background:#1c1c1c;color:#ddd;border:1px solid #444;padding:.4em .6em;font:inherit}
button{cursor:pointer}button:hover{background:#2a2a2a}
#chat{border:1px solid #333;min-height:12em;max-height:30em;overflow:auto;padding:.6em;white-space:pre-wrap}
.me{color:#9cf}.agent{color:#ddd}.sys{color:#888}
pre{background:#181818;border:1px solid #333;padding:.6em;overflow:auto;max-height:20em}
.row{display:flex;gap:.5em;margin:.5em 0}.row input{flex:1}
</style>
<h1>🍡 mochibuff control</h1>
<p id="status" class="sys">loading status…</p>
<h2>chat</h2>
<div id="chat"></div>
<div class="row">
  <input id="msg" placeholder="message the agent…" autocomplete="off">
  <input id="profile" placeholder="profile (optional)" style="flex:0 0 10em">
  <button id="send">send</button>
</div>
<h2>config</h2>
<pre id="config">loading…</pre>
<h2>logs</h2>
<div class="row"><button id="refreshLogs">refresh logs</button></div>
<pre id="logs"></pre>
<script>
const token = () => localStorage.getItem('mochibuff-token') || '';
const headers = () => ({ 'content-type': 'application/json',
  ...(token() ? { authorization: 'Bearer ' + token() } : {}) });
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: headers() });
  if (res.status === 401) {
    const t = prompt('gateway token');
    if (t) { localStorage.setItem('mochibuff-token', t); return api(path, opts); }
  }
  return res;
}
const chat = document.getElementById('chat');
function add(cls, text) {
  const div = document.createElement('div');
  div.className = cls; div.textContent = text;
  chat.appendChild(div); chat.scrollTop = chat.scrollHeight;
}
async function refreshStatus() {
  try {
    const s = await (await api('/status')).json();
    document.getElementById('status').textContent =
      s.state + ' · pid ' + s.pid + ' · model ' + s.model +
      ' · queue ' + JSON.stringify(s.queue) + ' · cron ' + s.cronJobs +
      ' · channels ' + (s.channels || []).join(',') +
      ' · profiles ' + (s.profiles || []).join(',');
  } catch (e) { document.getElementById('status').textContent = 'status error: ' + e.message; }
}
async function refreshConfig() {
  const c = await (await api('/api/config')).json().catch(() => ({}));
  document.getElementById('config').textContent = JSON.stringify(c, null, 2);
}
async function refreshLogs() {
  const l = await (await api('/api/logs')).json().catch(() => ({}));
  document.getElementById('logs').textContent = (l.lines || []).join('\\n');
}
async function send() {
  const input = document.getElementById('msg');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  add('me', '> ' + text);
  add('sys', 'thinking…');
  try {
    const res = await api('/api/chat', { method: 'POST',
      body: JSON.stringify({ text, profile: document.getElementById('profile').value || undefined }) });
    const data = await res.json();
    chat.lastChild.remove();
    add('agent', data.answer || data.error || JSON.stringify(data));
  } catch (e) { chat.lastChild.remove(); add('sys', 'error: ' + e.message); }
  refreshStatus();
}
document.getElementById('send').onclick = send;
document.getElementById('msg').addEventListener('keydown', e => { if (e.key === 'Enter') send(); });
document.getElementById('refreshLogs').onclick = refreshLogs;
refreshStatus(); refreshConfig(); refreshLogs();
setInterval(refreshStatus, 10000);
</script>
</html>`;
}

// Redact secrets from a config object for display.
export function redactConfig(cfg = {}) {
  const clone = JSON.parse(JSON.stringify(cfg, (k, v) =>
    /token|apikey|api_key|secret|password|webhookurl/i.test(k) && v ? '(set)' : v));
  delete clone.sources;
  return clone;
}
