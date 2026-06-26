const fs = require('fs');
const { SerialPort } = require('serialport');

function findAditSerial() {
  const ttyUSB = fs.readdirSync('/dev').filter((f) => f.includes('ttyUSB'));
  if (ttyUSB.length === 0) {
    throw new Error('No /dev/ttyUSB* serial device found.');
  }
  if (ttyUSB.length > 1) {
    throw new Error(
      `Multiple USB serial devices found (${ttyUSB.join(', ')}). ` +
        'Connect only one, or pass a path explicitly.'
    );
  }
  return `/dev/${ttyUSB[0]}`;
}

const PORT_RE = /^[A-Za-z0-9]+:\d+(?::\d+)?$/;
const FROM_LINE_RE = /^\s*[A-Za-z]:\d+:\d+\b/;

function parseShowConnect(output) {
  const connections = [];

  for (const raw of output.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!FROM_LINE_RE.test(line)) continue;

    const [left, right] = line.includes('<-->')
      ? line.split('<-->')
      : [line, null];

    const fromTokens = left.trim().split(/\s+/);
    const fromPort = fromTokens.shift();
    const fromDesc = fromTokens.join(' ').trim();

    const entry = {
      from: fromPort,
      fromDesc,
      to: null,
      toDesc: '',
      connected: false,
    };

    if (right !== null) {
      const rightTokens = right.trim().split(/\s+/);
      const last = rightTokens[rightTokens.length - 1];
      if (rightTokens.length && PORT_RE.test(last)) {
        entry.to = last;
        entry.toDesc = rightTokens.slice(0, -1).join(' ').trim();
        entry.connected = true;
      } else {
        entry.toDesc = rightTokens.join(' ').trim();
      }
    }

    connections.push(entry);
  }

  return connections;
}

function printConnections(connections) {
  const connected = connections.filter((c) => c.connected);
  console.log(`\nParsed ${connections.length} ports, ${connected.length} connected:\n`);
  for (const c of connections) {
    if (c.connected) {
      console.log(`  ${c.from}  ->  ${c.to}   [${c.fromDesc} <--> ${c.toDesc}]`);
    } else {
      console.log(`  ${c.from}      (unconnected)   [${c.fromDesc}]`);
    }
  }
}

