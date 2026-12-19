// Pyuron Web settings over USB or Bluetooth.
import {
  BANK_NAMES, HOLD_LABELS, KEY_COUNT, ROW_SIZES, DeviceCommandError, DeviceTimeoutError,
  IdentityMismatchError, ProtocolError,
  keyCodeAllowed, keyLabel, openPyuron,
} from "./pyuron-serial.js";
import { openPyuronBluetooth } from "./pyuron-ble.js";
import {
  KeyfileError, applyPlan, describeChange, exportKeyfile, parseKeyfile, planKeyfile,
} from "./pyuron-keyfile.js";

const $ = (id) => document.getElementById(id);
const available = { usb: !!navigator.serial, ble: !!navigator.bluetooth };
const state = {
  mode: available.usb ? "usb" : "ble",
  device: null,
  targets: null,
  bank: 0,
  keys: new Array(KEY_COUNT).fill(null), // binding or null (not editable)
  selected: null,
  hold: null,
  busy: false,
  plan: null, // pending keyfile plan awaiting confirmation
  presets: [],
  pointer: null, // {bank, mode, cpi} saved on the device for the current OS bank
  pointerDraft: null,
};
const POINTER_LABELS = ["従来（OFF）", "A（控えめ）"];

function setStatus(id, text, cls = "") {
  const el = $(id);
  el.textContent = text;
  el.className = `status ${cls}`;
}

function describeError(e) {
  if (e instanceof DeviceCommandError) return `本体がエラーを返しました（${e.code}）`;
  if (e instanceof KeyfileError) return e.message;
  if (e instanceof IdentityMismatchError) return `Pyuron右Rの設定対応ファームを確認してください（${e.message}）`;
  if (e instanceof DeviceTimeoutError) return "右Rから応答がありません。接続し直して設定を確認してください";
  if (state.mode === "ble") {
    if (e?.name === "NotFoundError") return "右Rが未選択か、設定サービスが見つかりません。Bluetoothと右Rのファームを確認してください";
    if (e?.name === "NetworkError" || e?.name === "InvalidStateError") return "右RとのBluetooth通信が切れたか、接続できませんでした";
  }
  if (e?.name === "NotFoundError") return "ポートが選ばれませんでした";
  if (e?.name === "NetworkError" || e?.name === "InvalidStateError") return "ポートを開けませんでした（他のアプリが使用中の可能性）";
  return e?.message ?? String(e);
}

function connectionFailed(e) {
  return e?.name === "NetworkError" || /closed|lost|disconnected/i.test(e?.message ?? "") ||
    (state.mode === "ble" && (e instanceof DeviceTimeoutError || e instanceof ProtocolError));
}

async function guarded(fn, statusId) {
  if (state.busy) return;
  const device = state.device;
  state.busy = true;
  render();
  try {
    await fn();
  } catch (e) {
    if (connectionFailed(e)) await dropDevice();
    if (statusId !== "host-bond-status" || state.device === device) {
      setStatus(statusId, describeError(e), "err");
    }
  } finally {
    if (state.device?.disconnected) await dropDevice();
    state.busy = false;
    render();
  }
}

// ---- connection ----
async function attachDevice(device, port = null) {
  state.device = device;
  state.port = port;
  try {
    const targets = await device.getTargets();
    state.targets = targets;
    state.bank = targets.osBank >= 0 ? targets.osBank : 0;
    await loadKeys();
    await loadPointer();
    const mode = port ? "USB" : "Bluetooth";
    setStatus("conn-status", `右R：接続中（${mode} / ${device.identity.firmware}）`, "ok");
  } catch (e) {
    await dropDevice();
    throw e;
  }
}

async function tryPort(port) {
  await attachDevice(await openPyuron(port), port);
}

async function connectGranted() {
  // Reconnect without a prompt to ports the user already allowed.
  const ports = await navigator.serial.getPorts();
  for (const port of ports) {
    try {
      await tryPort(port);
      return true;
    } catch {
      /* not a Pyuron settings port or busy; try next */
    }
  }
  return false;
}

