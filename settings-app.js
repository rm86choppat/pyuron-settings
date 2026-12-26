// Pyuron Web settings over USB or Bluetooth.
import {
  BANK_NAMES, HOLD_LABELS, KEY_COUNT, ROW_SIZES, DeviceCommandError, DeviceTimeoutError,
  IdentityMismatchError, ProtocolError,
  keyCodeAllowed, keyLabel, openPyuron, encodeHostName,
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
  hosts: null,
  hostDraft: null,
  restoreHostId: null,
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
  if (e instanceof DeviceCommandError) {
    const hints = {
      FULL: "5台登録済みです。入れ替える端末の［再登録］を選んでください。",
      STALE: "端末の状態が変わりました。［更新］で対象を確認してください。",
      BUSY: "処理中です。操作を止めてから［更新］で状態を確認してください。",
      NAME: "重複しない名前を24バイト以内で指定してください。",
    };
    return hints[e.code] ? `${hints[e.code]}（${e.code}）` : `本体がエラーを返しました（${e.code}）。接続状態を確認してください。`;
  }
  if (e instanceof KeyfileError) return e.message;
  if (e instanceof IdentityMismatchError) return `Pyuron右Rの設定対応ファームを確認してください（${e.message}）`;
  if (e instanceof DeviceTimeoutError) return "右Rから応答がありません。［更新］で状態を確認するか、接続し直してください";
  if (state.mode === "ble") {
    if (e?.name === "NotFoundError") return "右Rが未選択か、設定サービスが見つかりません。Bluetoothと右Rのファームを確認してください";
    if (e?.name === "NetworkError" || e?.name === "InvalidStateError") return "右RとのBluetooth通信が切れたか、接続できませんでした。Bluetoothを確認して再接続してください";
  }
  if (e?.name === "NotFoundError") return "ポートが選ばれませんでした";
  if (e?.name === "NetworkError" || e?.name === "InvalidStateError") return "ポートを開けませんでした。他のタブやアプリを閉じて［右Rに接続］を押してください";
  return e?.message ?? String(e);
}

function connectionFailed(e) {
  return e?.name === "NetworkError" || /closed|lost|disconnected/i.test(e?.message ?? "") ||
    (state.mode === "ble" && (e instanceof DeviceTimeoutError || e instanceof ProtocolError));
}

async function guarded(fn, statusId) {
  if (state.busy) return;
  const device = state.device;
  if (statusId === "target-status" || statusId === "conn-status") setStatus("target-status", "");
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
    if (state.device?.disconnected) await lostConnection();
    state.busy = false;
    render();
  }
}

// ---- connection ----
async function attachDevice(device, port = null) {
  state.device = device;
  state.port = port;
  try {
    if (device.identity.supportsHosts) {
      try { await refreshHosts({ initial: true }); }
      catch (error) {
        state.targets = await device.getTargets();
        setStatus("target-status", describeError(error), "err");
      }
    } else {
      state.targets = await device.getTargets();
    }
    state.bank = state.targets.osBank >= 0 ? state.targets.osBank : 0;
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
        else lostConnection();
      },
    });
    await attachDevice(device);
    return;
  }
  if (await connectGranted()) return;
  await tryPort(await navigator.serial.requestPort());
}

async function lostConnection() {
  await dropDevice();
  setStatus("conn-status", "通信が切れました。右Rを確認して［右Rに接続］を押してください。", "err");
  render();
}

async function dropDevice() {
  if ($("host-repair").open) $("host-repair").close("cancel");
  setStatus("target-status", "");
  const d = state.device;
  state.device = null;
  state.port = null;
  state.targets = null;
  state.hosts = null;
  state.hostDraft = null;
  state.restoreHostId = null;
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
  if (state.device.identity.supportsHosts) await refreshHosts();
  else if (state.pointer?.bank !== state.targets.osBank) await loadPointer();
  setStatus("target-status", "切り替えました", "ok");
}

function sameOutput(hosts, targets) {
  if (hosts.input === "USB") return targets.current === "USB";
  if (hosts.input === "NONE") return targets.current !== "USB";
  return targets.current === "BLE" && targets.currentSlot >= 0 && !!(targets.connectedMask & (1 << targets.currentSlot));
}

