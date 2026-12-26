// Pyuron settings line protocol client shared by Web Serial and Web Bluetooth.
// One request at a time, no polling, no bootloader/flash operations.

export const PROTOCOL_VERSION = "1";
export const DEFAULT_MODEL = "Pyuron-R";
export const MAX_REQUEST_BYTES = 256;
export const SUPPORTED_FIRMWARES = new Set(["read-v1", "switch-v1", "key-v1", "hold-v1", "hosts-v1"]);
const VALID_TRANSPORTS = new Set(["NONE", "USB", "BLE"]);

export const BANK_NAMES = ["Windows", "Mac", "Android"];
export const KEY_COUNT = 40;
// Physical row sizes of the 40 positions (same order as Pyuron.keymap rows).
export const ROW_SIZES = [10, 10, 12, 8];

export class DeviceError extends Error {}
export class DeviceTimeoutError extends DeviceError {}
export class ProtocolError extends DeviceError {}
export class IdentityMismatchError extends DeviceError {}
export class DeviceCommandError extends DeviceError {
  constructor(code) {
    super(`Device returned ERR ${code}`);
    this.code = code;
  }
}

export const KEY_LABELS = (() => {
  const m = new Map();
  for (let i = 0; i < 26; i++) m.set(0x04 + i, String.fromCharCode(65 + i));
  "1234567890".split("").forEach((c, i) => m.set(0x1e + i, c));
  [[0x28, "Enter"], [0x29, "Esc"], [0x2a, "Backspace"], [0x2b, "Tab"], [0x2c, "Space"],
   [0x2d, "-"], [0x2e, "="], [0x2f, "["], [0x30, "]"], [0x32, "#"], [0x33, ";"],
   [0x34, "'"], [0x35, "`"], [0x36, ","], [0x37, "."], [0x38, "/"]].forEach(([k, v]) => m.set(k, v));
  for (let i = 0; i < 12; i++) m.set(0x3a + i, `F${i + 1}`);
  [[0x46, "PrintScreen"], [0x4a, "Home"], [0x4b, "PageUp"], [0x4c, "Delete"], [0x4d, "End"],
   [0x4e, "PageDown"], [0x4f, "→"], [0x50, "←"], [0x51, "↓"], [0x52, "↑"], [0x58, "KP Enter"],
   [0x73, "F24"], [0x90, "かな"], [0x91, "英数"]].forEach(([k, v]) => m.set(k, v));
  return m;
})();

// Same allowlist as py_key_code_allowed() in module/src/pyuron_runtime.c.
export function keyCodeAllowed(code) {
  return (code >= 0x04 && code <= 0x30) || (code >= 0x32 && code <= 0x38) ||
    (code >= 0x3a && code <= 0x46) || (code >= 0x4a && code <= 0x52) ||
    code === 0x58 || code === 0x73 || (code >= 0x90 && code <= 0x91);
}

export const HOLD_LABELS = new Map([
  [0x00, "なし"], [0xe0, "左Ctrl"], [0xe1, "左Shift"], [0xe2, "左Alt"], [0xe3, "左Win / Cmd"],
  [0xe4, "右Ctrl"], [0xe5, "右Shift"], [0xe6, "右Alt"], [0xe7, "右Win / Cmd"],
]);

export function keyLabel(code) {
  if (code == null) return "—";
  return KEY_LABELS.get(code) ?? `0x${code.toString(16).padStart(2, "0")}`;
}

const isLowerHex = (v, len) => !!v && (len == null || v.length === len) && /^[0-9a-f]+$/.test(v);

function parseIntField(tok, lo, hi, label) {
  if (!/^-?\d+$/.test(tok)) throw new ProtocolError(`Invalid integer for ${label}: ${tok}`);
  const v = Number(tok);
  if (v < lo || v > hi) throw new ProtocolError(`Out-of-range integer for ${label}: ${v}`);
  return v;
}

function parseHexByte(tok, label) {
  if (!isLowerHex(tok, 2)) throw new ProtocolError(`Invalid hex byte for ${label}: ${tok}`);
  return parseInt(tok, 16);
}

