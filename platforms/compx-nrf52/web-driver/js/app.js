import {
  BUTTON_SLOTS,
  MOUSE_APP_BASE,
  MOUSE_PROGRAM_TOP,
  MOUSE_READ_TOP,
  RECEIVER_APP_BASE,
  TARGET_LOCAL,
  TARGET_RELAY,
  TESTED_BL_VERSION,
  decodeAction,
  encodeActionPreset,
  hexBytes,
} from './protocol.js';

import {
  CompxClient,
  MockTransport,
  WebHidTransport,
  getHidFilters,
  isWebHidSupported,
} from './transport.js';

import {
  auditFirmware,
  computeSha256,
  dumpBootloaderBackup,
  encodeIntelHex,
  flashBootloaderImage,
  parseIntelHex,
  verifyBootloaderImage,
} from './hex.js';

const THEME_KEY = 'compx-web-driver-theme';
const MAX_LOGS = 300;
const MAX_WATCH_POINTS = 64;
const WATCH_INTERVAL_MS = 250;
const FLASH_MAP_TOTAL = 0x95000;

const MODE_LABELS = {
  mouse: 'Chuột cắm dây (258a:2018)',
  receiver: 'Receiver 2.4 GHz (258a:2031)',
  bootloader: 'Bootloader (258a:2103)',
};

const state = {
  client: null,
  mockTransport: null,
  demoMode: '',
  disconnecting: false,
  busy: false,
  profileCount: 3,
  activeProfile: 1,
  linkState: null,
  demoLinkDropped: false,
  rfIdHex: '',
  rfIdRevealed: false,
  buttonRows: new Map(), // `${profile}:${layer}:${code}` -> { bytes, decoded, verified }
  editingSlot: null,
  watchTimer: null,
  watchRunning: false,
  watchPausedByHidden: false,
  watchHistory: [], // { rttMs, linked }
  watchTotalSamples: 0,
  watchDrops: 0,
  watchRttSum: 0,
  watchRttCount: 0,
  hexTarget: 'mouse',
  loadedHex: null, // { name, text, parsed, sha256, audit }
  blVersion: null, // { hex, isTested }
  activeAbort: null,
  logs: [],
  logFilter: 'all',
  toastTimer: null,
};

const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, text = '') {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'className') node.className = v;
    else if (k === 'dataset' && typeof v === 'object') {
      for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = dv;
    } else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, String(v));
  }
  if (text !== '') node.textContent = text;
  return node;
}

function fmtHexAddr(n, width = 5) {
  return `0x${(n >>> 0).toString(16).toUpperCase().padStart(width, '0')}`;
}

function fmtBytes(n) {
  if (n >= 1024) return `${n.toLocaleString('en-US')} B (${(n / 1024).toFixed(1)} KB)`;
  return `${n} B`;
}

function showToast(msg, kind = 'ok') {
  const bar = $('toast-bar');
  bar.textContent = msg;
  bar.className = `toast-bar toast-${kind}`;
  bar.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    bar.hidden = true;
  }, 4500);
}

function currentTarget() {
  return getEffectiveMode() === 'receiver' ? TARGET_RELAY : TARGET_LOCAL;
}

function getEffectiveMode() {
  if (!state.client) return null;
  if (state.client.isDemo && state.demoMode) return state.demoMode;
  return state.client.mode;
}

/* ───────── Theme ───────── */

function applyTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    // ignore storage errors
  }
}

function initTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem(THEME_KEY);
  } catch {
    saved = null;
  }
  if (saved === 'dark' || saved === 'light') {
    applyTheme(saved);
  } else {
    const prefersDark = globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches;
    applyTheme(prefersDark ? 'dark' : 'light');
  }
  $('btn-theme').addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });
}

/* ───────── Tabs (keyboard accessible) ───────── */

function initTabs() {
  const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
  const activate = (tab, focus = false) => {
    for (const t of tabs) {
      const selected = t === tab;
      t.classList.toggle('active', selected);
      t.setAttribute('aria-selected', String(selected));
      t.tabIndex = selected ? 0 : -1;
      const panel = $(t.getAttribute('aria-controls'));
      if (panel) panel.hidden = !selected;
    }
    if (focus) tab.focus();
  };

  tabs.forEach((tab, idx) => {
    tab.addEventListener('click', () => {
      activate(tab);
      if (tab.id === 'tab-buttons') {
        maybeAutoLoadButtons();
      }
    });
    tab.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        activate(tabs[(idx + 1) % tabs.length], true);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        activate(tabs[(idx - 1 + tabs.length) % tabs.length], true);
      } else if (e.key === 'Home') {
        e.preventDefault();
        activate(tabs[0], true);
      } else if (e.key === 'End') {
        e.preventDefault();
        activate(tabs[tabs.length - 1], true);
      }
    });
  });
}

/* ───────── Log Ring Buffer ───────── */

function pushLog(entry) {
  const ts = entry.ts instanceof Date
    ? entry.ts.toTimeString().slice(0, 8)
    : (typeof entry.ts === 'number'
      ? new Date(entry.ts).toTimeString().slice(0, 8)
      : String(entry.ts ?? new Date().toTimeString().slice(0, 8)));

  const row = {
    ts,
    dir: String(entry.dir ?? 'SYS').toUpperCase(),
    cmd: entry.cmd !== undefined && entry.cmd !== null ? String(entry.cmd) : '—',
    status: entry.status !== undefined && entry.status !== null && entry.status !== '' ? String(entry.status) : '—',
    rttMs: typeof entry.rttMs === 'number' ? entry.rttMs : null,
    detail: entry.detail ? String(entry.detail) : '',
    hex: entry.hex ? String(entry.hex) : '',
  };

  state.logs.push(row);
  if (state.logs.length > MAX_LOGS) {
    state.logs.splice(0, state.logs.length - MAX_LOGS);
  }
  renderLogs();
}

function isErrorLog(entry) {
  if (entry.dir === 'ERR') return true;
  const st = entry.status.toUpperCase();
  if (st.includes('A2') || st.includes('A3') || st.includes('A4')) return true;
  if (entry.detail.toLowerCase().includes('lỗi') || entry.detail.toLowerCase().includes('error')) return true;
  return false;
}

function renderLogs() {
  const tbody = $('log-tbody');
  const filtered = state.logs.filter((row) => {
    if (state.logFilter === 'error') return isErrorLog(row);
    if (state.logFilter === 'txrx') return row.dir === 'TX' || row.dir === 'RX';
    return true;
  });

  tbody.textContent = '';
  if (filtered.length === 0) {
    const tr = el('tr');
    tr.appendChild(el('td', { colspan: '6', className: 'empty-cell' }, 'Không có bản ghi phù hợp.'));
    tbody.appendChild(tr);
    return;
  }

  const frag = document.createDocumentFragment();
  for (let i = filtered.length - 1; i >= 0; i -= 1) {
    const r = filtered[i];
    const tr = el('tr');
    tr.appendChild(el('td', {}, r.ts));

    const dirBadge = el(
      'span',
      {
        className: `badge ${
          isErrorLog(r) ? 'badge-err' : r.dir === 'TX' ? 'badge-neutral' : r.dir === 'RX' ? 'badge-ok' : 'badge-neutral'
        }`,
      },
      r.dir,
    );
    const tdDir = el('td');
    tdDir.appendChild(dirBadge);
    tr.appendChild(tdDir);

    tr.appendChild(el('td', {}, r.cmd));

    const stTd = el('td', {}, r.status);
    if (r.status.toUpperCase().includes('A4')) stTd.style.color = 'var(--err)';
    else if (r.status.toUpperCase().includes('A0')) stTd.style.color = 'var(--warn)';
    else if (r.status.toUpperCase().includes('A1')) stTd.style.color = 'var(--ok)';
    tr.appendChild(stTd);

    tr.appendChild(el('td', {}, r.rttMs !== null ? `${r.rttMs.toFixed(1)} ms` : '—'));

    const payload = [r.hex, r.detail].filter(Boolean).join(' · ');
    const shortPayload = payload.length > 96 ? `${payload.slice(0, 96)}…` : (payload || '—');
    tr.appendChild(el('td', { className: 'log-hex', title: payload || undefined }, shortPayload));
    frag.appendChild(tr);
  }
  tbody.appendChild(frag);
}