async function refreshHosts({ initial = false } = {}) {
  const device = state.device;
  let hosts = await device.getHosts();
  let targets = await device.getTargets();
  // A physical switch can land between the host list and the output snapshot.
  if (!sameOutput(hosts, targets)) {
    hosts = await device.getHosts();
    targets = await device.getTargets();
    if (!sameOutput(hosts, targets)) throw new Error("出力先が変化しています。［更新］で確認してください。");
  }
  if (state.device !== device) throw new Error("通信が切れました。右Rに接続し直してください。");
  if (state.hostDraft?.rev !== hosts.rev) state.hostDraft = null;
  state.hosts = hosts;
  state.targets = targets;
  if (!initial && state.pointer?.bank !== targets.osBank) await loadPointer();
}

async function ensureUsbInput() {
  if (state.hosts.input === "USB" && state.targets.current === "USB" && state.targets.preferred === "USB") return;
  const previous = state.hosts.rows.find((row) => row.id === state.hosts.input);
  await state.device.setTarget("USB");
  state.restoreHostId = previous?.id ?? state.restoreHostId;
  // Switching output advances the revision. Reserve only against the new snapshot.
  await refreshHosts();
  if (state.hosts.input !== "USB" || state.targets.preferred !== "USB" || state.targets.current !== "USB") {
    throw new Error("USB入力に移れませんでした。［更新］で出力先を確認してください。");
  }
}

async function changeHost(command, rev, id, os, name) {
  const device = state.device;
  try {
    if (command === "HOST_ADD") {
      await ensureUsbInput();
      rev = state.hosts.rev;
    }
    await device.changeHost(command, rev, id, os, name);
    if (command === "HOST_SELECT") state.restoreHostId = null;
    state.hostDraft = null;
    await refreshHosts();
    setStatus("target-status", "端末情報を更新しました", "ok");
  } catch (error) {
    // Never replay a mutation: a lost response may follow a successful save.
    state.hostDraft = null;
    state.hosts = null;
    if (connectionFailed(error)) await dropDevice();
    else if (state.device === device) {
      try { await refreshHosts(); } catch { /* list remains unavailable; refresh explicitly */ }
    }
    if (error instanceof DeviceCommandError) throw error;
    throw new Error(`結果未確認。更新して端末情報を確認してください（${describeError(error)}）`);
  }
}

function hostName(row) {
  return row.name || `${row.os >= 0 ? BANK_NAMES[row.os] : "未命名"} 端末 ${BigInt(`0x${row.id}`)}`;
}

async function repairHost(original) {
  const id = original.id;
  const device = state.device;
  try {
    await refreshHosts();
    await ensureUsbInput();
    const row = state.hosts.rows.find((host) => host.id === id);
    if (!row || !row.name || row.connected || !row.registered) throw new Error("対象端末の接続状態が変わりました");
    if (row.name !== original.name || row.os !== original.os) throw new Error("対象端末の名前または配列が変わりました");
    const prepared = await device.prepareHostRepair(state.hosts.rev, id);
    if (state.device !== device) return;
    const dialog = $("host-repair");
    $("repair-title").textContent = `${hostName(row)}（${BANK_NAMES[row.os] ?? "配列未指定"}）だけを再登録しますか？`;
    $("repair-detail").textContent = "この端末とのBluetooth登録だけを消去します。元には戻せません。名前と配列、他の端末、左右間の登録は保持されます。";
    $("repair-confirm").textContent = `${hostName(row)}だけ再登録`;
    dialog.returnValue = "cancel";
    const closed = new Promise((resolve) => dialog.addEventListener("close", resolve, { once: true }));
    dialog.showModal();
    await closed;
    if (state.device !== device || device.disconnected) return;
    const confirmed = dialog.returnValue === "repair";
    await device.finishHostRepair(prepared.rev, id, prepared.token, confirmed);
    state.hostDraft = null;
    await refreshHosts();
    setStatus("target-status", confirmed ? "対象端末のBluetooth設定でPyuronを削除し、追加し直してください。" : "再登録を中止しました", "ok");
  } catch (error) {
    state.hostDraft = null;
    state.hosts = null;
    if (connectionFailed(error)) await dropDevice();
    else if (state.device === device) {
      try { await refreshHosts(); } catch { /* explicit refresh needed */ }
    }
    throw new Error(`再登録の結果を確認してください（${describeError(error)}）`);
  }
}