async function connectInteractive() {
  if (state.mode === "ble") {
    let device;
    device = await openPyuronBluetooth(navigator.bluetooth, {
      onDisconnect: () => {
        if (!device || state.device !== device) return;
        if (state.busy) device.disconnected = true;
        else dropDevice().then(render);
      },
    });
    await attachDevice(device);
    return;
  }
  if (await connectGranted()) return;
  await tryPort(await navigator.serial.requestPort());
}

async function dropDevice() {
  const d = state.device;
  state.device = null;
  state.port = null;
  state.targets = null;
  $("host-bond").open = false;
  setStatus("host-bond-status", "");
  state.keys.fill(null);
  state.selected = null;
  state.hold = null;
  state.plan = null;
  state.pointer = null;
  state.pointerDraft = null;
  setStatus("pointer-status", "");
  if (d) { try { await d.close(); } catch { /* ignore */ } }
  setStatus("conn-status", "右R：未接続");
}

// ---- targets ----
async function switchTarget(transport, slot) {
  setStatus("target-status", "切替中…");
  state.targets = await state.device.setTarget(transport, slot);
  setStatus("target-status", "切り替えました", "ok");
  // The OS bank follows the target, so re-read the acceleration for the new bank.
  if (state.pointer?.bank !== state.targets.osBank) await loadPointer();
}

// ---- cursor acceleration (current OS bank) ----
async function loadPointer() {
  state.pointer = null;
  state.pointerDraft = null;
  const bank = state.targets?.osBank;
  if (!state.device?.identity.supportsHoldEdit) {
    setStatus("pointer-status", "このファームはカーソル加速の設定に対応していません");
    return;
  }
  if (!(bank >= 0 && bank <= 2)) {
    setStatus("pointer-status", "今のOSが確定していません。接続先を選び直してください");
    return;
  }
  try {
    state.pointer = await state.device.getPointer(bank);
  } catch (e) {
    if (!(e instanceof DeviceCommandError)) throw e;
    setStatus("pointer-status", e.code === "COMMAND"
      ? "このファームはカーソル加速の設定に対応していません。右Rに加速A版を書き込んでください"
      : describeError(e), e.code === "COMMAND" ? "" : "err");
    return;
  }
  state.pointerDraft = state.pointer.mode;
  setStatus("pointer-status", `保存済み：${POINTER_LABELS[state.pointer.mode]}`, "ok");
}

async function savePointer() {
  const { bank } = state.pointer;
  const mode = state.pointerDraft;
  setStatus("pointer-status", "保存中…");
  try {
    state.pointer = await state.device.setPointer(bank, mode);
  } catch (e) {
    // The device may or may not have stored it: show what it holds now.
    if (state.device && !connectionFailed(e)) {
      try { await loadPointer(); } catch { /* keep the original error */ }
    }
    throw e;
  }
  state.pointerDraft = state.pointer.mode;
  setStatus("pointer-status", `保存しました：${POINTER_LABELS[state.pointer.mode]}`, "ok");
}

function canManageHostBond() {
  // The candidate and earlier firmware both identify as hold-v1.
  return !!state.port && state.device?.identity.firmware === "hold-v1";
}

function canClearHostBond(targets, slot) {
  return !!targets && targets.selectedSlot === slot &&
    !!(targets.registeredMask & (1 << slot)) && !(targets.connectedMask & (1 << slot));
}

async function refreshHostBond() {
  const device = state.device;
  const targets = await device.getTargets();
  if (state.device !== device) return null;
  state.targets = targets;
  setStatus("host-bond-status", "");
  return targets;
}

async function clearHostBond(slot) {
  const device = state.device;
  const latest = await refreshHostBond();
  if (!latest || state.device !== device) return;
  if (!canClearHostBond(latest, slot)) {
    setStatus("host-bond-status", "枠の選択または状態が変わりました。対象を確認してください", "err");
    return;
  }
  let targets;
  try {
    targets = await device.clearHostBond(slot);
  } catch (e) {
    if (state.device !== device) return;
    if (e instanceof DeviceCommandError) {
      if (e.code === "COMMAND") {
        setStatus("host-bond-status", "このファームは登録消去に対応していません。右Rに再ペアリング候補を書き込んでください", "err");
        return;
      }
      await refreshHostBond();
    }
    throw e;
  }
  if (state.device !== device) return;
  state.targets = targets;
  if (targets.selectedSlot !== slot || ((targets.registeredMask | targets.connectedMask) & (1 << slot))) {
    setStatus("host-bond-status", "対象枠が空になったことを確認できませんでした", "err");
    return;
  }
  setStatus("host-bond-status", `BT ${slot + 1} の登録を消去しました`, "ok");
}