/* ───────── Connection & UI State ───────── */

function updateStatusPill() {
  const pill = $('status-pill');
  const text = $('status-text');
  const rtt = $('status-rtt');
  const mode = getEffectiveMode();

  if (!state.client || !state.client.connected) {
    pill.className = 'status-pill status-idle';
    text.textContent = 'Chưa kết nối';
    rtt.hidden = true;
    return;
  }

  const demoTag = state.client.isDemo ? ' (Demo)' : '';
  const modeShort = mode === 'mouse'
    ? 'Chuột 2018'
    : mode === 'receiver'
      ? 'Receiver 2031'
      : mode === 'bootloader'
        ? 'Bootloader 2103'
        : 'Đã kết nối';

  if (mode === 'receiver' && state.linkState === false) {
    pill.className = 'status-pill status-warn';
    text.textContent = `${modeShort}${demoTag} · Mất link`;
  } else {
    pill.className = 'status-pill status-ok';
    text.textContent = `${modeShort}${demoTag}`;
  }

  if (typeof state.client.lastRttMs === 'number' && state.client.lastRttMs > 0) {
    rtt.textContent = `${state.client.lastRttMs.toFixed(1)} ms`;
    rtt.hidden = false;
  } else {
    rtt.hidden = true;
  }
}

function populateProfileSelects(count, active) {
  const safeCount = Math.max(1, Math.min(8, Number(count) || 3));
  const safeActive = Math.max(1, Math.min(safeCount, Number(active) || 1));
  state.profileCount = safeCount;
  state.activeProfile = safeActive;

  for (const id of ['overview-profile-select', 'btn-profile-select']) {
    const sel = $(id);
    const prev = Number(sel.value);
    sel.textContent = '';
    for (let p = 1; p <= safeCount; p += 1) {
      sel.appendChild(el('option', { value: String(p) }, id === 'overview-profile-select' ? `Profile ${p}` : String(p)));
    }
    if (id === 'overview-profile-select') sel.value = String(safeActive);
    else sel.value = String(prev >= 1 && prev <= safeCount ? prev : safeActive);
  }
  $('m-profile-sub').textContent = `Giới hạn an toàn: 1..${safeCount}`;
}

function setBusy(busy) {
  state.busy = busy;
  syncControls();
  document.querySelectorAll('#buttons-tbody button').forEach((btn) => {
    btn.disabled = busy;
  });
}

function syncControls() {
  const connected = Boolean(state.client && state.client.connected);
  const mode = getEffectiveMode();
  const isApp = mode === 'mouse' || mode === 'receiver';
  const isReceiver = mode === 'receiver';
  const isMouse = mode === 'mouse';
  const isBootloader = mode === 'bootloader';
  const isDemo = Boolean(state.client && state.client.isDemo);

  $('btn-connect').disabled = state.busy || !isWebHidSupported();
  $('btn-disconnect').disabled = !connected;
  $('demo-mode-select').disabled = state.busy;
  $('demo-mode-select').value = isDemo ? (state.demoMode || mode) : '';
  if (!isWebHidSupported()) {
    $('browser-banner').hidden = isDemo;
  }

  $('btn-refresh-overview').disabled = !connected || state.busy;
  $('overview-profile-select').disabled = !isApp || state.busy;
  $('btn-apply-profile').disabled = !isApp || state.busy;
  $('btn-watch-toggle').disabled = !isReceiver || (state.busy && !state.watchRunning);
  $('btn-watch-toggle').textContent = state.watchRunning ? 'Dừng' : 'Bắt đầu';
  $('btn-rfid-toggle').disabled = !isReceiver || !state.rfIdHex;

  const demoLinkBtn = $('btn-demo-toggle-link');
  demoLinkBtn.hidden = !(isReceiver && isDemo);
  demoLinkBtn.textContent = state.demoLinkDropped ? 'Khôi phục link 2.4 GHz' : 'Giả lập mất link';
  demoLinkBtn.disabled = state.busy;

  // Strictly only show Enter Bootloader on wired mouse 258a:2018 (never receiver 258a:2031)
  $('card-enter-bl').hidden = !isMouse;
  $('btn-enter-bl').disabled = !isMouse || state.busy;

  // Buttons tab
  $('btn-profile-select').disabled = !isApp || state.busy;
  $('btn-layer-select').disabled = !isApp || state.busy;
  $('btn-read-buttons').disabled = !isApp || state.busy;

  // Firmware tab
  $('demo-hex-bar').hidden = !isDemo;
  $('btn-demo-hex-safe').disabled = state.busy;
  $('btn-demo-hex-overflow').disabled = state.busy;

  $('btn-bl-check').disabled = !isBootloader || state.busy;
  $('btn-bl-dump').disabled = !isBootloader || state.busy;
  $('btn-bl-verify').disabled = !isBootloader || !state.loadedHex || state.busy;
  $('btn-bl-dryrun').disabled = !isBootloader || !state.loadedHex || state.busy;
  $('btn-bl-abort').hidden = !state.activeAbort;

  // Flash gate: bootloader + mouse target + audit PASS + flashAllowed + GetBLFW b0010000 + checkbox
  const auditOk = Boolean(state.loadedHex?.audit?.ok && state.loadedHex?.audit?.flashAllowed);
  const blTested = Boolean(state.blVersion?.isTested);
  const confirmed = $('chk-flash-confirm').checked;
  const targetIsMouse = state.hexTarget === 'mouse';
  const canFlash = isBootloader && targetIsMouse && auditOk && blTested && confirmed && !state.busy;
  $('btn-bl-flash').disabled = !canFlash;

  const lockReason = $('bl-lock-reason');
  if (!isBootloader) {
    lockReason.textContent = 'Kết nối Bootloader 258a:2103 (hoặc Demo Bootloader) để mở khóa thao tác.';
  } else if (!targetIsMouse) {
    lockReason.textContent = 'Đích Receiver (258a:2113) bị khóa flash hoàn toàn do chưa được đặc tả.';
  } else if (!state.loadedHex) {
    lockReason.textContent = 'Chưa nạp file firmware .hex.';
  } else if (!auditOk) {
    lockReason.textContent = 'File .hex chưa đạt kiểm tra an toàn (audit FAIL).';
  } else if (!blTested) {
    lockReason.textContent = `Cần bấm "Kiểm tra GetBLFW" và khớp ${formatBlHex(TESTED_BL_VERSION)} trước khi flash.`;
  } else if (!confirmed) {
    lockReason.textContent = 'Hãy tick ô xác nhận đã sao lưu firmware gốc để mở khóa nút Flash.';
  } else {
    lockReason.textContent = 'Đã đủ điều kiện an toàn để flash chuột (258a:2103).';
  }

  updateStatusPill();
  syncHeroLed();
}