function nextStep(title, message, tone = "") {
  const panel = $("next-step");
  panel.className = `next-step ${tone}`;
  const badge = document.createElement("span");
  badge.className = "badge";
  badge.textContent = title;
  panel.replaceChildren(badge, message);
}

function renderConnection(namedHosts) {
  const t = state.targets;
  const hosts = state.hosts;
  const input = $("host-input");
  input.hidden = !namedHosts;
  const error = [$("conn-status"), $("target-status")].find((el) => el.classList.contains("err"));
  if (!state.device) {
    nextStep("未接続", "右Rをデータ通信対応USBケーブルでつなぎ［右Rに接続］を押してください。確認・名前や配列の変更は［無線 Bluetooth］でもできます。");
  } else if (!namedHosts) {
    nextStep("接続中", "下のボタンで出力先を確認できます。");
  } else if (!hosts) {
    input.textContent = "端末一覧を取得できませんでした";
    nextStep("失敗", "［更新］で端末情報を読み直してください。", "failed");
  } else {
    const actual = hosts.rows.find((row) => row.id === hosts.input);
    const selected = hosts.rows.find((row) => row.id === hosts.selected);
    const usb = hosts.input === "USB";
    const output = usb ? "USB有線" : actual ? `Bluetooth（BT ${t.currentSlot + 1}）` : "なし";
    const summary = document.createElement("strong");
    summary.textContent = `現在の出力先：${output}　端末：${actual ? hostName(actual) : usb ? "USB" : "なし"}　OS配列：${BANK_NAMES[t.osBank] ?? "未指定"}`;
    const channel = document.createElement("small");
    channel.textContent = `設定通信：${state.mode === "usb" ? "USB" : "Bluetooth"}（右R）`;
    if (selected && selected !== actual) channel.textContent += `　選択中：${hostName(selected)}`;
    input.replaceChildren(summary, document.createElement("br"), channel);
    const pending = selected?.stage > 1 ? selected : hosts.rows.find((row) => row.stage > 1);
    if (state.mode === "ble") {
      nextStep("BLE閲覧・編集", "切替・追加・再登録は有線USBで右Rに接続して続けてください。");
    } else if (!t.usbReady) {
      nextStep("USB未接続", "データ通信対応USBケーブルで右Rをつないでから［更新］を押してください。");
    } else if (pending && (!usb || t.preferred !== "USB")) {
      nextStep("登録を続ける", `${hostName(pending)} の登録を続けるには［USB有線に切替］を押してください。`);
    } else if (pending) {
      const os = BANK_NAMES[pending.os] ?? "配列未指定";
      const name = `${hostName(pending)}（${os}）`;
      if (pending.stage === 4 && pending.registered) {
        nextStep("登録を検出", `${name} で試し打ちして問題なければ［登録を確定］を押してください。`);
      } else if (pending.stage === 3) {
        nextStep("再登録要確認", `${name} の［再登録を確認］または［元の登録を維持］を選んでください。`);
      } else if (pending.stage === 5) {
        nextStep("再登録待ち", `${name} のBluetooth設定から古い「Pyuron」を削除してから再追加し、［更新］を押してください。`);
      } else {
        const settings = os === "Mac" ? "システム設定 → Bluetooth" : "設定 → Bluetooth";
        const cancel = pending.stage === 2 ? "、やめる場合は［取消］" : "";
        nextStep("ペアリング待ち", `${name}
1. ${os} の「${settings}」を開く
2. 一覧の「Pyuron」を選んで接続する
3. ［更新］を押して確認する。見つからない場合は［登録を再開］${cancel}。`);
      }
    } else if (!usb && !actual) {
      nextStep("未接続", "どの端末にも出力していません。下の［切替］または［USB有線に切替］を選んでください。");
    } else {
      nextStep("入力中", `${usb ? "USB" : hostName(actual)}（${BANK_NAMES[t.osBank] ?? "配列未指定"}）に入力できます。別端末へ移すには下の［切替］。`, "active");
    }
  }
  if (error) nextStep("失敗", error.textContent, "failed");
  for (const el of [$("target-status"), $("conn-status")]) el.hidden = el === error;
}