// ---- keys ----
function fixedTap(e) {
  return e instanceof DeviceCommandError && (e.code === "KEY" || e.code === "INVALID");
}

async function loadKeys() {
  state.keys.fill(null);
  if (!state.device?.identity.supportsKeyEdit) {
    setStatus("key-status", "このファームはキー変更に対応していません", "err");
    return;
  }
  for (let p = 0; p < KEY_COUNT; p++) {
    try {
      state.keys[p] = await state.device.getKey(state.bank, 0, p);
    } catch (e) {
      if (!fixedTap(e)) throw e;
      state.keys[p] = null; // not editable on this firmware
    }
  }
  if (state.selected != null && !state.keys[state.selected]) {
    state.selected = null;
    state.hold = null;
  }
}

async function saveKey(code) {
  if (state.plan) {
    state.plan = null;
    setStatus("kf-status", "設定ファイルを読み込み直して変更内容を確認してください");
  }
  const p = state.selected;
  setStatus("key-status", "保存中…");
  state.keys[p] = await state.device.setKey(state.bank, 0, p, code);
  setStatus("key-status", `保存しました：${keyLabel(state.keys[p].code)}`, "ok");
}

async function selectKey(position) {
  state.selected = position;
  state.hold = null;
  setStatus("key-status", "");
  setStatus("hold-status", "");
  if (!state.device.identity.supportsHoldEdit) return;
  try {
    state.hold = await state.device.getHold(state.bank, 0, position);
  } catch (e) {
    if (!(e instanceof DeviceCommandError) || e.code !== "KEY") throw e;
    setStatus("hold-status", "このキーの長押しは固定です");
    return;
  }
  $("hold-code").value = String(state.hold.code);
}

async function saveHold(code) {
  setStatus("hold-status", "保存中…");
  state.hold = await state.device.setHold(state.bank, 0, state.selected, code);
  $("hold-code").value = String(state.hold.code);
  setStatus("hold-status", `保存しました：${HOLD_LABELS.get(state.hold.code)}`, "ok");
}

// ---- settings file (bulk) ----
async function readAllBanks() {
  const all = [];
  for (let bank = 0; bank < BANK_NAMES.length; bank++) {
    const keys = new Array(KEY_COUNT).fill(null);
    for (let p = 0; p < KEY_COUNT; p++) {
      try {
        keys[p] = await state.device.getKey(bank, 0, p);
      } catch (e) {
        if (!fixedTap(e)) throw e;
      }
    }
    all.push(keys);
  }
  return all;
}