function syncHeroLed() {
  const led = $('hero-mouse-led');
  if (!led) return;
  const mode = getEffectiveMode();
  led.classList.remove('led-ok', 'led-warn', 'led-accent');
  if (!state.client || !state.client.connected) return;
  if (mode === 'bootloader') led.classList.add('led-accent');
  else if (mode === 'receiver' && state.demoLinkDropped) led.classList.add('led-warn');
  else led.classList.add('led-ok');
}

function resetOverview() {
  $('m-mode').textContent = '—';
  $('m-mode-sub').textContent = 'Chọn USB (WebHID) hoặc Demo';
  $('m-fw').textContent = '—';
  $('m-fw-sub').textContent = 'PID: —';
  $('m-battery').textContent = '—';
  $('m-battery-bar').style.width = '0%';
  $('m-battery-sub').textContent = '—';
  $('m-link-dot').className = 'dot dot-muted';
  $('m-link-text').textContent = '—';
  $('m-link-sub').textContent = 'Áp dụng cho Receiver 258a:2031';
  state.linkState = null;
  state.rfIdHex = '';
  state.rfIdRevealed = false;
  state.blVersion = null;
  updateBlBadge();
  renderRfId();
  clearWatch();
}

function renderRfId() {
  const box = $('rfid-value');
  const btn = $('btn-rfid-toggle');
  if (!state.rfIdHex) {
    box.textContent = getEffectiveMode() === 'receiver' ? '—' : 'Không áp dụng';
    box.className = 'code-box';
    btn.textContent = 'Hiện';
    return;
  }
  box.textContent = state.rfIdRevealed ? state.rfIdHex : '••••••••••••';
  box.className = 'code-box mono code-box-spaced';
  btn.textContent = state.rfIdRevealed ? 'Ẩn' : 'Hiện';
}

function formatBlHex(hex) {
  const clean = String(hex || '').replace(/\s+/g, '').toLowerCase();
  return clean ? clean.replace(/(.{2})(?=.)/g, '$1 ') : '—';
}

function updateBlBadge() {
  const badge = $('bl-ver-badge');
  if (!state.blVersion) {
    badge.className = 'badge badge-neutral mono';
    badge.textContent = 'GetBLFW: chưa kiểm tra';
    return;
  }
  const formatted = formatBlHex(state.blVersion.hex);
  if (state.blVersion.isTested) {
    badge.className = 'badge badge-ok mono';
    badge.textContent = `GetBLFW: ${formatted} (OK)`;
  } else {
    badge.className = 'badge badge-err mono';
    badge.textContent = `GetBLFW: ${formatted} (Chưa kiểm chứng)`;
  }
}

async function disconnectClient({ silent = false } = {}) {
  if (state.disconnecting) return;
  state.disconnecting = true;
  stopWatch();
  if (state.activeAbort) {
    state.activeAbort.abort();
    state.activeAbort = null;
  }
  const prev = state.client;
  state.client = null;
  state.mockTransport = null;
  state.demoMode = '';
  state.demoLinkDropped = false;
  state.buttonRows.clear();
  try {
    if (prev) {
      await prev.close();
    }
  } catch {
    // ignore close error
  } finally {
    state.disconnecting = false;
  }
  resetOverview();
  renderButtonsTable();
  $('demo-mode-select').value = '';
  syncControls();
  if (!silent) showToast('Đã ngắt kết nối.', 'ok');
}

function handleUnexpectedDisconnect() {
  if (state.disconnecting || !state.client) return;
  pushLog({ dir: 'SYS', cmd: 'DISC', status: '—', detail: 'Thiết bị đã ngắt kết nối' });
  disconnectClient({ silent: true });
  showToast('Thiết bị đã ngắt kết nối USB.', 'warn');
}

function attachClient(transport, { demoMode = '' } = {}) {
  state.demoMode = demoMode;
  state.client = new CompxClient(transport, {
    onLog: pushLog,
    onDisconnect: handleUnexpectedDisconnect,
  });
}

async function connectWebHid() {
  if (!isWebHidSupported()) {
    showToast('Trình duyệt không hỗ trợ WebHID.', 'err');
    return;
  }
  await disconnectClient({ silent: true });
  try {
    const devices = await navigator.hid.requestDevice({ filters: getHidFilters() });
    if (!devices || devices.length === 0) return;
    const transport = new WebHidTransport(devices[0], { onDisconnect: handleUnexpectedDisconnect });
    await transport.open();
    attachClient(transport);
    pushLog({
      dir: 'SYS',
      cmd: 'OPEN',
      status: 'OK',
      detail: `${transport.productName || 'Compx'} (${transport.pid?.toString(16).padStart(4, '0')})`,
    });
    syncControls();
    await refreshOverview();
    showToast('Đã kết nối USB WebHID.', 'ok');
  } catch (err) {
    pushLog({ dir: 'ERR', cmd: 'OPEN', status: 'ERR', detail: err.message });
    showToast(`Không thể kết nối: ${err.message}`, 'err');
  }
}

async function startDemoMode(mode) {
  if (!mode) {
    if (state.client?.isDemo) await disconnectClient();
    return;
  }
  stopWatch();
  state.demoLinkDropped = false;
  state.buttonRows.clear();
  state.blVersion = null;
  updateBlBadge();
  renderButtonsTable();

  try {
    if (state.client?.isDemo && state.mockTransport?.setSimulatedMode) {
      state.mockTransport.setSimulatedMode(mode);
      state.demoMode = mode;
    } else {
      await disconnectClient({ silent: true });
      state.mockTransport = new MockTransport({ mode, onDisconnect: handleUnexpectedDisconnect });
      attachClient(state.mockTransport, { demoMode: mode });
    }
    pushLog({ dir: 'SYS', cmd: 'DEMO', status: 'OK', detail: `Chế độ Demo: ${MODE_LABELS[mode] || mode}` });
    syncControls();
    await refreshOverview();
    if (mode === 'bootloader') {
      activateTabById('tab-firmware');
    } else if ($('tab-buttons').classList.contains('active')) {
      await maybeAutoLoadButtons();
    }
    showToast(`Đã bật Demo: ${MODE_LABELS[mode] || mode}`, 'ok');
  } catch (err) {
    pushLog({ dir: 'ERR', cmd: 'DEMO', status: 'ERR', detail: err.message });
    showToast(`Lỗi Demo: ${err.message}`, 'err');
  }
}

function activateTabById(tabId) {
  const tab = $(tabId);
  if (tab) tab.click();
}

/* ───────── Overview Refresh & Link Watch ───────── */