function isHostId(value) {
  return isLowerHex(value, 16) && value !== "0000000000000000";
}

export function encodeHostName(value) {
  const name = value.trim().normalize("NFC");
  const bytes = new TextEncoder().encode(name);
  if (!bytes.length || bytes.length > 24 || /[\u0000-\u001f\u007f-\u009f]/u.test(name)) {
    throw new RangeError("名前は1〜24 UTF-8バイトで入力してください");
  }
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeHostName(encoded) {
  if (encoded === "-") return "";
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(encoded)) throw new ProtocolError("Malformed host name");
  try {
    const raw = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
    const name = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(raw, (c) => c.charCodeAt(0)));
    if (!raw.length || raw.length > 24 || /[\u0000-\u001f\u007f-\u009f]/u.test(name)) throw new Error("Invalid name");
    return name;
  } catch {
    throw new ProtocolError("Malformed host name");
  }
}

export function parseTargets(t, slots = 3) {
  if (t.length !== 8) throw new ProtocolError(`Expected 8 TARGETS fields, got ${t.length}`);
  const [current, curSlot, preferred, selSlot, usbReady, osBank, reg, conn] = t;
  if (!VALID_TRANSPORTS.has(current) || !VALID_TRANSPORTS.has(preferred)) {
    throw new ProtocolError(`Invalid transport in TARGETS: ${current}/${preferred}`);
  }
  if (usbReady !== "0" && usbReady !== "1") throw new ProtocolError(`Invalid usb_ready: ${usbReady}`);
  const registeredMask = parseIntField(reg, 0, (1 << slots) - 1, "registered_mask");
  const connectedMask = parseIntField(conn, 0, (1 << slots) - 1, "connected_mask");
  if (connectedMask & ~registeredMask) throw new ProtocolError("Connected host is not registered");
  return {
    current,
    currentSlot: parseIntField(curSlot, -1, slots - 1, "current_slot"),
    preferred,
    selectedSlot: parseIntField(selSlot, 0, slots - 1, "selected_slot"),
    usbReady: usbReady === "1",
    osBank: parseIntField(osBank, -1, 2, "os_bank"),
    registeredMask,
    connectedMask,
  };
}

export function parseKey(t) {
  if (t.length !== 6) throw new ProtocolError(`Expected 6 KEY fields, got ${t.length}`);
  const [bank, layer, pos, code, def, over] = t;
  if (over !== "0" && over !== "1") throw new ProtocolError(`Invalid overridden flag: ${over}`);
  return {
    bank: parseIntField(bank, 0, 2, "bank"),
    layer: parseIntField(layer, 0, 5, "layer"),
    position: parseIntField(pos, 0, 39, "position"),
    code: parseHexByte(code, "code"),
    defaultCode: parseHexByte(def, "default_code"),
    overridden: over === "1",
  };
}

// Buffered line reader over a ReadableStream<Uint8Array> with per-call timeout.
// The pending read() is kept across timeouts so no bytes are lost.
export class LineIO {
  constructor(readable, writable) {
    this.reader = readable.getReader();
    this.writer = writable.getWriter();
    this.buf = new Uint8Array(0);
    this.pending = null;
    this.done = false;
  }

  async write(bytes) {
    await this.writer.write(bytes);
  }

  _takeLine() {
    const i = this.buf.indexOf(0x0a);
    if (i < 0) return null;
    const line = this.buf.slice(0, i + 1);
    this.buf = this.buf.slice(i + 1);
    return line;
  }

  async readLine(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const line = this._takeLine();
      if (line) return line;
      if (this.done) return null;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      if (!this.pending) this.pending = this.reader.read();
      let timer;
      const timeout = new Promise((r) => { timer = setTimeout(() => r("timeout"), remaining); });
      const res = await Promise.race([this.pending, timeout]).finally(() => clearTimeout(timer));
      if (res === "timeout") return null;
      this.pending = null;
      if (res.done) { this.done = true; continue; }
      const merged = new Uint8Array(this.buf.length + res.value.length);
      merged.set(this.buf);
      merged.set(res.value, this.buf.length);
      this.buf = merged;
    }
  }

  discardBuffered() {
    this.buf = new Uint8Array(0);
  }

  async close() {
    try { await this.reader.cancel(); } catch { /* already closed */ }
    try { this.reader.releaseLock(); } catch { /* ignore */ }
    try { await this.writer.close(); } catch { /* ignore */ }
    try { this.writer.releaseLock(); } catch { /* ignore */ }
  }
}