function renderHosts(canSwitch) {
  const hosts = state.hosts;
  const busy = state.busy;
  const wired = canSwitch && state.targets?.usbReady;
  const usb = wired && hosts?.input === "USB" && state.targets.current === "USB" && state.targets.preferred === "USB";
  const actions = $("host-actions");
  actions.replaceChildren();
  const total = document.createElement("strong");
  total.textContent = `端末 ${hosts?.rows.length ?? "–"} / 5`;
  actions.append(total);
  actions.append(btn("更新", { disabled: busy, onClick: () => guarded(refreshHosts, "target-status") }));
  const restore = hosts?.rows.find((row) => row.id === state.restoreHostId && row.registered && row.stage === 1);
  if (restore && hosts.input !== restore.id) actions.append(btn("元の入力先へ戻す", { disabled: !canSwitch,
    onClick: () => guarded(() => changeHost("HOST_SELECT", hosts.rev, restore.id), "target-status") }));
  actions.append(btn("＋端末を追加（Mac等）", { disabled: !wired || !hosts || hosts.rows.length >= 5,
    onClick: () => { state.hostDraft = { rev: hosts.rev, id: null, name: "", os: 0 }; render(); } }));
  if (hosts?.rows.length >= 5) {
    const full = document.createElement("div");
    full.className = "next-step failed";
    full.textContent = "失敗：5台登録済みです。入れ替える端末の［再登録］を選んでください。";
    actions.append(full);
  }
  const stages = { 2: "ペアリング待ち", 3: "再登録要確認", 4: "要確認", 5: "再登録待ち" };
  const rows = $("host-rows");
  rows.replaceChildren();
  for (const row of hosts?.rows ?? []) {
    const line = document.createElement("div");
    line.className = "host-row";
    const label = document.createElement("span");
    label.className = "host-name";
    const active = hosts.input === row.id;
    const status = stages[row.stage] ?? (active ? `入力中（BT ${state.targets.currentSlot + 1}）` :
      row.connected ? "接続中（待機）" : "未接続");
    const marker = document.createElement("span");
    marker.className = active ? "current-host" : row.connected ? "standby-host" : "idle-host";
    marker.textContent = row.connected ? "● " : "○ ";
    label.append(marker, `${hostName(row)} · ${BANK_NAMES[row.os] ?? "配列を指定"} · ${status}`);
    line.append(label);
    if (row.stage === 1) {
      line.append(btn(active ? "入力中" : "切替", { on: active, disabled: !canSwitch || active || !row.registered,
        onClick: () => guarded(() => changeHost("HOST_SELECT", hosts.rev, row.id), "target-status") }));
      line.append(btn("編集", { disabled: busy,
        onClick: () => { state.hostDraft = { rev: hosts.rev, id: row.id, name: row.name, os: row.os }; render(); } }));
      line.append(btn("再登録", { disabled: !canSwitch || !state.targets?.usbReady || row.connected || !row.registered || !row.name,
        onClick: () => guarded(() => repairHost(row), "target-status") }));
    } else if (row.stage === 2 || row.stage === 5) {
      line.append(btn("登録を再開", { disabled: !usb || row.registered,
        onClick: () => guarded(() => changeHost("HOST_RESUME", hosts.rev, row.id), "target-status") }));
      if (row.stage === 2) line.append(btn("取消", { disabled: !usb || row.registered,
        onClick: () => guarded(() => changeHost("HOST_CANCEL", hosts.rev, row.id), "target-status") }));
    } else if (row.stage === 3 && row.registered) {
      line.append(btn("再登録を確認", { disabled: !canSwitch || !state.targets?.usbReady || row.connected || !row.name,
        onClick: () => guarded(() => repairHost(row), "target-status") }));
      line.append(btn("元の登録を維持", { disabled: !usb,
        onClick: () => guarded(() => changeHost("HOST_ABORT", hosts.rev, row.id), "target-status") }));
    } else if (row.stage === 4 && !row.registered) {
      line.append(btn("登録を再開", { disabled: !usb,
        onClick: () => guarded(() => changeHost("HOST_RESUME", hosts.rev, row.id), "target-status") }));
    } else if (row.stage === 4 && row.registered) {
      line.append(btn("登録を確定", { disabled: !usb, onClick: () => {
        if (confirm(`${hostName(row)} として現在のBluetooth登録を確定しますか？`)) {
          guarded(() => changeHost("HOST_ACCEPT", hosts.rev, row.id), "target-status");
        }
      } }));
    }
    if ([1, 3].includes(row.stage) && (!row.name || row.connected)) {
      const reason = document.createElement("small");
      reason.style.flexBasis = "100%";
      reason.textContent = !row.name ? "先に名前を付けてから再登録できます。" : "対象端末のBluetoothをOFFにしてから［更新］を押すと再登録できます。";
      line.append(reason);
    }
    rows.append(line);
  }
  const editor = $("host-editor");
  editor.replaceChildren();
  const draft = state.hostDraft;
  if (!draft) return;
  const box = document.createElement("div");
  box.className = "host-edit";
  const title = document.createElement("strong");
  title.textContent = draft.id ? `${hostName(hosts.rows.find((row) => row.id === draft.id))} を編集` : "端末を追加";
  box.append(title);
  if (!draft.id && !usb) {
    const note = document.createElement("p");
    note.textContent = "保存時に出力先をUSBに切り替えます。追加後は［元の入力先へ戻す］で戻せます。";
    box.append(note);
  }
  const nameLabel = document.createElement("label");
  nameLabel.textContent = draft.id ? "名前（手入力） " : "名前（任意） ";
  const name = document.createElement("input");
  name.type = "text";
  name.value = draft.name;
  name.placeholder = "端末名を入力";
  name.disabled = busy;
  const count = document.createElement("small");
  const updateCount = () => { count.textContent = ` ${new TextEncoder().encode(name.value.trim().normalize("NFC")).length} / 24バイト`; };
  name.addEventListener("input", () => { draft.name = name.value; updateCount(); });
  updateCount();
  nameLabel.append(name, count);
  const osLabel = document.createElement("label");
  osLabel.textContent = "配列 ";
  const os = document.createElement("select");
  const unknown = new Option("配列を指定", "-1");
  unknown.disabled = true;
  os.append(unknown, ...BANK_NAMES.map((bank, index) => new Option(bank, String(index))));
  os.value = String(draft.os);
  os.disabled = busy;
  os.addEventListener("change", () => { draft.os = Number(os.value); });
  osLabel.append(os);
  box.append(nameLabel, osLabel, btn("保存", { on: true, disabled: busy,
    onClick: () => {
      try {
        if (draft.os < 0) throw new Error("配列を選択してください");
        if (draft.id || draft.name.trim()) encodeHostName(draft.name);
      } catch (error) { setStatus("target-status", describeError(error), "err"); renderConnection(true); return; }
      guarded(() => changeHost(draft.id ? "HOST_EDIT" : "HOST_ADD", draft.rev, draft.id, draft.os, draft.name), "target-status");
    } }),
    btn("閉じる", { disabled: busy, onClick: () => { state.hostDraft = null; render(); } }));
  editor.append(box);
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
  const namedHosts = connected && state.device.identity.supportsHosts;
  tEl.replaceChildren();
  renderConnection(namedHosts);
  const usbCurrent = t?.current === "USB" && (!namedHosts || t.preferred === "USB");
  tEl.append(btn(namedHosts ? (usbCurrent ? "USB入力中" : "USB有線に切替") : `USB 有線${usbCurrent ? " ●" : t && !t.usbReady ? "（未接続）" : ""}`, {
    on: usbCurrent, disabled: !canSwitch || (namedHosts && (!t?.usbReady || usbCurrent)),
    onClick: () => usbCurrent || guarded(() => switchTarget("USB", null), "target-status"),
  }));
  $("host-management").hidden = !namedHosts;
  if (namedHosts) {
    $("target-note").textContent = "";
    renderHosts(canSwitch);
  }
  for (let s = 0; !namedHosts && s < 3; s++) {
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
    setStatus("target-status", "");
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
    if (ev.target === state.port || ev.port === state.port) lostConnection();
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