async function refreshOverview() {
  if (!state.client || !state.client.connected) return;
  const mode = getEffectiveMode();
  setBusy(true);
  try {
    $('m-mode').textContent = state.client.isDemo ? 'Demo' : 'USB WebHID';
    $('m-mode-sub').textContent = MODE_LABELS[mode] || mode;

    if (mode === 'bootloader') {
      $('m-fw').textContent = 'Bootloader';
      $('m-fw-sub').textContent = 'PID: 258a:2103';
      $('m-battery').textContent = 'N/A';
      $('m-battery-bar').style.width = '0%';
      $('m-battery-sub').textContent = 'Không khả dụng ở Bootloader';
      $('m-link-dot').className = 'dot dot-muted';
      $('m-link-text').textContent = 'Không áp dụng';
      const ver = await state.client.blGetVersion();
      state.blVersion = ver;
      updateBlBadge();
      $('m-fw').textContent = formatBlHex(ver.hex);
      renderRfId();
      return;
    }

    const target = currentTarget();
    const isReceiver = mode === 'receiver';

    // Read local receiver state first (safe commands 0x89 & 0x8A)
    if (isReceiver) {
      const link = await state.client.getLinkState();
      state.linkState = Boolean(link.linked);
      renderLinkMetric(state.linkState);
      try {
        const rfid = await state.client.getRfId();
        state.rfIdHex = rfid.hex || '';
      } catch {
        state.rfIdHex = '';
      }
      renderRfId();
    } else {
      state.linkState = null;
      state.rfIdHex = '';
      renderRfId();
      $('m-link-dot').className = 'dot dot-muted';
      $('m-link-text').textContent = 'Cắm dây';
      $('m-link-sub').textContent = 'Chỉ áp dụng cho Receiver 258a:2031';
    }

    // FW version (local on mouse, relayed on receiver)
    try {
      const fw = await state.client.getFw(TARGET_LOCAL);
      const localPid = String(fw.pidHex || (isReceiver ? '2031' : '2018')).replace(/^0x/i, '');
      $('m-fw').textContent = fw.version || '—';
      $('m-fw-sub').textContent = `PID: 258a:${localPid}`;
    } catch (err) {
      $('m-fw').textContent = 'Lỗi đọc';
      $('m-fw-sub').textContent = err.message;
    }

    // If receiver and not linked, avoid failing relayed reads loudly
    if (isReceiver && state.linkState === false) {
      $('m-battery').textContent = '—';
      $('m-battery-bar').style.width = '0%';
      $('m-battery-sub').textContent = 'Mất link chuột (0x83 local không hỗ trợ trên receiver)';
      return;
    }

    // Battery (relayed from mouse when on receiver; note honesty)
    try {
      const bat = await state.client.getBattery(target);
      const pct = Math.max(0, Math.min(100, Number(bat.percent) || 0));
      $('m-battery').textContent = `${pct}%`;
      $('m-battery-bar').style.width = `${pct}%`;
      $('m-battery-sub').textContent = isReceiver
        ? `${bat.charging ? 'Đang sạc' : 'Dùng pin'} · qua relay (receiver 0x83 local N/A)`
        : (bat.charging ? 'Đang sạc' : 'Dùng pin');
    } catch (err) {
      $('m-battery').textContent = '—';
      $('m-battery-bar').style.width = '0%';
      $('m-battery-sub').textContent = isReceiver
        ? 'Không đọc được pin relay (receiver 0x83 local N/A)'
        : err.message;
    }

    // Profile count + active profile
    try {
      const [cnt, act] = await Promise.all([
        state.client.getProfileCount(target),
        state.client.getActiveProfile(target),
      ]);
      populateProfileSelects(cnt.value, act.value);
    } catch (err) {
      $('m-profile-sub').textContent = `Lỗi đọc profile: ${err.message}`;
    }
  } catch (err) {
    showToast(`Lỗi đọc tổng quan: ${err.message}`, 'err');
  } finally {
    setBusy(false);
  }
}

function renderLinkMetric(linked) {
  $('m-link-dot').className = `dot ${linked ? 'dot-ok' : 'dot-err'}`;
  $('m-link-text').textContent = linked ? 'Đã kết nối' : 'Mất link';
  $('m-link-sub').textContent = linked
    ? 'Chuột đang phản hồi qua 2.4 GHz'
    : 'Không thấy chuột (0xA4 nếu gửi relay)';
}

function clearWatch() {
  stopWatch();
  state.watchHistory = [];
  state.watchTotalSamples = 0;
  state.watchDrops = 0;
  state.watchRttSum = 0;
  state.watchRttCount = 0;
  renderSparkline();
}

function stopWatch() {
  if (state.watchTimer) {
    clearInterval(state.watchTimer);
    state.watchTimer = null;
  }
  state.watchRunning = false;
  state.watchPausedByHidden = false;
  syncControls();
}

function startWatch() {
  if (!state.client || getEffectiveMode() !== 'receiver' || state.watchRunning) return;
  state.watchRunning = true;
  state.watchPausedByHidden = false;
  syncControls();
  const poll = async () => {
    if (!state.watchRunning || !state.client || document.hidden || state.busy) return;
    try {
      const t0 = performance.now();
      const res = await state.client.getLinkState();
      const rtt = Math.max(0.1, state.client.lastRttMs || (performance.now() - t0));
      const linked = Boolean(res.linked);
      state.linkState = linked;
      renderLinkMetric(linked);
      updateStatusPill();

      state.watchTotalSamples += 1;
      if (!linked) state.watchDrops += 1;
      state.watchRttSum += rtt;
      state.watchRttCount += 1;
      state.watchHistory.push({ rttMs: rtt, linked });
      if (state.watchHistory.length > MAX_WATCH_POINTS) state.watchHistory.shift();
      renderSparkline();
    } catch {
      // keep watch resilient across transient disconnects
    }
  };
  poll();
  state.watchTimer = setInterval(poll, WATCH_INTERVAL_MS);
}

function renderSparkline() {
  const path = $('spark-path');
  const dropsGroup = $('spark-drops');
  const empty = $('spark-empty');
  dropsGroup.textContent = '';

  $('watch-samples').textContent = String(state.watchTotalSamples);
  $('watch-drops').textContent = String(state.watchDrops);
  if (state.watchHistory.length === 0) {
    path.setAttribute('d', '');
    empty.hidden = false;
    $('watch-last').textContent = '—';
    $('watch-avg').textContent = '—';
    return;
  }

  empty.hidden = true;
  const w = 420;
  const h = 92;
  const pad = 8;
  const pts = state.watchHistory;
  const maxRtt = Math.max(10, ...pts.map((p) => p.rttMs));
  const last = pts[pts.length - 1];
  $('watch-last').textContent = `${last.rttMs.toFixed(1)} ms`;
  $('watch-avg').textContent = `${(state.watchRttSum / state.watchRttCount).toFixed(1)} ms`;

  const dParts = [];
  pts.forEach((p, idx) => {
    const x = pts.length === 1 ? w / 2 : (idx / (MAX_WATCH_POINTS - 1)) * w;
    const y = h - pad - Math.min(1, p.rttMs / maxRtt) * (h - pad * 2);
    dParts.push(`${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`);
    if (!p.linked) {
      const c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      c.setAttribute('cx', x.toFixed(1));
      c.setAttribute('cy', y.toFixed(1));
      c.setAttribute('r', '3.5');
      c.setAttribute('class', 'spark-drop-dot');
      dropsGroup.appendChild(c);
    }
  });
  path.setAttribute('d', dParts.join(' '));
}

async function applyActiveProfile() {
  if (!state.client) return;
  const selected = Number($('overview-profile-select').value);
  if (!Number.isInteger(selected) || selected < 1 || selected > state.profileCount) {
    showToast('Profile không hợp lệ.', 'err');
    return;
  }
  setBusy(true);
  try {
    const target = currentTarget();
    await state.client.setActiveProfile(selected, state.profileCount, target);
    const verify = await state.client.getActiveProfile(target);
    populateProfileSelects(state.profileCount, verify.value);
    showToast(`Đã chuyển sang Profile ${verify.value} (đã đọc lại xác minh).`, 'ok');
  } catch (err) {
    showToast(`Không thể đổi profile: ${err.message}`, 'err');
  } finally {
    setBusy(false);
  }
}