export class PyuronDevice {
  constructor(io, { timeoutMs = 1000, switchTimeoutMs = 6000, expectedModel = DEFAULT_MODEL } = {}) {
    this.io = io;
    this.timeoutMs = timeoutMs;
    this.switchTimeoutMs = switchTimeoutMs;
    this.expectedModel = expectedModel;
    this.nextId = 1;
    this.identity = null;
    this.queue = Promise.resolve();
  }

  _reqId() {
    const id = this.nextId.toString(16).padStart(8, "0");
    this.nextId = (this.nextId + 1) >>> 0 || 1;
    return id;
  }

  // Serialize exchanges: the protocol is strictly one request / one reply.
  _exchange(body, opts = {}) {
    const run = this.queue.then(() => this._exchangeNow(body, opts));
    this.queue = run.catch(() => {});
    return run;
  }

  async _exchangeNow(body, { leadingNewline = false, timeoutMs } = {}) {
    const id = this._reqId();
    const line = `PYURON ${PROTOCOL_VERSION} ${id} ${body}`;
    if (line.length > MAX_REQUEST_BYTES) throw new ProtocolError(`Request exceeds ${MAX_REQUEST_BYTES} bytes`);
    // Drop stale bytes (e.g. a late reply to a timed-out request) before sending.
    this.io.discardBuffered();
    await this.io.write(new TextEncoder().encode((leadingNewline ? "\n" : "") + line + "\n"));
    const raw = await this.io.readLine(timeoutMs ?? this.timeoutMs);
    if (!raw) throw new DeviceTimeoutError(`Timed out waiting for reply to ${id}`);
    if (raw.some((b) => b > 0x7f)) throw new ProtocolError("Reply contains non-ASCII bytes");
    const text = new TextDecoder().decode(raw).replace(/\r?\n$/, "");
    const tok = text.split(" ");
    if (tok.length < 5 || tok[0] !== "PYURON" || tok[1] !== PROTOCOL_VERSION) {
      throw new ProtocolError(`Malformed reply header: ${text}`);
    }
    if (tok[2] !== id) throw new ProtocolError(`Reply ID mismatch: expected ${id}, got ${tok[2]}`);
    if (tok[3] === "ERR") {
      if (tok.length !== 5) throw new ProtocolError(`Malformed ERR reply: ${text}`);
      throw new DeviceCommandError(tok[4]);
    }
    if (tok[3] !== "OK") throw new ProtocolError(`Unknown reply status: ${tok[3]}`);
    return { kind: tok[4], payload: tok.slice(5) };
  }

  _ident() {
    if (!this.identity) throw new DeviceError("Device is not connected");
    return this.identity;
  }

  _prefix() {
    const i = this._ident();
    return `${i.model} ${i.layoutId} ${i.unitId}`;
  }

  async connect() {
    const { kind, payload } = await this._exchange("HELLO", { leadingNewline: true });
    if (kind !== "HELLO" || payload.length !== 4) throw new ProtocolError("Malformed HELLO payload");
    const [model, firmware, layoutId, unitId] = payload;
    if (!isLowerHex(layoutId, 64) || !isLowerHex(unitId)) throw new ProtocolError("Malformed HELLO identifiers");
    if (model !== this.expectedModel) throw new IdentityMismatchError(`Unexpected model ${model}`);
    if (!SUPPORTED_FIRMWARES.has(firmware)) throw new IdentityMismatchError(`Unsupported firmware ${firmware}`);
    this.identity = {
      model, firmware, layoutId, unitId,
      supportsTargetSwitch: firmware !== "read-v1",
      supportsKeyEdit: firmware !== "read-v1" && firmware !== "switch-v1",
      supportsHoldEdit: firmware === "hold-v1" || firmware === "hosts-v1",
      supportsHosts: firmware === "hosts-v1",
      slots: firmware === "hosts-v1" ? 5 : 3,
    };
    return this.identity;
  }