const PROMPT_RE = /[\w.\-]+[>#]\s*$/;
const PAGER_RE = /--more--/i;
const PAGER_REPLY = 'c';
const CONFIRM_RE = /do you really want to do this\?\s*$/i;
const CONFIRM_REPLY = 'y\r';

function cleanOutput(s) {
  return s
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(new RegExp(PAGER_RE.source, 'gi'), '')
    .replace(/[^\S\r\n]*\x08+[^\S\r\n]*/g, '')
    .replace(/\r(?!\n)/g, '\n');
}

const NOTE_MAX = 80;
const NOTE_COUNT = 3;

function parseNotes(output) {
  const map = {};
  const re = /(\d+)=([^\s,]+)/g;
  let m;
  while ((m = re.exec(output)) !== null) {
    let value = m[2];
    try {
      value = decodeURIComponent(m[2]);
    } catch (e) {
      value = m[2];
    }
    map[m[1]] = value;
  }
  return map;
}

function serializeNotes(map) {
  const parts = Object.keys(map)
    .filter((k) => map[k] !== undefined && map[k] !== '')
    .sort((a, b) => Number(a) - Number(b))
    .map((k) => `${k}=${encodeURIComponent(map[k])}`);
  const chunks = [];
  let cur = '';
  for (const p of parts) {
    if (p.length > NOTE_MAX) {
      throw new Error(`Note entry too long to store: ${p}`);
    }
    const candidate = cur ? `${cur},${p}` : p;
    if (candidate.length > NOTE_MAX) {
      chunks.push(cur);
      cur = p;
    } else {
      cur = candidate;
    }
  }
  if (cur) chunks.push(cur);
  if (chunks.length > NOTE_COUNT) {
    throw new Error(`Notes full: need ${chunks.length} notes but only ${NOTE_COUNT} available`);
  }
  return chunks;
}

class AditConnection {
  constructor({ path, baudRate = 9600, idleMs = 50, nudgeAfterMs = 350, maxNudges = 60, maxConfirms = 5 } = {}) {
    this.path = path || findAditSerial();
    this.baudRate = baudRate;
    this.idleMs = idleMs;
    this.nudgeAfterMs = nudgeAfterMs;
    this.maxNudges = maxNudges;
    this.maxConfirms = maxConfirms;
    this.port = null;
    this.queue = [];
    this.current = null;
    this.recv = '';
  }

  open() {
    if (this.port) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.port = new SerialPort({ path: this.path, baudRate: this.baudRate }, (err) => {
        if (err) {
          this.port = null;
          reject(err);
        }
      });
      this.port.on('error', (err) => this._fail(err));
      this.port.on('data', (buf) => this._onData(buf));
      this.port.on('open', () => resolve());
    });
  }

  _onData(buf) {
    this.recv += buf.toString();
    if (!this.current) {
      this.recv = this.recv.slice(-500);
      return;
    }
    this.current.idleElapsed = 0;
    if (this._maybePage()) return;
    if (this._maybeConfirm()) return;
    this._resetIdle();
  }

  _maybePage() {
    const tail = this.recv.slice(-240);
    if (PAGER_RE.test(tail)) {
      this.recv = this.recv.replace(new RegExp(PAGER_RE.source, 'gi'), '');
      this.current.idleElapsed = 0;
      this.current.nudges++;
      this.port.write(PAGER_REPLY);
      this._resetIdle();
      return true;
    }
    return false;
  }

  _maybeConfirm() {
    if (this.current.confirms >= this.maxConfirms) return false;
    const tail = this.recv.slice(-160);
    if (CONFIRM_RE.test(tail)) {
      this.recv = this.recv.replace(new RegExp(CONFIRM_RE.source, 'gi'), '');
      this.current.idleElapsed = 0;
      this.current.confirms++;
      this.port.write(CONFIRM_REPLY);
      this._resetIdle();
      return true;
    }
    return false;
  }

  _resetIdle() {
    clearTimeout(this.current.idle);
    this.current.idle = setTimeout(() => this._onIdle(), this.idleMs);
  }

  _onIdle() {
    if (!this.current) return;
    if (this._maybePage()) return;
    if (this._maybeConfirm()) return;
    if (PROMPT_RE.test(this.recv.slice(-120))) {
      this._finish();
      return;
    }
    this.current.idleElapsed += this.idleMs;
    if (this.current.idleElapsed >= this.nudgeAfterMs) {
      if (this.current.nudges < this.maxNudges) {
        this.current.idleElapsed = 0;
        this.current.nudges++;
        this.port.write(PAGER_REPLY);
        this._resetIdle();
        return;
      }
      this._finish();
      return;
    }
    this._resetIdle();
  }

  _finish() {
    const cur = this.current;
    this.current = null;
    clearTimeout(cur.idle);
    clearTimeout(cur.hard);
    const output = this.recv;
    this.recv = '';
    cur.resolve(output);
    this._drain();
  }

  _drain() {
    if (this.current || this.queue.length === 0 || !this.port) return;
    this.current = this.queue.shift();
    this.current.nudges = 0;
    this.current.confirms = 0;
    this.current.idleElapsed = 0;
    this.recv = '';
    this.current.hard = setTimeout(() => this._finish(), this.current.timeoutMs);
    this.port.write(`\r`, () => {
      this.port.write(`${this.current.cmd}\r`, (err) => {
        if (err) this._fail(err);
      });
    });
    this._resetIdle();
  }

  _fail(err) {
    const pending = [this.current, ...this.queue].filter(Boolean);
    this.current = null;
    this.queue = [];
    for (const p of pending) {
      clearTimeout(p.idle);
      clearTimeout(p.hard);
      p.reject(err);
    }
  }

  command(cmd, { timeoutMs = 20000 } = {}) {
    return new Promise((resolve, reject) => {
      this.queue.push({ cmd, resolve, reject, timeoutMs });
      this._drain();
    });
  }

  async showConnect(slot = 'A:2', opts = {}) {
    return parseShowConnect(cleanOutput(await this.command(`show connect ${slot}`, opts)));
  }

  async redirect(from, to, opts = {}) {
    const cmd = `connect ${from} ${to}`;
    return { command: cmd, output: cleanOutput(await this.command(cmd, opts)) };
  }

  async disconnect(from, opts = {}) {
    const cmd = `disconnect ${from}`;
    return { command: cmd, output: cleanOutput(await this.command(cmd, opts)) };
  }

  async setSignal(line, sig, opts = {}) {
    const cmd = `set ${line} signal ${sig}`;
    return { command: cmd, output: cleanOutput(await this.command(cmd, opts)) };
  }

  async maxGain(line, opts = {}) {
    await this.command(`set ${line} txgain 2`, opts);
    await this.command(`set ${line} rxgain 2`, opts);
    return { line };
  }

  async showNotes(opts = {}) {
    return cleanOutput(await this.command('show notes', opts));
  }

  async getNotesMap(opts = {}) {
    return parseNotes(await this.showNotes(opts));
  }

  async setNotesMap(map, opts = {}) {
    const chunks = serializeNotes(map);
    for (let i = 0; i < NOTE_COUNT; i++) {
      await this.command(`set notes ${i + 1} "${chunks[i] || ''}"`, opts);
    }
    return chunks;
  }

  close() {
    if (this.port) {
      this.port.close(() => {});
      this.port = null;
    }
  }
}

module.exports = { findAditSerial, parseShowConnect, printConnections, cleanOutput, parseNotes, serializeNotes, AditConnection };

if (require.main === module) {
  const slot = process.argv[2] || 'A:2';
  const conn = new AditConnection();
  conn
    .open()
    .then(() => conn.showConnect(slot))
    .then((connections) => {
      printConnections(connections);
      console.log('\n' + JSON.stringify(connections, null, 2));
      conn.close();
    })
    .catch((err) => {
      console.error('Error:', err.message);
      conn.close();
      process.exit(1);
    });
}