/* ───────── Buttons & Profiles Tab ───────── */

function slotKey(profile, layer, code) {
  return `${profile}:${layer}:${code}`;
}

function getEvidenceBadge(decoded) {
  if (!decoded) return { text: 'Inferred', cls: 'badge-warn' };
  if (decoded.type === 1 || decoded.type === 7 || decoded.type === 8) {
    return { text: 'Verified', cls: 'badge-ok' };
  }
  return { text: 'Inferred', cls: 'badge-warn' };
}

function renderButtonsTable() {
  const tbody = $('buttons-tbody');
  tbody.textContent = '';

  const mode = getEffectiveMode();
  if (!state.client || (mode !== 'mouse' && mode !== 'receiver')) {
    const tr = el('tr');
    tr.appendChild(el('td', { colspan: '5', className: 'empty-cell' }, 'Kết nối chuột/receiver (hoặc Demo) để đọc cấu hình nút.'));
    tbody.appendChild(tr);
    return;
  }

  const profile = Number($('btn-profile-select').value) || 1;
  const layer = Number($('btn-layer-select').value) || 0;

  const frag = document.createDocumentFragment();
  for (const slot of BUTTON_SLOTS) {
    const entry = state.buttonRows.get(slotKey(profile, layer, slot.code));
    const tr = el('tr');
    tr.dataset.slot = String(slot.code);
    tr.addEventListener('mouseenter', () => setHotSlot(slot.code, true));
    tr.addEventListener('mouseleave', () => setHotSlot(slot.code, false));

    const tdName = el('td');
    tdName.appendChild(el('strong', {}, slot.label || slot.name));
    tdName.appendChild(document.createTextNode(' '));
    tdName.appendChild(el('span', { className: 'mono muted-sm' }, `0x${slot.code.toString(16).toUpperCase().padStart(2, '0')}`));
    tr.appendChild(tdName);

    tr.appendChild(el('td', {}, entry ? entry.decoded.label : 'Chưa đọc'));
    tr.appendChild(el('td', { className: 'mono muted-sm' }, entry ? entry.decoded.rawHex : '—'));

    const tdEv = el('td');
    if (entry) {
      const ev = getEvidenceBadge(entry.decoded);
      tdEv.appendChild(el('span', { className: `badge ${ev.cls}` }, ev.text));
      if (entry.justVerified) {
        tdEv.appendChild(document.createTextNode(' '));
        tdEv.appendChild(el('span', { className: 'badge badge-ok' }, 'Read-back OK'));
      }
    } else {
      tdEv.appendChild(el('span', { className: 'muted-sm' }, '—'));
    }
    tr.appendChild(tdEv);

    const tdAct = el('td', { className: 'col-actions' });
    const editBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-xs' }, 'Chỉnh sửa');
    editBtn.disabled = state.busy;
    editBtn.addEventListener('click', () => openButtonEditor(slot, profile, layer, entry));
    tdAct.appendChild(editBtn);
    tr.appendChild(tdAct);

    frag.appendChild(tr);
  }
  tbody.appendChild(frag);
}

async function readCurrentLayerButtons() {
  if (!state.client) return;
  const profile = Number($('btn-profile-select').value) || 1;
  const layer = Number($('btn-layer-select').value) || 0;
  const target = currentTarget();

  const track = $('buttons-progress-track');
  const fill = $('buttons-progress-fill');
  const text = $('buttons-progress-text');
  track.hidden = false;
  text.hidden = false;
  fill.style.width = '0%';
  text.textContent = `0/${BUTTON_SLOTS.length}`;

  setBusy(true);
  let okCount = 0;
  try {
    for (let i = 0; i < BUTTON_SLOTS.length; i += 1) {
      const slot = BUTTON_SLOTS[i];
      const res = await state.client.getButtonAction(profile, slot.code, layer, target);
      const bytes = res instanceof Uint8Array ? res : (res.raw || res.bytes || new Uint8Array(7));
      const decoded = res.label ? res : decodeAction(bytes);
      state.buttonRows.set(slotKey(profile, layer, slot.code), {
        bytes: new Uint8Array(bytes),
        decoded: {
          ...decoded,
          rawHex: decoded.rawHex || hexBytes(bytes),
        },
        justVerified: false,
      });
      okCount += 1;
      const pct = Math.round(((i + 1) / BUTTON_SLOTS.length) * 100);
      fill.style.width = `${pct}%`;
      text.textContent = `${i + 1}/${BUTTON_SLOTS.length}`;
      renderButtonsTable();
    }
    showToast(`Đã đọc ${okCount}/${BUTTON_SLOTS.length} nút (Profile ${profile}, Layer ${layer}).`, 'ok');
  } catch (err) {
    showToast(`Lỗi đọc nút bấm: ${err.message}`, 'err');
  } finally {
    setBusy(false);
    renderButtonsTable();
    setTimeout(() => {
      track.hidden = true;
      text.hidden = true;
    }, 600);
  }
}

function hasCurrentLayerButtons() {
  const profile = Number($('btn-profile-select').value) || 1;
  const layer = Number($('btn-layer-select').value) || 0;
  return BUTTON_SLOTS.some((slot) => state.buttonRows.has(slotKey(profile, layer, slot.code)));
}

async function maybeAutoLoadButtons() {
  const mode = getEffectiveMode();
  if (!state.client || (mode !== 'mouse' && mode !== 'receiver') || state.busy) return;
  if (!hasCurrentLayerButtons()) {
    await readCurrentLayerButtons();
  } else {
    renderButtonsTable();
  }
}

function buildPresetFromEditor() {
  const kind = $('edit-kind').value;
  if (kind === 'mouse') {
    return { kind: 'mouse', button: Number($('edit-mouse-btn').value) };
  }
  if (kind === 'dpi_cycle') {
    return { kind: 'dpi_cycle' };
  }
  if (kind === 'dpi_shift') {
    const dpiX = Number($('edit-dpi-x').value);
    const dpiY = Number($('edit-dpi-y').value);
    if (!Number.isFinite(dpiX) || dpiX < 100 || dpiX > 19000 || !Number.isFinite(dpiY) || dpiY < 100 || dpiY > 19000) {
      throw new Error('DPI X/Y phải nằm trong khoảng 100..19000.');
    }
    return { kind: 'dpi_shift', dpiX: Math.round(dpiX), dpiY: Math.round(dpiY) };
  }
  if (kind === 'profile_switch') {
    return { kind: 'profile_switch', sub: Number($('edit-profile-sub').value) };
  }
  const tokens = $('edit-raw-hex').value.trim().split(/[\s,:-]+/).filter(Boolean);
  if (tokens.length !== 7 || tokens.some((t) => !/^[0-9a-fA-F]{1,2}$/.test(t))) {
    throw new Error('Nhập đúng 7 byte hex (vd: 01 01 01 00 00 00 00).');
  }
  return { kind: 'raw', bytes: tokens.map((t) => parseInt(t, 16)) };
}

function syncEditorGroups() {
  const kind = $('edit-kind').value;
  $('group-mouse').hidden = kind !== 'mouse';
  $('group-dpi-shift').hidden = kind !== 'dpi_shift';
  $('group-profile-switch').hidden = kind !== 'profile_switch';
  $('group-raw').hidden = kind !== 'raw';
  updateEditorPreview();
}