  async getTargets() {
    const { kind, payload } = await this._exchange(`GET_TARGETS ${this._prefix()}`);
    if (kind !== "TARGETS") throw new ProtocolError(`Expected OK TARGETS, got OK ${kind}`);
    return parseTargets(payload, this.identity.slots);
  }

  async setTarget(transport, slot = null) {
    if (!this._ident().supportsTargetSwitch) throw new IdentityMismatchError("Firmware does not support SET_TARGET");
    let arg;
    if (transport === "USB") {
      if (slot != null) throw new RangeError("USB target must not specify a BLE slot");
      arg = "USB";
    } else if (transport === "BLE") {
      if (!Number.isInteger(slot) || slot < 0 || slot >= this.identity.slots) throw new RangeError(`BLE slot out of range: ${slot}`);
      arg = `BLE ${slot}`;
    } else {
      throw new RangeError(`Unsupported transport: ${transport}`);
    }
    const { kind, payload } = await this._exchange(`SET_TARGET ${this._prefix()} ${arg}`, { timeoutMs: this.switchTimeoutMs });
    if (kind !== "TARGETS") throw new ProtocolError(`Expected OK TARGETS, got OK ${kind}`);
    parseTargets(payload, this.identity.slots);
    return this.getTargets();
  }

  async getHosts() {
    if (!this._ident().supportsHosts) throw new IdentityMismatchError("Firmware does not support host management");
    // A state change anywhere during the list invalidates all of its rows.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { kind, payload } = await this._exchange(`HOST_LIST ${this._prefix()}`);
        if (kind !== "HOSTS" || payload.length !== 4) throw new ProtocolError("Malformed HOSTS");
        const [rev, count, input, selected] = payload;
        if (!isLowerHex(rev, 24) || (!isHostId(input) && !["USB", "NONE"].includes(input)) ||
            (!isHostId(selected) && selected !== "-")) throw new ProtocolError("Malformed host identifiers");
        const rows = [];
        for (let i = 0; i < parseIntField(count, 0, 5, "host_count"); i++) {
          const reply = await this._exchange(`HOST_GET ${this._prefix()} ${rev} ${i}`);
          if (reply.kind !== "HOST" || reply.payload.length !== 7 || reply.payload[0] !== rev) {
            throw new ProtocolError("Malformed HOST row");
          }
          const [, id, os, name64, stage, registered, connected] = reply.payload;
          if (!isHostId(id) || rows.some((row) => row.id === id) || !["0", "1"].includes(registered) ||
              !["0", "1"].includes(connected) || (connected === "1" && registered !== "1")) {
            throw new ProtocolError("Invalid HOST row");
          }
          rows.push({ id, os: parseIntField(os, -1, 2, "host_os"), name: decodeHostName(name64),
            stage: parseIntField(stage, 1, 5, "host_stage"), registered: registered === "1", connected: connected === "1" });
        }
        if ((isHostId(input) && !rows.some((row) => row.id === input && row.connected)) ||
            (isHostId(selected) && !rows.some((row) => row.id === selected))) throw new ProtocolError("Host list references missing row");
        return { rev, input, selected, rows };
      } catch (error) {
        if (!(error instanceof DeviceCommandError) || error.code !== "STALE" || attempt === 1) throw error;
      }
    }
  }

  async changeHost(command, rev, id, os = null, name = null) {
    if (!this._ident().supportsHosts || !isLowerHex(rev, 24)) throw new ProtocolError("Invalid host revision");
    if (!["HOST_EDIT", "HOST_ADD", "HOST_SELECT", "HOST_CANCEL", "HOST_RESUME", "HOST_ACCEPT", "HOST_ABORT"].includes(command)) {
      throw new RangeError("Unsupported host operation");
    }
    let args = rev;
    if (command !== "HOST_ADD") {
      if (!isHostId(id)) throw new ProtocolError("Invalid host ID");
      args += ` ${id}`;
    }
    if (command === "HOST_EDIT" || command === "HOST_ADD") {
      if (!Number.isInteger(os) || os < 0 || os > 2) throw new RangeError("Invalid OS bank");
      args += ` ${os} ${command === "HOST_ADD" && !name.trim() ? "-" : encodeHostName(name)}`;
    }
    const { kind, payload } = await this._exchange(`${command} ${this._prefix()} ${args}`, { timeoutMs: this.switchTimeoutMs });
    if (kind !== "HOST_ACK" || payload.length !== 1 || !isLowerHex(payload[0], 24)) throw new ProtocolError("Malformed HOST_ACK");
  }

  async prepareHostRepair(rev, id) {
    if (!this._ident().supportsHosts || !isLowerHex(rev, 24) || !isHostId(id)) throw new ProtocolError("Invalid host selection");
    const { kind, payload } = await this._exchange(`HOST_PREP ${this._prefix()} ${rev} ${id}`, { timeoutMs: this.switchTimeoutMs });
    if (kind !== "HOST_PREP" || payload.length !== 2 || !isLowerHex(payload[0], 24) || !isHostId(payload[1])) {
      throw new ProtocolError("Malformed HOST_PREP");
    }
    return { rev: payload[0], token: payload[1] };
  }

  async finishHostRepair(rev, id, token, confirmed) {
    if (!this._ident().supportsHosts || !isLowerHex(rev, 24) || !isHostId(id) || !isHostId(token)) throw new ProtocolError("Invalid repair confirmation");
    const body = confirmed ? `HOST_REPAIR ${this._prefix()} ${rev} ${id} ${token} CONFIRM` :
      `HOST_ABORT ${this._prefix()} ${rev} ${id}`;
    const { kind, payload } = await this._exchange(body, { timeoutMs: this.switchTimeoutMs });
    if (kind !== "HOST_ACK" || payload.length !== 1 || !isLowerHex(payload[0], 24)) throw new ProtocolError("Malformed HOST_ACK");
  }

  async getKey(bank, layer, position) {
    if (!this._ident().supportsKeyEdit) throw new IdentityMismatchError("Firmware does not support GET_KEY");
    checkCoords(bank, layer, position);
    const { kind, payload } = await this._exchange(`GET_KEY ${this._prefix()} ${bank} ${layer} ${position}`);
    if (kind !== "KEY") throw new ProtocolError(`Expected OK KEY, got OK ${kind}`);
    const b = parseKey(payload);
    if (b.bank !== bank || b.layer !== layer || b.position !== position) {
      throw new ProtocolError("KEY reply coordinates did not match request");
    }
    return b;
  }

  async setKey(bank, layer, position, code) {
    if (!this._ident().supportsKeyEdit) throw new IdentityMismatchError("Firmware does not support SET_KEY");
    checkCoords(bank, layer, position);
    if (!(Number.isInteger(code) && code >= 0 && code <= 0xff)) throw new RangeError(`Key code out of range: ${code}`);
    const hex = code.toString(16).padStart(2, "0");
    const { kind, payload } = await this._exchange(`SET_KEY ${this._prefix()} ${bank} ${layer} ${position} ${hex}`);
    if (kind !== "KEY") throw new ProtocolError(`Expected OK KEY, got OK ${kind}`);
    const b = parseKey(payload);
    if (b.bank !== bank || b.layer !== layer || b.position !== position || b.code !== code) {
      throw new ProtocolError("SET_KEY reply did not match requested binding");
    }
    const saved = await this.getKey(bank, layer, position);
    if (saved.code !== code) throw new ProtocolError("SET_KEY readback did not match requested binding");
    return saved;
  }

  async getHold(bank, layer, position) {
    return this._holdBinding("GET_HOLD", bank, layer, position);
  }

  async setHold(bank, layer, position, code) {
    if (!HOLD_LABELS.has(code)) throw new RangeError(`Unsupported hold code: ${code}`);
    const saved = await this._holdBinding("SET_HOLD", bank, layer, position, code);
    const readback = await this.getHold(bank, layer, position);
    if (saved.code !== code || readback.code !== code) {
      throw new ProtocolError("SET_HOLD readback did not match requested binding");
    }
    return readback;
  }

  // Right-ball cursor acceleration per OS bank (mode 0 = 従来, 1 = A). Same protocol as
  // pyuron/settings/device.py PyuronDevice._pointer.
  async getPointer(bank) {
    return this._pointer("GET_POINTER", bank);
  }

  async setPointer(bank, mode) {
    if (mode !== 0 && mode !== 1) throw new RangeError(`Unsupported pointer mode: ${mode}`);
    const saved = await this._pointer("SET_POINTER", bank, mode);
    const readback = await this.getPointer(bank);
    if (saved.mode !== mode || readback.mode !== mode || readback.cpi !== saved.cpi) {
      throw new ProtocolError("SET_POINTER readback did not match requested mode");
    }
    return readback;
  }

  async _pointer(command, bank, mode) {
    if (!this._ident().supportsHoldEdit) throw new IdentityMismatchError("Firmware does not support pointer settings");
    if (!Number.isInteger(bank) || bank < 0 || bank > 2) throw new RangeError(`Invalid pointer bank: ${bank}`);
    const arg = mode === undefined ? "" : ` ${mode}`;
    const { kind, payload: t } = await this._exchange(`${command} ${this._prefix()} ${bank}${arg}`);
    if (kind !== "POINTER" || t.length !== 3 || t[0] !== String(bank) || (t[1] !== "0" && t[1] !== "1") ||
        !/^\d+$/.test(t[2])) {
      throw new ProtocolError("Invalid POINTER reply");
    }
    return { bank, mode: Number(t[1]), cpi: parseIntField(t[2], 200, 3200, "cpi") };
  }

  async _holdBinding(command, bank, layer, position, code) {
    if (!this._ident().supportsHoldEdit) throw new IdentityMismatchError("Firmware does not support hold editing");
    checkCoords(bank, layer, position);
    const hex = code === undefined ? "" : ` ${code.toString(16).padStart(2, "0")}`;
    const { kind, payload } = await this._exchange(`${command} ${this._prefix()} ${bank} ${layer} ${position}${hex}`);
    if (kind !== "HOLD") throw new ProtocolError(`Expected OK HOLD, got OK ${kind}`);
    const binding = parseKey(payload);
    if (binding.bank !== bank || binding.layer !== layer || binding.position !== position ||
        !HOLD_LABELS.has(binding.code) || !HOLD_LABELS.has(binding.defaultCode)) {
      throw new ProtocolError("HOLD reply did not match request or contains an unsupported code");
    }
    return binding;
  }
}