async function exportFile() {
  setStatus("kf-status", "読み出し中…");
  const doc = exportKeyfile(state.device.identity, await readAllBanks());
  const blob = new Blob([JSON.stringify(doc, null, 2) + "\n"], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `pyuron-keys-${doc.exportedAt.slice(0, 10)}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  state.lastExport = doc; // test hook
  setStatus("kf-status", `書き出しました（${doc.keys.length}キー）`, "ok");
}

async function loadPlan(readText, source) {
  state.plan = null;
  setStatus("kf-status", "照合中…");
  const parsed = parseKeyfile(await readText());
  const plan = planKeyfile(parsed, await readAllBanks(), state.device.identity);
  plan.title = parsed.title || source;
  plan.note = parsed.note;
  state.plan = plan;
  const ne = plan.notEditable.length ? `、変更できないキー ${plan.notEditable.length}件（適用しない）` : "";
  setStatus("kf-status", plan.changes.length ? `変更 ${plan.changes.length}件を確認して「まとめて適用」` : "変更はありません（すでに同じ設定です）", plan.changes.length ? "" : "ok");
  $("kf-summary").textContent = `${plan.title}${plan.note ? `｜${plan.note}` : ""}｜変更 ${plan.changes.length}件、同じ ${plan.unchanged}件${ne}`;
}

async function applyPending() {
  const plan = state.plan;
  const res = await applyPlan(state.device, plan, (i, n) => setStatus("kf-status", `適用中… ${i}/${n}`));
  state.plan = null;
  if (res.failed) {
    if (connectionFailed(res.error)) await dropDevice();
    else { try { await loadKeys(); } catch { /* report the apply failure below */ } }
    const retry = state.mode === "ble" ? "。接続後に同じファイルを読み込み、現在値との差分を確認してください" : "";
    throw new KeyfileError(`${describeChange(res.failed)} で止まりました（${describeError(res.error)}）。保存を確認できたのは ${res.applied.length}件${retry}`);
  }
  try {
    await loadKeys();
  } catch (e) {
    if (connectionFailed(e)) await dropDevice();
    throw new KeyfileError(`${res.applied.length}件を保存しました。キー一覧の更新に失敗しました（${describeError(e)}）`);
  }
  setStatus("kf-status", `まとめて適用しました（${res.applied.length}件）`, "ok");
}

async function loadPresets() {
  if (location.protocol === "file:") return;
  try {
    const res = await fetch("presets/index.json", { cache: "no-store" });
    if (!res.ok) return;
    const list = await res.json();
    state.presets = Array.isArray(list.presets) ? list.presets.filter((p) => /^[\w.-]+\.json$/.test(p.file)) : [];
  } catch { state.presets = []; }
  const sel = $("kf-preset");
  for (const p of state.presets) {
    const o = document.createElement("option");
    o.value = p.file;
    o.textContent = p.title || p.file;
    sel.append(o);
  }
  render();
}

function openPreset(file) {
  return loadPlan(async () => {
    const res = await fetch(`presets/${file}`, { cache: "no-store" });
    if (!res.ok) throw new KeyfileError(`用意済みファイルを開けません（${res.status}）`);
    return res.text();
  }, file);
}

// ---- render ----
function btn(text, { on = false, disabled = false, onClick, cls = "" } = {}) {
  const b = document.createElement("button");
  b.textContent = text;
  b.className = `${cls} ${on ? "on" : ""}`.trim();
  b.disabled = disabled;
  if (onClick) b.addEventListener("click", onClick);
  return b;
}

function render() {
  const connected = !!state.device;
  const busy = state.busy;
  for (const mode of ["usb", "ble"]) {
    const el = $(`mode-${mode}`);
    const selected = state.mode === mode;
    el.classList.toggle("on", selected);
    el.setAttribute("aria-pressed", String(selected));
    el.disabled = connected || busy || !available[mode];
  }
  $("connect").disabled = connected || busy || !available[state.mode];
  $("disconnect").disabled = !connected || busy;
  $("conn-sub").textContent = connected ? "接続中" : "未接続";

  // targets
  const t = state.targets;
  const canSwitch = connected && !busy && state.mode === "usb" && state.device.identity.supportsTargetSwitch;
  $("target-note").textContent = state.mode === "ble" ? "接続先を切り替えるには有線 USB で接続してください。" : "タップで手動切替。";
  const tEl = $("targets");
  tEl.replaceChildren();
  const usbCurrent = t?.current === "USB";
  tEl.append(btn(`USB 有線${usbCurrent ? " ●" : t && !t.usbReady ? "（未接続）" : ""}`, {
    on: usbCurrent, disabled: !canSwitch,
    onClick: () => usbCurrent || guarded(() => switchTarget("USB", null), "target-status"),
  }));
  for (let s = 0; s < 3; s++) {
    const cur = t?.current === "BLE" && t.currentSlot === s;
    const reg = t ? (t.registeredMask >> s) & 1 : 0;
    const conn = t ? (t.connectedMask >> s) & 1 : 0;
    const note = cur ? " ●" : conn ? "（接続中）" : reg ? "（登録済）" : t ? "（空き）" : "";
    tEl.append(btn(`BT ${s + 1}${note}`, {
      on: cur, disabled: !canSwitch || (!cur && !reg),
      onClick: () => cur || guarded(() => switchTarget("BLE", s), "target-status"),
    }));
  }

  const canManage = canManageHostBond();
  $("host-bond").hidden = !canManage;
  const slot = t?.selectedSlot;
  const slotMask = slot == null ? 0 : 1 << slot;
  const registration = t?.registeredMask & slotMask ? "登録済み" : "空き";
  const connection = t?.connectedMask & slotMask ? "接続中" : "未接続";
  $("host-bond-slot").textContent = slotMask ? `選択中のBT ${slot + 1}・${registration}・${connection}` : "";
  $("host-bond-refresh").disabled = !canManage || busy;
  $("host-bond-clear").disabled = !canManage || busy || !canClearHostBond(t, slot);

  // cursor acceleration
  const ptr = state.pointer;
  $("pointer-bank").textContent = ptr ? `今のOS：${BANK_NAMES[ptr.bank]}` : "";
  const pEl = $("pointer-modes");
  pEl.replaceChildren();
  POINTER_LABELS.forEach((label, mode) => {
    const b = btn(label + (ptr?.mode === mode ? " ●" : ""), {
      on: state.pointerDraft === mode, disabled: !ptr || busy,
      onClick: () => {
        state.pointerDraft = mode;
        if (mode === ptr.mode) setStatus("pointer-status", `保存済み：${POINTER_LABELS[ptr.mode]}`, "ok");
        else setStatus("pointer-status", `未保存（本体は ${POINTER_LABELS[ptr.mode]}）`);
        render();
      },
    });
    b.dataset.pointerMode = String(mode);
    b.setAttribute("aria-pressed", String(state.pointerDraft === mode));
    pEl.append(b);
  });
  $("pointer-save").disabled = !ptr || busy || state.pointerDraft === ptr.mode;

  // banks
  const bEl = $("banks");
  bEl.replaceChildren();
  BANK_NAMES.forEach((name, i) => {
    const active = t?.osBank === i ? " ●" : "";
    bEl.append(btn(name + active, {
      on: state.bank === i, disabled: !connected || busy,
      onClick: () => guarded(async () => {
        state.bank = i;
        state.selected = null;
        state.hold = null;
        setStatus("hold-status", "");
        await loadKeys();
        setStatus("key-status", "");
      }, "key-status"),
    }));
  });

  // key grid
  const kEl = $("keys");
  kEl.replaceChildren();
  let p = 0;
  for (const size of ROW_SIZES) {
    const row = document.createElement("div");
    row.className = "row";
    for (let i = 0; i < size; i++, p++) {
      const pos = p;
      const b = state.keys[pos];
      const el = btn(b ? keyLabel(b.code) : "—", {
        cls: `key${pos === state.selected ? " sel" : ""}${b?.overridden ? " over" : ""}`,
        disabled: !b || busy,
        onClick: () => guarded(() => selectKey(pos), "hold-status"),
      });
      el.dataset.pos = String(pos);
      el.title = b ? `P${pos}（初期値 ${keyLabel(b.defaultCode)}）` : `P${pos}：変更できません`;
      row.append(el);
    }
    kEl.append(row);
  }

  // selected key editor
  const sel = state.selected != null ? state.keys[state.selected] : null;
  $("sel-title").textContent = sel ? `選択中：P${state.selected} ${keyLabel(sel.code)}` : "選択中：なし";
  const tap = $("tap-code");
  tap.disabled = !sel || busy;
  if (sel && tap.dataset.for !== `${state.bank}:${state.selected}:${sel.code}`) {
    tap.replaceChildren();
    for (let c = 0; c <= 0xff; c++) {
      if (!keyCodeAllowed(c)) continue;
      const o = document.createElement("option");
      o.value = String(c);
      o.textContent = keyLabel(c);
      tap.append(o);
    }
    tap.value = String(sel.code);
    tap.dataset.for = `${state.bank}:${state.selected}:${sel.code}`;
  }
  $("save").disabled = !sel || busy || Number(tap.value) === sel.code;
  $("reset").disabled = !sel || busy || !sel.overridden;

  const hold = $("hold-code");
  if (!state.hold) hold.selectedIndex = -1;
  hold.disabled = !state.hold || busy;
  $("hold-save").disabled = hold.disabled || Number(hold.value) === state.hold.code;
  $("hold-reset").disabled = hold.disabled || !state.hold.overridden;
  $("hold-editor").hidden = !state.device?.identity.supportsHoldEdit;

  // settings file
  const canKf = connected && !busy && !!state.device.identity.supportsKeyEdit;
  $("kf-export").disabled = !canKf;
  $("kf-open").disabled = !canKf;
  $("kf-preset").disabled = !canKf || state.presets.length === 0;
  $("kf-apply").disabled = !canKf || !state.plan?.changes.length;
  $("kf-cancel").disabled = busy || !state.plan;
  const list = $("kf-changes");
  list.replaceChildren();
  if (!state.plan) $("kf-summary").textContent = "";
  for (const c of state.plan?.changes ?? []) {
    const li = document.createElement("li");
    li.textContent = describeChange(c);
    list.append(li);
  }
}

// ---- wiring ----
for (const [code, label] of HOLD_LABELS) {
  const option = document.createElement("option");
  option.value = String(code);
  option.textContent = label;
  $("hold-code").append(option);
}
$("pointer-save").addEventListener("click", () => guarded(savePointer, "pointer-status"));
$("hold-code").addEventListener("change", render);
$("hold-save").addEventListener("click", () => guarded(() => saveHold(Number($("hold-code").value)), "hold-status"));
$("hold-reset").addEventListener("click", () => guarded(() => saveHold(state.hold.defaultCode), "hold-status"));
$("tap-code").addEventListener("change", render);
$("save").addEventListener("click", () => guarded(() => saveKey(Number($("tap-code").value)), "key-status"));
$("reset").addEventListener("click", () => guarded(() => saveKey(state.keys[state.selected].defaultCode), "key-status"));
$("kf-export").addEventListener("click", () => guarded(exportFile, "kf-status"));
$("kf-open").addEventListener("click", () => $("kf-file").click());
$("kf-file").addEventListener("change", (ev) => {
  const f = ev.target.files?.[0];
  ev.target.value = "";
  if (f) guarded(() => loadPlan(() => f.text(), f.name), "kf-status");
});
$("kf-preset").addEventListener("change", (ev) => {
  const file = ev.target.value;
  ev.target.value = "";
  if (file) guarded(() => openPreset(file), "kf-status");
});
$("kf-apply").addEventListener("click", () => guarded(applyPending, "kf-status"));
$("kf-cancel").addEventListener("click", () => { state.plan = null; setStatus("kf-status", "やめました"); render(); });
for (const mode of ["usb", "ble"]) {
  $(`mode-${mode}`).addEventListener("click", () => {
    state.mode = mode;
    setStatus("conn-status", "右R：未接続");
    render();
  });
}
$("host-bond-refresh").addEventListener("click", () => {
  if (canManageHostBond()) guarded(refreshHostBond, "host-bond-status");
});
$("host-bond-clear").addEventListener("click", () => {
  const device = state.device;
  const slot = state.targets?.selectedSlot;
  if (state.busy || !canManageHostBond() || !canClearHostBond(state.targets, slot)) return;
  if (window.confirm(`BT ${slot + 1} の登録を消去しますか？ この枠を使うには再ペアリングが必要です。`) &&
      state.device === device) {
    guarded(() => clearHostBond(slot), "host-bond-status");
  }
});
$("connect").addEventListener("click", () => guarded(connectInteractive, "conn-status"));
$("disconnect").addEventListener("click", () => guarded(dropDevice, "conn-status"));

if (available.usb) {
  navigator.serial.addEventListener("disconnect", (ev) => {
    if (ev.target === state.port || ev.port === state.port) dropDevice().then(render);
  });
  navigator.serial.addEventListener("connect", () => {
    if (!state.device && state.mode === "usb") guarded(connectGranted, "conn-status");
  });
  guarded(connectGranted, "conn-status");
}
if (available.usb || available.ble) loadPresets();
else $("unsupported").style.display = "block";
render();

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register("settings-sw.js").catch(() => {});
}

window.__pyuronSettings = state; // test hook (read-only use)