function updateEditorPreview() {
  const errBox = $('edit-error');
  try {
    const bytes = encodeActionPreset(buildPresetFromEditor());
    const decoded = decodeAction(bytes);
    $('edit-preview-hex').textContent = hexBytes(bytes);
    $('edit-preview-label').textContent = decoded.label;
    errBox.hidden = true;
    $('dlg-btn-save').disabled = false;
  } catch (err) {
    $('edit-preview-hex').textContent = '—';
    $('edit-preview-label').textContent = '—';
    errBox.textContent = err.message;
    errBox.hidden = false;
    $('dlg-btn-save').disabled = true;
  }
}

function openButtonEditor(slot, profile, layer, entry) {
  state.editingSlot = { slot, profile, layer };
  $('dlg-btn-title').textContent = `Chỉnh sửa: ${slot.label || slot.name} (P${profile} · L${layer})`;

  if (entry?.decoded) {
    const d = entry.decoded;
    if (d.type === 1) {
      $('edit-kind').value = 'mouse';
      $('edit-mouse-btn').value = String(d.sub);
    } else if (d.type === 7 && d.sub === 6) {
      $('edit-kind').value = 'dpi_cycle';
    } else if (d.type === 7 && d.sub === 5) {
      $('edit-kind').value = 'dpi_shift';
      $('edit-dpi-x').value = String(d.dpiX || 400);
      $('edit-dpi-y').value = String(d.dpiY || 400);
    } else if (d.type === 8 && d.sub >= 1 && d.sub <= 4) {
      $('edit-kind').value = 'profile_switch';
      $('edit-profile-sub').value = String(d.sub);
    } else {
      $('edit-kind').value = 'raw';
      $('edit-raw-hex').value = d.rawHex || hexBytes(entry.bytes);
    }
  } else {
    $('edit-kind').value = 'mouse';
    $('edit-mouse-btn').value = '1';
  }
  syncEditorGroups();
  $('dialog-button').showModal();
}

async function saveButtonEditor(e) {
  e.preventDefault();
  if (!state.client || !state.editingSlot) return;
  let action7;
  try {
    action7 = encodeActionPreset(buildPresetFromEditor());
  } catch (err) {
    $('edit-error').textContent = err.message;
    $('edit-error').hidden = false;
    return;
  }

  const { slot, profile, layer } = state.editingSlot;
  const target = currentTarget();
  $('dialog-button').close();
  setBusy(true);
  try {
    await state.client.setButtonAction(profile, slot.code, layer, action7, target);
    const readback = await state.client.getButtonAction(profile, slot.code, layer, target);
    const rbBytes = readback instanceof Uint8Array ? readback : (readback.raw || readback.bytes || new Uint8Array(7));
    const match = rbBytes.length === 7 && action7.every((b, idx) => rbBytes[idx] === b);
    const decoded = readback.label ? readback : decodeAction(rbBytes);
    state.buttonRows.set(slotKey(profile, layer, slot.code), {
      bytes: new Uint8Array(rbBytes),
      decoded: { ...decoded, rawHex: decoded.rawHex || hexBytes(rbBytes) },
      justVerified: match,
    });
    renderButtonsTable();
    if (match) {
      showToast(`Đã lưu ${slot.label || slot.name} & xác minh read-back khớp 7/7 byte.`, 'ok');
    } else {
      showToast(`Cảnh báo: read-back khác dữ liệu vừa ghi (${hexBytes(rbBytes)}).`, 'warn');
    }
  } catch (err) {
    showToast(`Lưu nút thất bại: ${err.message}`, 'err');
  } finally {
    setBusy(false);
    renderButtonsTable();
  }
}

/* ───────── Firmware (.hex) Tab ───────── */

async function loadHexText(name, text) {
  try {
    const parsed = parseIntelHex(text);
    let sha = 'Không hỗ trợ crypto.subtle';
    try {
      const span = (parsed.maxAddr - parsed.minAddr) + 1;
      const hashInput = span <= 0x100000
        ? flattenParsedBytes(parsed)
        : new TextEncoder().encode(text);
      sha = await computeSha256(hashInput);
    } catch {
      // keep fallback label
    }
    const audit = auditFirmware(parsed, state.hexTarget);
    state.loadedHex = { name, text, parsed, sha256: sha, audit };
    renderAudit();
    syncControls();
  } catch (err) {
    state.loadedHex = null;
    $('audit-card').hidden = true;
    showToast(`Không đọc được file .hex: ${err.message}`, 'err');
    syncControls();
  }
}

function flattenParsedBytes(parsed) {
  const len = Math.max(0, (parsed.maxAddr - parsed.minAddr) + 1);
  const out = new Uint8Array(len);
  out.fill(0xFF);
  for (const seg of parsed.segments) {
    out.set(seg.data, seg.addr - parsed.minAddr);
  }
  return out;
}

function reAuditLoadedHex() {
  if (!state.loadedHex) return;
  state.loadedHex.audit = auditFirmware(state.loadedHex.parsed, state.hexTarget);
  renderAudit();
  syncControls();
}

function renderAudit() {
  const card = $('audit-card');
  if (!state.loadedHex) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const { name, sha256, audit } = state.loadedHex;

  const badge = $('audit-badge');
  badge.className = `badge ${audit.ok ? 'badge-ok' : 'badge-err'}`;
  badge.textContent = audit.ok ? (audit.flashAllowed ? 'PASS · CHO PHÉP FLASH' : 'PASS · CHỈ ĐỌC') : 'FAIL · BỊ KHÓA';

  $('audit-filename').textContent = name;
  $('audit-sha').textContent = sha256;
  $('audit-size').textContent = fmtBytes(audit.size);
  $('audit-range').textContent = `${fmtHexAddr(audit.minAddr)} – ${fmtHexAddr(audit.maxAddr)} (end ${fmtHexAddr(audit.endExclusive)})`;
  $('audit-vectors').textContent = `${audit.sp !== null && audit.sp !== undefined ? fmtHexAddr(audit.sp, 8) : '—'} / ${audit.resetHandler !== null && audit.resetHandler !== undefined ? fmtHexAddr(audit.resetHandler, 8) : '—'}`;

  // Flash layout marker
  const marker = $('fm-image-marker');
  const leftPct = Math.max(0, Math.min(100, (audit.minAddr / FLASH_MAP_TOTAL) * 100));
  const widthPct = Math.max(0.8, Math.min(100 - leftPct, ((audit.endExclusive - audit.minAddr) / FLASH_MAP_TOTAL) * 100));
  marker.style.left = `${leftPct.toFixed(2)}%`;
  marker.style.width = `${widthPct.toFixed(2)}%`;
  marker.classList.toggle('fm-marker-err', !audit.ok || (state.hexTarget === 'mouse' && audit.endExclusive > MOUSE_PROGRAM_TOP));
  marker.hidden = false;
  $('flash-map-legend-img').textContent = `Ảnh: ${fmtHexAddr(audit.minAddr)}..${fmtHexAddr(audit.endExclusive - 1)}`;

  const errWrap = $('audit-errors-wrap');
  const errUl = $('audit-errors');
  errUl.textContent = '';
  if (audit.errors && audit.errors.length > 0) {
    errWrap.hidden = false;
    for (const msg of audit.errors) errUl.appendChild(el('li', {}, msg));
  } else {
    errWrap.hidden = true;
  }

  const warnWrap = $('audit-warnings-wrap');
  const warnUl = $('audit-warnings');
  warnUl.textContent = '';
  if (audit.warnings && audit.warnings.length > 0) {
    warnWrap.hidden = false;
    for (const msg of audit.warnings) warnUl.appendChild(el('li', {}, msg));
  } else {
    warnWrap.hidden = true;
  }
}