function checkCoords(bank, layer, position) {
  if (!(bank >= 0 && bank < 3 && layer >= 0 && layer <= 5 && position >= 0 && position < KEY_COUNT)) {
    throw new RangeError(`Key coordinates out of range: (${bank}, ${layer}, ${position})`);
  }
}

class PyuronSerialDevice extends PyuronDevice {
  async clearHostBond(slot) {
    if (!Number.isInteger(slot) || slot < 0 || slot >= 3) {
      throw new RangeError(`BLE slot must be 0..2: ${slot}`);
    }
    const { kind, payload } = await this._exchange(`CLEAR_HOST_BOND ${this._prefix()} ${slot} CONFIRM`);
    if (kind !== "TARGETS") throw new ProtocolError(`Expected OK TARGETS, got OK ${kind}`);
    return parseTargets(payload, this.identity.slots);
  }
}

// Open a Web Serial port and verify it is a Pyuron settings port via HELLO.
export async function openPyuron(port, { baudRate = 115200, timeoutMs = 1000 } = {}) {
  await port.open({ baudRate });
  const io = new LineIO(port.readable, port.writable);
  const device = new PyuronSerialDevice(io, { timeoutMs });
  try {
    await device.connect();
  } catch (e) {
    await io.close();
    try { await port.close(); } catch { /* ignore */ }
    throw e;
  }
  device.close = async () => {
    await io.close();
    try { await port.close(); } catch { /* ignore */ }
  };
  return device;
}
