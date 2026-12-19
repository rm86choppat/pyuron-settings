// Pyuron key settings file (export / import / bulk apply). Pure logic, no DOM.
// Format "pyuron-keys" v1: a list of base-layer tap assignments per OS bank.
// Bulk changes are prepared as a file (e.g. by the orchestrator in viewer/presets/),
// previewed against the connected device, then applied one SET_KEY at a time with readback.
import { BANK_NAMES, KEY_COUNT, KEY_LABELS, keyCodeAllowed, keyLabel } from "./pyuron-serial.js";

export const KEYFILE_FORMAT = "pyuron-keys";
export const KEYFILE_VERSION = 1;
export const MAX_ENTRIES = BANK_NAMES.length * KEY_COUNT;

export class KeyfileError extends Error {}

const LABEL_TO_CODE = (() => {
  const m = new Map();
  for (const [code, label] of KEY_LABELS) m.set(label.toLowerCase(), code);
  return m;
})();

function bankIndex(v) {
  if (Number.isInteger(v) && v >= 0 && v < BANK_NAMES.length) return v;
  if (typeof v === "string") {
    const i = BANK_NAMES.findIndex((n) => n.toLowerCase() === v.toLowerCase());
    if (i >= 0) return i;
  }
  return -1;
}

// Accepts an integer, "0x0d"-style hex, or a label shown in the app ("J", "Backspace", "かな").
// Bare hex like "0d" is rejected because it is ambiguous with labels.
function parseCode(v) {
  if (Number.isInteger(v)) return v;
  if (typeof v !== "string") return null;
  if (/^0x[0-9a-fA-F]{1,2}$/.test(v)) return parseInt(v.slice(2), 16);
  const c = LABEL_TO_CODE.get(v.toLowerCase());
  return c ?? null;
}

// Parse file text. Throws KeyfileError for anything malformed; never partially accepts a file.
export function parseKeyfile(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new KeyfileError("JSONとして読めません");
  }
  if (!doc || typeof doc !== "object" || doc.format !== KEYFILE_FORMAT) {
    throw new KeyfileError(`設定ファイルではありません（format が ${KEYFILE_FORMAT} でない）`);
  }
  if (doc.version !== KEYFILE_VERSION) throw new KeyfileError(`未対応の版です（version ${doc.version}）`);
  if (doc.layoutId != null && !/^[0-9a-f]{64}$/.test(doc.layoutId)) throw new KeyfileError("layoutId の形式が不正です");
  if (!Array.isArray(doc.keys) || doc.keys.length === 0) throw new KeyfileError("keys が空です");
  if (doc.keys.length > MAX_ENTRIES) throw new KeyfileError(`keys が多すぎます（最大 ${MAX_ENTRIES}）`);

  const seen = new Set();
  const entries = [];
  doc.keys.forEach((k, i) => {
    const where = `keys[${i}]`;
    if (!k || typeof k !== "object") throw new KeyfileError(`${where} が不正です`);
    const bank = bankIndex(k.os ?? k.bank);
    if (bank < 0) throw new KeyfileError(`${where}: os は ${BANK_NAMES.join("/")} のどれか`);
    const { layer = 0, position, hold = "keep" } = k;
    if (layer !== 0) throw new KeyfileError(`${where}: 変更できるのは基本レイヤー（layer 0）だけです`);
    if (!(Number.isInteger(position) && position >= 0 && position < KEY_COUNT)) {
      throw new KeyfileError(`${where}: position は 0〜${KEY_COUNT - 1}`);
    }
    const code = parseCode(k.tap);
    if (code == null) throw new KeyfileError(`${where}: tap「${k.tap}」が読めません`);
    if (!keyCodeAllowed(code)) throw new KeyfileError(`${where}: tap ${keyLabel(code)} は本体の許可リスト外です`);
    if (hold !== "keep") {
      // Version 1 files carry tap bindings only.
      throw new KeyfileError(`${where}: 長押し（${hold}）は設定ファイルで変更できません`);
    }
    const id = `${bank}:${position}`;
    if (seen.has(id)) throw new KeyfileError(`${where}: ${BANK_NAMES[bank]} P${position} が重複しています`);
    seen.add(id);
    entries.push({ bank, layer: 0, position, code });
  });
  return {
    title: typeof doc.title === "string" ? doc.title : "",
    note: typeof doc.note === "string" ? doc.note : "",
    layoutId: doc.layoutId ?? null,
    entries,
  };
}

// Compare parsed entries with the device's current bindings.
// current[bank][pos] = binding {code, defaultCode, overridden} or null (not editable).
export function planKeyfile(parsed, current, identity) {
  if (parsed.layoutId && identity && parsed.layoutId !== identity.layoutId) {
    throw new KeyfileError("このファイルは別の配列（layoutId）の右R用です");
  }
  const changes = [];
  const notEditable = [];
  let unchanged = 0;
  for (const e of parsed.entries) {
    const b = current[e.bank]?.[e.position];
    if (!b) { notEditable.push(e); continue; }
    if (b.code === e.code) { unchanged++; continue; }
    changes.push({ ...e, from: b.code, toDefault: e.code === b.defaultCode });
  }
  return { changes, notEditable, unchanged };
}

// Apply a plan sequentially (the CDC protocol is one request at a time). Stops at the first
// failure and reports how far it got; already-applied keys stay applied (each is persisted).
export async function applyPlan(device, plan, onProgress = () => {}) {
  const applied = [];
  for (let i = 0; i < plan.changes.length; i++) {
    const c = plan.changes[i];
    onProgress(i, plan.changes.length, c);
    let b;
    try {
      b = await device.setKey(c.bank, c.layer, c.position, c.code);
    } catch (error) {
      return { applied, failed: c, error };
    }
    applied.push(b);
  }
  onProgress(plan.changes.length, plan.changes.length, null);
  return { applied, failed: null, error: null };
}

// Snapshot all editable keys of all banks into a file object (overridden or not, so the file
// fully describes the current base-layer taps and can be re-imported to restore them).
export function exportKeyfile(identity, current, now = new Date()) {
  const keys = [];
  current.forEach((bank, bi) => bank.forEach((b, pos) => {
    if (!b) return;
    keys.push({ os: BANK_NAMES[bi], position: pos, tap: keyLabel(b.code), ...(b.overridden ? { default: keyLabel(b.defaultCode) } : {}) });
  }));
  return {
    format: KEYFILE_FORMAT,
    version: KEYFILE_VERSION,
    title: `右R ${identity.unitId} の基本レイヤー（${now.toISOString().slice(0, 10)} 書き出し）`,
    layoutId: identity.layoutId,
    firmware: identity.firmware,
    exportedAt: now.toISOString(),
    keys,
  };
}

export function describeChange(c) {
  return `${BANK_NAMES[c.bank]} P${c.position}: ${keyLabel(c.from)} → ${keyLabel(c.code)}${c.toDefault ? "（初期値に戻す）" : ""}`;
}