function makeDemoFirmwareHex(overflow = false) {
  const isReceiver = state.hexTarget === 'receiver';
  const base = isReceiver ? RECEIVER_APP_BASE : MOUSE_APP_BASE;
  const limit = isReceiver ? 0x38000 : MOUSE_PROGRAM_TOP;
  const size = overflow ? (limit - base + 0x400) : 0x400; // 1 KB safe or +1 KB past safe top
  const buf = new Uint8Array(size);
  buf.fill(0xAA);
  const view = new DataView(buf.buffer);
  // Valid Cortex-M initial SP in SRAM (0x20020000) and Reset_Handler inside image (Thumb bit set)
  view.setUint32(0, 0x20020000, true);
  view.setUint32(4, base + 0x101, true);
  return encodeIntelHex(buf, base, 16);
}

function setBlProgress(active, label = '', pct = 0) {
  const wrap = $('bl-progress-wrap');
  wrap.hidden = !active;
  if (active) {
    $('bl-progress-label').textContent = label;
    $('bl-progress-pct').textContent = `${Math.round(pct)}%`;
    $('bl-progress-fill').style.width = `${Math.max(0, Math.min(100, pct))}%`;
  }
}

async function runBlCheck() {
  if (!state.client) return;
  setBusy(true);
  try {
    const ver = await state.client.blGetVersion();
    state.blVersion = ver;
    updateBlBadge();
    showToast(
      ver.isTested
        ? `GetBLFW khớp ${formatBlHex(ver.hex)} (đã kiểm chứng).`
        : `GetBLFW ${formatBlHex(ver.hex)} chưa được kiểm chứng — khóa flash.`,
      ver.isTested ? 'ok' : 'warn',
    );
  } catch (err) {
    showToast(`Lỗi GetBLFW: ${err.message}`, 'err');
  } finally {
    setBusy(false);
  }
}

