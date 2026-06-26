const http = require('http');
const fs = require('fs');
const { AditConnection } = require('./adit');

const OWNERS_FILE = `${__dirname}/owners.json`;

function keyOf(from) {
  const parts = String(from).split(':');
  const channel = parseInt(parts[parts.length - 1], 10);
  const slot = parseInt(parts[parts.length - 2], 10);
  return String(slot * 100 + channel);
}

function displayFrom(from) {
  return from
    .replace(/^A:01:/, 'FURRYTEL:')
    .replace(/^A:02:/, 'SHADYTEL:');
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const PORT = 3000;

const conn = new AditConnection();
let opening = null;

function ensureOpen() {
  if (!opening) {
    opening = conn.open().catch((err) => {
      opening = null;
      throw err;
    });
  }
  return opening;
}

const TO_OPTIONS = [];
let punch = 0;
for (const slot of [1, 2, 3]) {
  for (let p = 1; p <= 8; p++) {
    punch++;
    TO_OPTIONS.push({ value: `${slot}:${String(p).padStart(2, '0')}`, name: `PUNCH-${punch}` });
  }
}
let hot = 0;
for (const slot of [4, 5, 6]) {
  for (const p of [1, 3, 5, 7]) {
    hot++;
    TO_OPTIONS.push({ value: `${slot}:${String(p).padStart(2, '0')}`, name: `HOT-${hot}` });
  }
}

const TO_NAMES = {};
for (const o of TO_OPTIONS) TO_NAMES[o.value] = o.name;

const state = new Map();
const phones = new Map();
const owners = new Map();

function loadOwners() {
  try {
    const data = JSON.parse(fs.readFileSync(OWNERS_FILE, 'utf8'));
    owners.clear();
    for (const k of Object.keys(data)) owners.set(k, data[k]);
  } catch (e) {}
}

function saveOwners() {
  const obj = {};
  for (const [k, v] of owners) obj[k] = v;
  fs.writeFileSync(OWNERS_FILE, JSON.stringify(obj, null, 2));
}

loadOwners();

function loadPhones() {
  return ensureOpen()
    .then(() => conn.getNotesMap())
    .then((map) => {
      phones.clear();
      for (const k of Object.keys(map)) {
        phones.set(k, map[k]);
      }
    });
}

function snapshot() {
  return [...state.values()].sort((a, b) => a.from.localeCompare(b.from));
}

function merge(connections) {
  for (const c of connections) {
    state.set(c.from, c);
  }
  return snapshot();
}

let refreshing = null;

function refresh() {
  if (refreshing) return refreshing;
  refreshing = ensureOpen()
    .then(() => conn.showConnect('A:1'))
    .then((connections) => merge(connections))
    .then(() => conn.showConnect('A:2'))
    .then((connections) => merge(connections))
    .then(() => loadPhones())
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

function quickPort(from) {
  return ensureOpen()
    .then(() => conn.showConnect(from))
    .then((connections) => merge(connections));
}

function slotOf(from) {
  const parts = String(from).split(':');
  return parseInt(parts[parts.length - 2], 10);
}

function rowFor(c) {
  const placeholder = `<option value=""${c.to ? '' : ' selected'}>Disconnect</option>`;
  const options =
    placeholder +
    TO_OPTIONS.map(
      (o) => `<option value="${o.value}"${o.value === c.to ? ' selected' : ''}>${o.name}</option>`
    ).join('');
  const phone = phones.get(keyOf(c.from)) || '';
  const owner = owners.get(keyOf(c.from)) || '';
  return `<tr>
  <td>${displayFrom(c.from)}</td>
  <td>
    <form method="POST" action="/phone">
      <input type="hidden" name="from" value="${c.from}">
      <input name="number" value="${escapeHtml(phone)}" maxlength="30" size="12">
      <button type="submit">Save</button>
    </form>
  </td>
  <td>
    <form method="POST" action="/owner">
      <input type="hidden" name="from" value="${c.from}">
      <input name="owner" value="${escapeHtml(owner)}" maxlength="40" size="14">
      <button type="submit">Save</button>
    </form>
  </td>
  <td>
    <form method="POST" action="/redirect">
      <input type="hidden" name="from" value="${c.from}">
      <select name="to">${options}</select>
      <button type="submit">Move</button>
    </form>
  </td>
</tr>`;
}

function table(title, conns) {
  return `<div>
<h3>${title}</h3>
<table border="1">
<tr><th>Upstream</th><th>Phone</th><th>Owner</th><th>Redirect To</th></tr>
${conns.map(rowFor).join('\n')}
</table>
</div>`;
}

function gainTable() {
  const rows = TO_OPTIONS.map(
    (o) => `<tr>
  <td>${o.name}</td>
  <td>${o.value}</td>
  <td>
    <form method="POST" action="/maxgain">
      <input type="hidden" name="line" value="${o.value}">
      <button type="submit">MAX GAIN</button>
    </form>
  </td>
  <td>
    <form method="POST" action="/signal" style="display:inline">
      <input type="hidden" name="line" value="${o.value}">
      <input type="hidden" name="sig" value="ls">
      <button type="submit">LS</button>
    </form>
    <form method="POST" action="/signal" style="display:inline">
      <input type="hidden" name="line" value="${o.value}">
      <input type="hidden" name="sig" value="gs">
      <button type="submit">GS</button>
    </form>
  </td>
</tr>`
  ).join('\n');
  return `<h3>Line Gain</h3>
<table border="1">
<tr><th>Name</th><th>Line</th><th>Gain</th><th>Signal</th></tr>
${rows}
</table>`;
}

function page(connections) {
  return `<!doctype html>
<html>
<body>
<h1>/dev/phone lines</h1>
<div style="display:flex;gap:40px;align-items:flex-start;margin-top:-25px;">
${table('FURRYTEL (A:01)', connections.filter((c) => slotOf(c.from) === 1))}
${table('SHADYTEL (A:02)', connections.filter((c) => slotOf(c.from) === 2))}
</div>
${gainTable()}
<p><a href="/">refresh</a></p>
</body>
</html>`;
}

function send(res, code, type, body) {
  res.writeHead(code, { 'Content-Type': type });
  res.end(body);
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/') {
    if (state.size === 0) {
      refresh()
        .then(() => send(res, 200, 'text/html', page(snapshot())))
        .catch((err) => send(res, 500, 'text/plain', `Error: ${err.message}`));
    } else {
      send(res, 200, 'text/html', page(snapshot()));
      refresh().catch(() => {});
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/redirect') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const params = new URLSearchParams(body);
      const from = params.get('from');
      const to = params.get('to');
      const wasConnected = state.get(from) && state.get(from).connected;
      ensureOpen()
        .then(() => (to && wasConnected ? conn.disconnect(from) : null))
        .then(() => (to ? conn.redirect(from, to) : conn.disconnect(from)))
        .then(() => quickPort(from))
        .then(() => {
          refresh().catch(() => {});
          res.writeHead(302, { Location: '/' });
          res.end();
        })
        .catch((err) => send(res, 500, 'text/plain', `Error: ${err.message}`));
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/phone') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const params = new URLSearchParams(body);
      const key = keyOf(params.get('from'));
      const value = params.get('number') || '';
      if (value) {
        phones.set(key, value);
      } else {
        phones.delete(key);
      }
      const map = {};
      for (const [k, v] of phones) map[k] = v;
      ensureOpen()
        .then(() => conn.setNotesMap(map))
        .then(() => {
          res.writeHead(302, { Location: '/' });
          res.end();
        })
        .catch((err) => send(res, 500, 'text/plain', `Error: ${err.message}`));
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/owner') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const params = new URLSearchParams(body);
      const key = keyOf(params.get('from'));
      const value = params.get('owner') || '';
      if (value) {
        owners.set(key, value);
      } else {
        owners.delete(key);
      }
      saveOwners();
      res.writeHead(302, { Location: '/' });
      res.end();
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/signal') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const params = new URLSearchParams(body);
      const line = params.get('line');
      const sig = params.get('sig');
      ensureOpen()
        .then(() => conn.setSignal(line, sig))
        .then(() => {
          res.writeHead(302, { Location: '/' });
          res.end();
        })
        .catch((err) => send(res, 500, 'text/plain', `Error: ${err.message}`));
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/maxgain') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const line = new URLSearchParams(body).get('line');
      ensureOpen()
        .then(() => conn.maxGain(line))
        .then(() => {
          res.writeHead(302, { Location: '/' });
          res.end();
        })
        .catch((err) => send(res, 500, 'text/plain', `Error: ${err.message}`));
    });
    return;
  }

  send(res, 404, 'text/plain', 'Not found');
});

server.listen(PORT, () => {
  console.log(`http://localhost:${PORT}`);
});