async function runBlDump() {
  if (!state.client) return;
  const ac = new AbortController();
  state.activeAbort = ac;
  setBusy(true);
  setBlProgress(true, 'Đang sao lưu Flash…', 0);
  try {
    const res = await dumpBootloaderBackup(state.client, {
      startAddr: MOUSE_APP_BASE,
      endAddr: MOUSE_READ_TOP,
      signal: ac.signal,
      onProgress: ({ done, total, percent }) => {
        setBlProgress(true, `Đang sao lưu (${fmtBytes(done)} / ${fmtBytes(total)})…`, percent);
      },
    });
    const blob = new Blob([res.hexText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `compx-backup-${new Date().toISOString().slice(0, 10)}.hex`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`Đã sao lưu ${fmtBytes(res.data.length)} · SHA-256 ${res.sha256.slice(0, 12)}…`, 'ok');
  } catch (err) {
    showToast(err.name === 'AbortError' ? 'Đã hủy sao lưu.' : `Sao lưu lỗi: ${err.message}`, 'warn');
  } finally {
    state.activeAbort = null;
    setBlProgress(false);
    setBusy(false);
  }
}

async function runBlVerify() {
  if (!state.client || !state.loadedHex) return;
  const ac = new AbortController();
  state.activeAbort = ac;
  setBusy(true);
  setBlProgress(true, 'Đang kiểm tra (verify) ảnh…', 0);
  try {
    const res = await verifyBootloaderImage(state.client, state.loadedHex.parsed, {
      signal: ac.signal,
      onProgress: ({ done, total, percent }) => {
        setBlProgress(true, `Đang verify (${fmtBytes(done)} / ${fmtBytes(total)})…`, percent);
      },
    });
    if (res.matched) {
      showToast('Verify thành công: khớp 100% byte trên thiết bị.', 'ok');
    } else {
      const count = res.mismatchCount ?? res.mismatches?.length ?? 0;
      showToast(`Verify KHÔNG khớp (${count} byte sai khác). Không gọi Exit.`, 'err');
    }
  } catch (err) {
    showToast(err.name === 'AbortError' ? 'Đã hủy verify.' : `Verify lỗi: ${err.message}`, 'err');
  } finally {
    state.activeAbort = null;
    setBlProgress(false);
    setBusy(false);
  }
}

async function runBlFlash(dryRun = false) {
  if (!state.client || !state.loadedHex) return;
  const ac = new AbortController();
  state.activeAbort = ac;
  setBusy(true);
  setBlProgress(true, dryRun ? 'Đang chạy dry-run…' : 'Đang flash firmware…', 0);
  let exitedDemoToMouse = false;
  try {
    const res = await flashBootloaderImage(state.client, state.loadedHex.parsed, {
      dryRun,
      signal: ac.signal,
      onProgress: ({ phase, done, total, percent }) => {
        const labels = {
          erase: 'Đang xóa vùng app…',
          program: 'Đang ghi khối app…',
          verify: 'Đang đọc lại kiểm tra…',
          'program-vector': 'Đang ghi bảng vector 0x6000…',
          done: 'Hoàn tất!',
        };
        setBlProgress(true, `${labels[phase] || phase} (${fmtBytes(done)} / ${fmtBytes(total)})`, percent);
      },
    });
    if (dryRun) {
      showToast(`Dry-run hoàn tất: ${res.blockCount ?? 'OK'} khối hợp lệ, chưa ghi xuống flash.`, 'ok');
    } else {
      $('chk-flash-confirm').checked = false;
      if (state.client.isDemo && res.exited) {
        exitedDemoToMouse = true;
        state.demoMode = 'mouse';
        state.blVersion = null;
        $('demo-mode-select').value = 'mouse';
        updateBlBadge();
        showToast('Flash + verify khớp 100%! Demo đã thoát Bootloader về chuột 258a:2018.', 'ok');
      } else {
        showToast('Flash + read-back verify khớp 100%!', 'ok');
      }
    }
  } catch (err) {
    showToast(err.name === 'AbortError' ? 'Đã hủy thao tác flash.' : `Flash lỗi: ${err.message}`, 'err');
  } finally {
    state.activeAbort = null;
    setBlProgress(false);
    setBusy(false);
  }
  if (exitedDemoToMouse) {
    await refreshOverview();
  }
}

/* ───────── Wire Events ───────── */

function bindEvents() {
  $('btn-connect').addEventListener('click', connectWebHid);
  $('btn-disconnect').addEventListener('click', () => disconnectClient());
  $('demo-mode-select').addEventListener('change', (e) => startDemoMode(e.target.value));
  $('btn-banner-demo').addEventListener('click', () => {
    $('demo-mode-select').value = 'receiver';
    startDemoMode('receiver');
  });

  $('btn-refresh-overview').addEventListener('click', refreshOverview);
  $('btn-apply-profile').addEventListener('click', applyActiveProfile);
  $('btn-watch-toggle').addEventListener('click', () => {
    if (state.watchRunning) stopWatch();
    else startWatch();
  });
  $('btn-rfid-toggle').addEventListener('click', () => {
    state.rfIdRevealed = !state.rfIdRevealed;
    renderRfId();
  });
  $('btn-demo-toggle-link').addEventListener('click', () => {
    if (!state.mockTransport?.setLinkDropped) return;
    state.demoLinkDropped = !state.demoLinkDropped;
    state.mockTransport.setLinkDropped(state.demoLinkDropped);
    state.linkState = !state.demoLinkDropped;
    renderLinkMetric(state.linkState);
    syncControls();
    showToast(state.demoLinkDropped ? 'Đã giả lập mất link 2.4 GHz.' : 'Đã khôi phục link 2.4 GHz.', 'ok');
  });

  // Enter Bootloader confirmation (wired mouse only)
  $('btn-enter-bl').addEventListener('click', () => $('dialog-enter-bl').showModal());
  $('dlg-bl-close').addEventListener('click', () => $('dialog-enter-bl').close());
  $('dlg-bl-cancel').addEventListener('click', () => $('dialog-enter-bl').close());
  $('dlg-bl-confirm').addEventListener('click', async () => {
    $('dialog-enter-bl').close();
    if (!state.client || getEffectiveMode() !== 'mouse') return;
    setBusy(true);
    try {
      await state.client.enterBootloaderFromApp();
      if (state.client.isDemo && state.mockTransport?.setSimulatedMode) {
        state.mockTransport.setSimulatedMode('bootloader');
        state.demoMode = 'bootloader';
        $('demo-mode-select').value = 'bootloader';
        activateTabById('tab-firmware');
        showToast('Demo đã chuyển sang Bootloader (258a:2103).', 'ok');
        await refreshOverview();
      } else {
        showToast('Đã gửi lệnh vào Bootloader. Hãy kết nối lại PID 258a:2103.', 'ok');
        await disconnectClient({ silent: true });
      }
    } catch (err) {
      showToast(`Không thể vào Bootloader: ${err.message}`, 'err');
    } finally {
      setBusy(false);
    }
  });

  // Buttons tab
  $('btn-read-buttons').addEventListener('click', readCurrentLayerButtons);
  $('btn-profile-select').addEventListener('change', () => maybeAutoLoadButtons());
  $('btn-layer-select').addEventListener('change', () => maybeAutoLoadButtons());

  $('edit-kind').addEventListener('change', syncEditorGroups);
  $('edit-mouse-btn').addEventListener('change', updateEditorPreview);
  $('edit-dpi-x').addEventListener('input', updateEditorPreview);
  $('edit-dpi-y').addEventListener('input', updateEditorPreview);
  $('edit-profile-sub').addEventListener('change', updateEditorPreview);
  $('edit-raw-hex').addEventListener('input', updateEditorPreview);
  $('form-button').addEventListener('submit', saveButtonEditor);
  $('dlg-btn-close').addEventListener('click', () => $('dialog-button').close());
  $('dlg-btn-cancel').addEventListener('click', () => $('dialog-button').close());

  // Firmware target segmented control
  for (const id of ['target-mouse', 'target-receiver']) {
    $(id).addEventListener('click', () => {
      const target = $(id).dataset.target;
      state.hexTarget = target;
      $('target-mouse').classList.toggle('active', target === 'mouse');
      $('target-receiver').classList.toggle('active', target === 'receiver');
      $('btn-demo-hex-overflow').textContent = target === 'receiver'
        ? 'Tạo file .hex vượt biên (>0x38000)'
        : 'Tạo file .hex vượt biên (>0x36800)';
      reAuditLoadedHex();
    });
  }

  // Dropzone & file picker
  const dropzone = $('dropzone');
  const fileInput = $('hex-file-input');
  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('drag-over');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag-over'));
  dropzone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-over');
    const file = e.dataTransfer?.files?.[0];
    if (file) await loadHexText(file.name, await file.text());
  });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (file) await loadHexText(file.name, await file.text());
    fileInput.value = '';
  });

  $('btn-demo-hex-safe').addEventListener('click', () => {
    loadHexText(`demo-${state.hexTarget}-safe.hex`, makeDemoFirmwareHex(false));
  });
  $('btn-demo-hex-overflow').addEventListener('click', () => {
    loadHexText(`demo-${state.hexTarget}-overflow.hex`, makeDemoFirmwareHex(true));
  });

  $('btn-copy-sha').addEventListener('click', async () => {
    if (!state.loadedHex?.sha256) return;
    try {
      await navigator.clipboard.writeText(state.loadedHex.sha256);
      showToast('Đã sao chép SHA-256.', 'ok');
    } catch {
      showToast('Không thể truy cập clipboard.', 'warn');
    }
  });

  $('chk-flash-confirm').addEventListener('change', syncControls);
  $('btn-bl-check').addEventListener('click', runBlCheck);
  $('btn-bl-dump').addEventListener('click', runBlDump);
  $('btn-bl-verify').addEventListener('click', runBlVerify);
  $('btn-bl-dryrun').addEventListener('click', () => runBlFlash(true));
  $('btn-bl-flash').addEventListener('click', () => runBlFlash(false));
  $('btn-bl-abort').addEventListener('click', () => state.activeAbort?.abort());

  // Logs tab
  document.querySelectorAll('[data-log-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.logFilter = btn.dataset.logFilter;
      document.querySelectorAll('[data-log-filter]').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      renderLogs();
    });
  });
  $('btn-log-clear').addEventListener('click', () => {
    state.logs = [];
    renderLogs();
  });
  $('btn-log-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(state.logs, null, 2));
      showToast(`Đã sao chép ${state.logs.length} dòng nhật ký dạng JSON.`, 'ok');
    } catch {
      showToast('Không thể truy cập clipboard.', 'warn');
    }
  });

  // Pause polling when tab hidden
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && state.watchRunning) {
      state.watchPausedByHidden = true;
      pushLog({ dir: 'SYS', cmd: 'WATCH', status: 'PAUSE', detail: 'Tự tạm dừng khi ẩn tab' });
    } else if (!document.hidden && state.watchPausedByHidden) {
      state.watchPausedByHidden = false;
      pushLog({ dir: 'SYS', cmd: 'WATCH', status: 'RESUME', detail: 'Tiếp tục polling khi mở lại tab' });
    }
  });

  // Clean disconnect on unload
  window.addEventListener('beforeunload', () => {
    stopWatch();
    if (state.client) state.client.close();
  });
}

function setHotSlot(code, active) {
  const key = String(code);
  const zone = document.querySelector(`.ms-zone[data-slot="${key}"]`);
  const row = document.querySelector(`#buttons-tbody tr[data-slot="${key}"]`);
  if (zone) zone.classList.toggle('is-hot', active);
  if (row) row.classList.toggle('is-hot', active);
}

function initMouseDiagram() {
  const zones = document.querySelectorAll('#mapper-mouse-svg .ms-zone[data-slot]');
  zones.forEach((zone) => {
    const code = Number(zone.dataset.slot);
    const slot = BUTTON_SLOTS.find((s) => s.code === code);
    if (!slot) return;
    const open = () => {
      if (state.busy || !state.client) return;
      const mode = getEffectiveMode();
      if (mode !== 'mouse' && mode !== 'receiver') return;
      const profile = Number($('btn-profile-select').value) || 1;
      const layer = Number($('btn-layer-select').value) || 0;
      const entry = state.buttonRows.get(slotKey(profile, layer, slot.code));
      openButtonEditor(slot, profile, layer, entry);
    };
    zone.addEventListener('mouseenter', () => setHotSlot(code, true));
    zone.addEventListener('mouseleave', () => setHotSlot(code, false));
    zone.addEventListener('click', open);
    zone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open();
      }
    });
  });
}

function init() {
  initTheme();
  initTabs();
  initMouseDiagram();
  bindEvents();
  if (!isWebHidSupported()) {
    $('browser-banner').hidden = false;
  }
  populateProfileSelects(3, 1);
  renderButtonsTable();
  renderLogs();
  renderRfId();
  syncControls();
}

init();
