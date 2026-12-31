// Zero-dependency WebHID transport, serialized CompxClient, and offline MockTransport.

import {
  VID_COMPX,
  PID_MOUSE_APP,
  PID_RECEIVER_APP,
  PID_MOUSE_BL,
  PID_RECEIVER_BL,
  REPORT_ID,
  REPORT_LEN,
  TARGET_LOCAL,
  TARGET_RELAY,
  STATUS_PENDING,
  STATUS_OK,
  STATUS_FAIL,
  STATUS_UNKNOWN,
  STATUS_UNREACHABLE,
  BL_BLOCK,
  BL_XOR_KEY,
  BL_BANK_OFFSET,
  MOUSE_APP_BASE,
  MOUSE_READ_TOP,
  TESTED_BL_VERSION,
  BUTTON_SLOTS,
  assertSafePacket,
  buildGetFw,
  buildGetBattery,
  buildGetActiveProfile,
  buildSetActiveProfile,
  buildGetProfileCount,
  buildGetLinkState,
  buildGetRfId,
  buildGetButtonAction,
  buildSetButtonAction,
  buildEnterBootloaderFromApp,
  buildBlGetVersion,
  buildBlErase,
  buildBlProgram,
  buildBlVerify,
  buildBlExit,
  parseStatus,
  parseFwVersion,
  parseBattery,
  parseLinkState,
  parseProfile,
  parseRfId,
  decodeAction,
  parseBlVersion,
  parseBlVerifyData,
  hexBytes,
} from './protocol.js';

export function isWebHidSupported() {
  return (
    typeof navigator !== 'undefined' &&
    !!navigator.hid &&
    typeof navigator.hid.requestDevice === 'function'
  );
}

export function getHidFilters() {
  return [PID_MOUSE_APP, PID_RECEIVER_APP, PID_MOUSE_BL].map((productId) => ({
    vendorId: VID_COMPX,
    productId,
    usagePage: 0xFFFF,
    usage: 0x00,
  }));
}

export function findVendorFeatureDevice(device) {
  if (!device || !Array.isArray(device.collections)) return null;
  const matched = device.collections.some(
    (c) =>
      c.usagePage === 0xFFFF &&
      c.usage === 0x00 &&
      (!Array.isArray(c.featureReports) || c.featureReports.length > 0)
  );
  return matched ? device : null;
}

function classifyPid(pid) {
  if (pid === PID_MOUSE_APP) return 'mouse';
  if (pid === PID_RECEIVER_APP) return 'receiver';
  if (pid === PID_MOUSE_BL || pid === PID_RECEIVER_BL) return 'bootloader';
  return 'unknown';
}

function isResetError(err) {
  if (!err) return false;
  const name = err.name || '';
  if (name === 'NotFoundError' || name === 'NetworkError' || name === 'InvalidStateError' || name === 'AbortError') {
    return true;
  }
  return /disconnect|detached|reset|not found|failed to write|failed to receive/i.test(String(err.message || err));
}

function makeAbortError() {
  if (typeof DOMException === 'function') {
    return new DOMException('Operation aborted', 'AbortError');
  }
  const err = new Error('Operation aborted');
  err.name = 'AbortError';
  return err;
}

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(makeAbortError());
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function describeFrame(frame) {
  const g = frame[4];
  const op = frame[5];
  const tgt = frame[2] === TARGET_RELAY ? 'relay' : 'local';
  if (g === 0xB0) {
    const names = { 0x80: 'GetBLFW', 0x01: 'Erase', 0x02: 'Program', 0x83: 'Verify', 0x04: 'Exit' };
    return `BL:${names[op] ?? `0x${op.toString(16)}`}`;
  }
  const names = {
    '0:129': 'GetFW',
    '0:131': 'GetBattery',
    '0:133': 'GetProfile',
    '0:5': 'SetProfile',
    '0:134': 'GetProfileCount',
    '0:137': 'GetLinkState',
    '0:138': 'GetRfId',
    '0:0': 'SetMode',
    '3:128': 'GetButton',
    '3:0': 'SetButton',
  };
  return `${tgt}:${names[`${g}:${op}`] ?? `G${g}:0x${op.toString(16)}`}`;
}

function clipHex(u8, maxBytes = 24) {
  if (!u8 || u8.length === 0) return '';
  if (u8.length <= maxBytes) return hexBytes(u8, ' ');
  return `${hexBytes(u8.subarray(0, maxBytes), ' ')} …`;
}

// --- WebHID Transport ---

export class WebHidTransport {
  constructor(device, { onDisconnect } = {}) {
    if (!findVendorFeatureDevice(device)) {
      throw new Error('Selected HID device lacks vendor Feature collection (Usage Page 0xFFFF, Usage 0x00)');
    }
    this.device = device;
    this.vid = device.vendorId;
    this.pid = device.productId;
    this.productName = device.productName || 'Series One PRO Wireless';
    this.mode = classifyPid(device.productId);
    this.isDemo = false;
    this.connected = Boolean(device.opened);
    this._onDisconnectCallback = onDisconnect || null;
    this._boundDisconnect = (ev) => {
      if (ev.device === this.device) {
        this.connected = false;
        this._detachListener();
        this._onDisconnectCallback?.(this.device);
      }
    };
    if (this.connected) {
      this._attachListener();
    }
  }

  _attachListener() {
    if (typeof navigator !== 'undefined' && navigator.hid?.addEventListener) {
      navigator.hid.addEventListener('disconnect', this._boundDisconnect);
    }
  }

  _detachListener() {
    if (typeof navigator !== 'undefined' && navigator.hid?.removeEventListener) {
      navigator.hid.removeEventListener('disconnect', this._boundDisconnect);
    }
  }

  async open() {
    if (!this.device.opened) {
      await this.device.open();
    }
    this.connected = true;
    this._attachListener();
  }

  async sendFeature(frame) {
    if (!this.connected) {
      const err = new Error('Device not connected');
      err.name = 'NotFoundError';
      throw err;
    }
    await this.device.sendFeatureReport(REPORT_ID, frame);
  }

  async receiveFeature() {
    if (!this.connected) {
      const err = new Error('Device not connected');
      err.name = 'NotFoundError';
      throw err;
    }
    const dv = await this.device.receiveFeatureReport(REPORT_ID);
    const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    if (bytes.length === REPORT_LEN + 1 && bytes[0] === REPORT_ID) {
      return bytes.slice(1, 1 + REPORT_LEN);
    }
    if (bytes.length >= REPORT_LEN) {
      return bytes.slice(0, REPORT_LEN);
    }
    const padded = new Uint8Array(REPORT_LEN);
    padded.set(bytes);
    return padded;
  }

  async close() {
    this._detachListener();
    this.connected = false;
    if (this.device.opened) {
      try {
        await this.device.close();
      } catch {
        // Ignore close errors after physical unplug.
      }
    }
  }
}

// --- Offline Demo / Mock Transport ---

function makeFactoryButtonMap() {
  const map = new Map();
  for (let p = 1; p <= 3; p++) {
    for (const slot of BUTTON_SLOTS) {
      const action = slot.code === 0x14
        ? new Uint8Array([0x07, 0x01, 0x06, 0x00, 0x00, 0x00, 0x00])
        : new Uint8Array([0x01, 0x01, slot.code, 0x00, 0x00, 0x00, 0x00]);
      for (let layer = 0; layer <= 1; layer++) {
        map.set(`${p}:${slot.code}:${layer}`, Uint8Array.from(action));
      }
    }
  }
  return map;
}

function makeSeededFlash() {
  const flash = new Uint8Array(0x100000);
  flash.fill(0xFF);
  // Minimal valid Cortex-M4F vector table at 0x6000 (mirrored at 0x4D800).
  const sp = 0x20030000;
  const reset = 0x00006201;
  const dv = new DataView(flash.buffer);
  dv.setUint32(MOUSE_APP_BASE, sp, true);
  dv.setUint32(MOUSE_APP_BASE + 4, reset, true);
  dv.setUint32(MOUSE_APP_BASE + BL_BANK_OFFSET, sp, true);
  dv.setUint32(MOUSE_APP_BASE + BL_BANK_OFFSET + 4, reset, true);
  return flash;
}

export class MockTransport {
  constructor({
    mode = 'receiver',
    pendingTicks = 1,
    simulateResetError = true,
    onDisconnect = null,
    transientDropEvery = 0,
    transientDropMs = 40,
  } = {}) {
    this.isDemo = true;
    this.connected = true;
    this.vid = VID_COMPX;
    this.pendingTicks = pendingTicks;
    this.simulateResetError = simulateResetError;
    this._onDisconnect = onDisconnect;
    this.linkDropped = false;
    this._transientDropEvery = transientDropEvery;
    this._transientDropMs = transientDropMs;
    this._transientDropUntil = 0;
    this._relayCount = 0;
    this.battery = { charging: mode === 'mouse', percent: 87 };
    this.activeProfile = 1;
    this.profileCount = 3;
    this.rfId = new Uint8Array([0xDE, 0xAD, 0xBE, 0xEF]);
    this.blVersion = TESTED_BL_VERSION;
    this.buttons = makeFactoryButtonMap();
    this.flash = makeSeededFlash();
    this._touchedLow = Infinity;
    this._touchedHigh = -1;
    this._lastReply = new Uint8Array(REPORT_LEN);
    this._pendingLeft = 0;
    this.setSimulatedMode(mode);
  }

  setSimulatedMode(mode) {
    if (mode !== 'mouse' && mode !== 'receiver' && mode !== 'bootloader') {
      throw new RangeError(`Invalid simulated mode: ${mode}`);
    }
    this.mode = mode;
    if (mode === 'mouse') {
      this.pid = PID_MOUSE_APP;
      this.productName = 'Demo Series One PRO Wireless (Wired)';
      this.battery.charging = true;
    } else if (mode === 'receiver') {
      this.pid = PID_RECEIVER_APP;
      this.productName = 'Demo Series One PRO Wireless (2.4 GHz)';
      this.battery.charging = false;
    } else {
      this.pid = PID_MOUSE_BL;
      this.productName = 'Demo Glorious bootloader';
    }
  }

  setLinkDropped(dropped) {
    this.linkDropped = Boolean(dropped);
    if (!dropped) this._transientDropUntil = 0;
  }

  setBattery({ charging, percent }) {
    if (typeof charging === 'boolean') this.battery.charging = charging;
    if (Number.isInteger(percent)) this.battery.percent = Math.max(0, Math.min(100, percent));
  }

  triggerTransientDrop(ms = 40) {
    this._transientDropUntil = Date.now() + ms;
  }

  seedFlash(addr, plainBytes) {
    this.flash.set(plainBytes, addr);
    if (addr >= MOUSE_APP_BASE && addr + plainBytes.length <= MOUSE_READ_TOP) {
      this.flash.set(plainBytes, addr + BL_BANK_OFFSET);
    }
  }

  getFlashSlice(addr, len) {
    return this.flash.slice(addr, addr + len);
  }

  async open() {
    this.connected = true;
  }

  _isLinkDownNow() {
    return this.linkDropped || Date.now() < this._transientDropUntil;
  }

  _handleMouseApp(frame) {
    const reply = new Uint8Array(REPORT_LEN);
    reply[0] = STATUS_OK;
    reply[2] = frame[2];
    reply[3] = frame[3];
    reply[4] = frame[4];
    reply[5] = frame[5];

    if (frame[4] >= 5) {
      reply[0] = STATUS_UNKNOWN;
      return reply;
    }

    if (frame[4] === 0x00) {
      switch (frame[5]) {
        case 0x81: {
          reply[3] = 0x03;
          reply[6] = 1; reply[7] = 0; reply[8] = 0; reply[9] = 0;
          reply[10] = (PID_MOUSE_APP >> 8) & 0xFF;
          reply[11] = PID_MOUSE_APP & 0xFF;
          return reply;
        }
        case 0x83:
          reply[3] = 0x02;
          reply[6] = this.battery.charging ? 1 : 0;
          reply[7] = this.battery.percent;
          return reply;
        case 0x85:
          reply[3] = 0x01;
          reply[6] = this.activeProfile;
          return reply;
        case 0x05: {
          const p = frame[6];
          this.activeProfile = p === 0 ? 0xFF : Math.min(3, p);
          return reply;
        }
        case 0x86:
          reply[3] = 0x01;
          reply[6] = this.profileCount;
          return reply;
        case 0x8A:
          reply.set(this.rfId, 6);
          return reply;
        default:
          reply[0] = STATUS_UNKNOWN;
          return reply;
      }
    }

    if (frame[4] === 0x03) {
      const p = frame[6];
      const code = frame[7];
      const layer = frame[8];
      const key = `${p}:${code}:${layer}`;
      if (frame[5] === 0x80) {
        const action = this.buttons.get(key) ?? new Uint8Array(7);
        reply[6] = p; reply[7] = code; reply[8] = layer;
        reply.set(action, 9);
        return reply;
      }
      if (frame[5] === 0x00) {
        this.buttons.set(key, frame.slice(9, 16));
        reply[6] = p; reply[7] = code; reply[8] = layer;
        reply.set(frame.slice(9, 16), 9);
        return reply;
      }
    }

    reply[0] = STATUS_UNKNOWN;
    return reply;
  }

  _handleReceiverLocal(frame) {
    const reply = new Uint8Array(REPORT_LEN);
    reply[0] = STATUS_OK;
    reply[2] = frame[2];
    reply[3] = frame[3];
    reply[4] = frame[4];
    reply[5] = frame[5];

    if (frame[4] !== 0x00) {
      reply[0] = STATUS_UNKNOWN;
      return reply;
    }

    switch (frame[5]) {
      case 0x81:
        reply[3] = 0x04;
        reply[6] = 1; reply[7] = 0; reply[8] = 0; reply[9] = 0;
        reply[10] = (PID_RECEIVER_APP >> 8) & 0xFF;
        reply[11] = PID_RECEIVER_APP & 0xFF;
        return reply;
      case 0x89:
        reply[6] = this._isLinkDownNow() ? 0 : 1;
        return reply;
      case 0x8A:
        reply.set(this.rfId, 6);
        return reply;
      default:
        reply[0] = STATUS_UNKNOWN;
        return reply;
    }
  }

  _handleBootloader(frame) {
    const reply = new Uint8Array(REPORT_LEN);
    reply[0] = STATUS_OK;
    reply[2] = frame[2];
    reply[3] = frame[3];
    reply[4] = frame[4];
    reply[5] = frame[5];

    if (frame[4] !== 0xB0) {
      reply[0] = STATUS_UNKNOWN;
      return reply;
    }

    const readAddr = () =>
      ((frame[7] << 24) | (frame[8] << 16) | (frame[9] << 8) | frame[10]) >>> 0;

    switch (frame[5]) {
      case 0x80: { // GetBLFW
        reply[6] = (PID_MOUSE_APP >> 8) & 0xFF;
        reply[7] = PID_MOUSE_APP & 0xFF;
        for (let i = 0; i < 4; i++) {
          reply[8 + i] = parseInt(this.blVersion.slice(i * 2, i * 2 + 2), 16);
        }
        return reply;
      }
      case 0x01: // Erase (drops pending buffer; changes no flash on Series One Pro BL)
        return reply;
      case 0x02: { // Program -> addr + 0x47800 (wire XOR 0x55)
        const len = frame[6];
        const addr = readAddr();
        if (len < 1 || len > BL_BLOCK || addr < MOUSE_APP_BASE || addr + len > MOUSE_READ_TOP) {
          reply[0] = STATUS_FAIL;
          return reply;
        }
        const phys = addr + BL_BANK_OFFSET;
        for (let i = 0; i < len; i++) {
          this.flash[phys + i] = frame[11 + i] ^ BL_XOR_KEY;
        }
        const pageLo = phys & ~0xFFF;
        const pageHi = (phys + len - 1) & ~0xFFF;
        this._touchedLow = Math.min(this._touchedLow, pageLo);
        this._touchedHigh = Math.max(this._touchedHigh, pageHi);
        return reply;
      }
      case 0x83: { // VerifyByAddress -> addr + 0x47800 (wire XOR 0x55)
        const len = frame[6];
        const addr = readAddr();
        if (len < 1 || len > BL_BLOCK || addr < MOUSE_APP_BASE || addr + len > MOUSE_READ_TOP) {
          reply[0] = STATUS_FAIL;
          return reply;
        }
        const phys = addr + BL_BANK_OFFSET;
        const pageLo = phys & ~0xFFF;
        const pageHi = (phys + len - 1) & ~0xFFF;
        this._touchedLow = Math.min(this._touchedLow, pageLo);
        this._touchedHigh = Math.max(this._touchedHigh, pageHi);
        reply[6] = len;
        reply.set(frame.subarray(7, 11), 7);
        for (let i = 0; i < len; i++) {
          reply[11 + i] = this.flash[phys + i] ^ BL_XOR_KEY;
        }
        return reply;
      }
      case 0x04: // Exit -> copy touched bank pages from 0x4D800 to 0x6000 and reboot to mouse app
        if (this._touchedHigh >= this._touchedLow) {
          const copyLen = Math.min(BL_BANK_OFFSET, this._touchedHigh - this._touchedLow + 0x1000);
          const startOff = this._touchedLow - (MOUSE_APP_BASE + BL_BANK_OFFSET);
          const srcStart = MOUSE_APP_BASE + BL_BANK_OFFSET + Math.max(0, startOff);
          const dstStart = MOUSE_APP_BASE + Math.max(0, startOff);
          const len = Math.min(copyLen, this.flash.length - srcStart);
          this.flash.copyWithin(dstStart, srcStart, srcStart + len);
        }
        this._touchedLow = Infinity;
        this._touchedHigh = -1;
        this.setSimulatedMode('mouse');
        return reply;
      default:
        reply[0] = STATUS_UNKNOWN;
        return reply;
    }
  }

  async sendFeature(frame) {
    if (!this.connected) {
      const err = new Error('Mock device closed');
      err.name = 'NotFoundError';
      throw err;
    }
    assertSafePacket(this.mode, frame);

    // Wired mouse app -> bootloader reset.
    if (this.mode === 'mouse' && frame[2] !== TARGET_RELAY && frame[4] === 0x00 && frame[5] === 0x00 && frame[6] === 0xB0) {
      this.setSimulatedMode('bootloader');
      if (this.simulateResetError) {
        const err = new Error('Simulated USB reset entering bootloader (expected)');
        err.name = 'NotFoundError';
        throw err;
      }
      return;
    }

    // Bootloader exit -> mouse app reset.
    if (this.mode === 'bootloader' && frame[4] === 0xB0 && frame[5] === 0x04) {
      this._handleBootloader(frame);
      if (this.simulateResetError) {
        const err = new Error('Simulated USB reset exiting bootloader (expected)');
        err.name = 'NotFoundError';
        throw err;
      }
      return;
    }

    if (this.mode === 'bootloader') {
      this._lastReply = this._handleBootloader(frame);
      this._pendingLeft = this.pendingTicks;
      return;
    }

    if (this.mode === 'receiver') {
      if (frame[2] === TARGET_RELAY) {
        this._relayCount++;
        if (this._transientDropEvery > 0 && this._relayCount % this._transientDropEvery === 0) {
          this.triggerTransientDrop(this._transientDropMs);
        }
        if (this._isLinkDownNow()) {
          const reply = new Uint8Array(REPORT_LEN);
          reply[0] = STATUS_UNREACHABLE;
          reply[2] = frame[2];
          reply[3] = frame[3];
          reply[4] = frame[4];
          reply[5] = frame[5];
          this._lastReply = reply;
          this._pendingLeft = 0;
          return;
        }
        // Receiver copies back exactly frame[3] + 6 bytes from the mouse reply.
        const full = this._handleMouseApp(frame);
        const keepLen = Math.min(REPORT_LEN, frame[3] + 6);
        const trimmed = new Uint8Array(REPORT_LEN);
        trimmed.set(full.subarray(0, keepLen));
        this._lastReply = trimmed;
        this._pendingLeft = this.pendingTicks > 0 ? this.pendingTicks + 1 : 0;
        return;
      }
      this._lastReply = this._handleReceiverLocal(frame);
      this._pendingLeft = this.pendingTicks;
      return;
    }

    // Wired mouse app.
    this._lastReply = this._handleMouseApp(frame);
    this._pendingLeft = this.pendingTicks;
  }

  async receiveFeature() {
    if (!this.connected) {
      const err = new Error('Mock device closed');
      err.name = 'NotFoundError';
      throw err;
    }
    if (this._pendingLeft > 0) {
      this._pendingLeft--;
      const pending = new Uint8Array(REPORT_LEN);
      pending[0] = STATUS_PENDING;
      return pending;
    }
    return Uint8Array.from(this._lastReply);
  }

  async close() {
    this.connected = false;
    this._onDisconnect?.(this);
  }
}

// --- Serialized Client ---

export class CompxClient {
  constructor(transport, {
    onLog = null,
    onDisconnect = null,
    maxRelayRetry = 1,
    relayRetryDelayMs = 60,
    pollTimeoutMs = 900,
  } = {}) {
    this.transport = transport;
    this.onLog = onLog;
    this.onDisconnect = onDisconnect;
    this.maxRelayRetry = maxRelayRetry;
    this.relayRetryDelayMs = relayRetryDelayMs;
    this.pollTimeoutMs = pollTimeoutMs;
    this.lastRttMs = 0;
    this._queue = Promise.resolve();
  }

  get mode() {
    return this.transport.isDemo ? 'demo' : this.transport.mode;
  }

  get isDemo() {
    return Boolean(this.transport.isDemo);
  }

  get connected() {
    return Boolean(this.transport.connected);
  }

  get productName() {
    return this.transport.productName || '';
  }

  get vid() {
    return this.transport.vid;
  }

  get pid() {
    return this.transport.pid;
  }

  _log(entry) {
    if (typeof this.onLog === 'function') {
      this.onLog({ ts: Date.now(), ...entry });
    }
  }

  _enqueue(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.catch(() => {});
    return run;
  }

  async _sendAndPoll(frame, { expectReply, allowResetError, timeoutMs, signal }) {
    const t0 = nowMs();
    const cmd = describeFrame(frame);
    this._log({ dir: 'tx', cmd, status: null, rttMs: null, detail: '', hex: clipHex(frame) });

    try {
      await this.transport.sendFeature(frame);
    } catch (err) {
      if (allowResetError && isResetError(err)) {
        const rttMs = Math.round(nowMs() - t0);
        this.lastRttMs = rttMs;
        this._log({ dir: 'info', cmd, status: 'RESET', rttMs, detail: err.message, hex: '' });
        return null;
      }
      this._log({ dir: 'err', cmd, status: 'ERR', rttMs: Math.round(nowMs() - t0), detail: err.message, hex: '' });
      throw err;
    }

    if (!expectReply) {
      const rttMs = Math.round(nowMs() - t0);
      this.lastRttMs = rttMs;
      return null;
    }

    const deadline = t0 + (timeoutMs ?? this.pollTimeoutMs);
    let pollIdx = 0;
    while (true) {
      if (signal?.aborted) throw makeAbortError();
      const delay = Math.min(8, (pollIdx + 1) * 2); // 2ms -> 4ms -> 6ms -> 8ms cap
      pollIdx++;
      await sleep(delay, signal);

      let reply;
      try {
        reply = await this.transport.receiveFeature();
      } catch (err) {
        if (allowResetError && isResetError(err)) {
          const rttMs = Math.round(nowMs() - t0);
          this.lastRttMs = rttMs;
          return null;
        }
        throw err;
      }

      const st = parseStatus(reply);
      if (!st.pending) {
        const rttMs = Math.round(nowMs() - t0);
        this.lastRttMs = rttMs;
        this._log({
          dir: st.ok ? 'rx' : 'warn',
          cmd,
          status: st.hex,
          rttMs,
          detail: st.unreachable ? 'mouse unreachable' : '',
          hex: clipHex(reply),
        });
        return reply;
      }

      if (nowMs() >= deadline) {
        const err = new Error(`${cmd} timed out after ${timeoutMs ?? this.pollTimeoutMs} ms (stuck on 0xA0)`);
        this._log({ dir: 'err', cmd, status: 'TIMEOUT', rttMs: Math.round(nowMs() - t0), detail: err.message, hex: '' });
        throw err;
      }
    }
  }

  transact(frame, { expectReply = true, allowResetError = false, timeoutMs, signal } = {}) {
    return this._enqueue(async () => {
      if (signal?.aborted) throw makeAbortError();
      const hwMode = this.transport.mode;
      assertSafePacket(hwMode, frame);

      // Extra guard: SetBLDeviceMode (0x00, 0xB0) is wired mouse 258a:2018 ONLY.
      if (
        frame[2] !== TARGET_RELAY &&
        frame[4] === 0x00 &&
        frame[5] === 0x00 &&
        frame[6] === 0xB0 &&
        hwMode !== 'mouse'
      ) {
        throw new Error(`Refusing bootloader entry in mode '${hwMode}' (wired mouse 258a:2018 only)`);
      }

      const isRelayed = hwMode === 'receiver' && frame[2] === TARGET_RELAY && expectReply;
      let reply = await this._sendAndPoll(frame, { expectReply, allowResetError, timeoutMs, signal });
      if (!reply || !isRelayed) return reply;

      for (let retry = 0; retry < this.maxRelayRetry; retry++) {
        if (!parseStatus(reply).unreachable) break;
        const linkReply = await this._sendAndPoll(buildGetLinkState(), {
          expectReply: true,
          allowResetError: false,
          timeoutMs: 300,
          signal,
        });
        const linked = linkReply && parseStatus(linkReply).ok && parseLinkState(linkReply).linked;
        this._log({
          dir: 'info',
          cmd: 'relay-retry',
          status: linked ? 'LINK=1' : 'LINK=0',
          rttMs: null,
          detail: `retry ${retry + 1}/${this.maxRelayRetry} after ${this.relayRetryDelayMs}ms`,
          hex: '',
        });
        await sleep(this.relayRetryDelayMs, signal);
        reply = await this._sendAndPoll(frame, { expectReply, allowResetError, timeoutMs, signal });
      }
      return reply;
    });
  }

  _requireOk(reply, label) {
    const st = parseStatus(reply);
    if (!st.ok) {
      const err = new Error(`${label} failed with status ${st.hex}`);
      err.status = st.status;
      throw err;
    }
    return st;
  }

  getModeInfo() {
    return {
      mode: this.mode,
      transportMode: this.transport.mode,
      isDemo: this.isDemo,
      connected: this.connected,
      productName: this.productName,
      vid: this.vid,
      pid: this.pid,
      lastRttMs: this.lastRttMs,
    };
  }

  async getFw(target = TARGET_LOCAL, opts) {
    const reply = await this.transact(buildGetFw(target), opts);
    const st = this._requireOk(reply, 'GetFW');
    return { ...parseFwVersion(reply), status: st.hex, rttMs: this.lastRttMs };
  }

  async getBattery(target = TARGET_LOCAL, opts) {
    const reply = await this.transact(buildGetBattery(target), opts);
    const st = this._requireOk(reply, 'GetBattery');
    return { ...parseBattery(reply), status: st.hex, rttMs: this.lastRttMs };
  }

  async getLinkState(opts) {
    const reply = await this.transact(buildGetLinkState(), opts);
    const st = this._requireOk(reply, 'GetLinkState');
    return { ...parseLinkState(reply), status: st.hex, rttMs: this.lastRttMs };
  }

  async getRfId(opts) {
    const reply = await this.transact(buildGetRfId(), opts);
    const st = this._requireOk(reply, 'GetRfId');
    return { ...parseRfId(reply), status: st.hex, rttMs: this.lastRttMs };
  }

  async getActiveProfile(target = TARGET_LOCAL, opts) {
    const reply = await this.transact(buildGetActiveProfile(target), opts);
    const st = this._requireOk(reply, 'GetActiveProfile');
    return { ...parseProfile(reply), status: st.hex, rttMs: this.lastRttMs };
  }

  async setActiveProfile(profile1Based, profileCount = 3, target = TARGET_LOCAL, opts) {
    const reply = await this.transact(buildSetActiveProfile(profile1Based, profileCount, target), opts);
    const st = this._requireOk(reply, 'SetActiveProfile');
    return { value: profile1Based, status: st.hex, rttMs: this.lastRttMs };
  }

  async getProfileCount(target = TARGET_LOCAL, opts) {
    const reply = await this.transact(buildGetProfileCount(target), opts);
    const st = this._requireOk(reply, 'GetProfileCount');
    return { ...parseProfile(reply), status: st.hex, rttMs: this.lastRttMs };
  }

  async getButtonAction(profile1Based, code, layer, target = TARGET_LOCAL, opts) {
    const reply = await this.transact(buildGetButtonAction(profile1Based, code, layer, target), opts);
    const st = this._requireOk(reply, `GetButton(P${profile1Based},0x${code.toString(16)},L${layer})`);
    return {
      profile: profile1Based,
      code,
      layer,
      ...decodeAction(reply.slice(9, 16)),
      status: st.hex,
      rttMs: this.lastRttMs,
    };
  }

  async setButtonAction(profile1Based, code, layer, action7, target = TARGET_LOCAL, opts) {
    const reply = await this.transact(buildSetButtonAction(profile1Based, code, layer, action7, target), opts);
    const st = this._requireOk(reply, `SetButton(P${profile1Based},0x${code.toString(16)},L${layer})`);
    return {
      profile: profile1Based,
      code,
      layer,
      ...decodeAction(action7),
      status: st.hex,
      rttMs: this.lastRttMs,
    };
  }

  async getAllButtonActions(profileCount = 3, target = TARGET_LOCAL, { signal, onProgress } = {}) {
    const total = profileCount * BUTTON_SLOTS.length * 2;
    const results = [];
    let done = 0;
    for (let profile = 1; profile <= profileCount; profile++) {
      for (const slot of BUTTON_SLOTS) {
        for (let layer = 0; layer <= 1; layer++) {
          if (signal?.aborted) throw makeAbortError();
          const action = await this.getButtonAction(profile, slot.code, layer, target, { signal });
          results.push({ profile, code: slot.code, name: slot.name, label: slot.label, layer, action });
          done++;
          onProgress?.({ done, total, profile, code: slot.code, layer });
        }
      }
    }
    return results;
  }

  async enterBootloaderFromApp() {
    await this.transact(buildEnterBootloaderFromApp(), { expectReply: false, allowResetError: true });
  }

  async blGetVersion(opts) {
    const reply = await this.transact(buildBlGetVersion(), opts);
    const st = this._requireOk(reply, 'GetBLFW');
    return { ...parseBlVersion(reply), status: st.hex, rttMs: this.lastRttMs };
  }

  async blErase(opts) {
    const reply = await this.transact(buildBlErase(), {
      timeoutMs: Math.max(this.pollTimeoutMs, 2500),
      ...opts,
    });
    const st = this._requireOk(reply, 'Erase');
    return { status: st.hex, rttMs: this.lastRttMs };
  }

  async blProgramBlock(addr, data, opts) {
    const reply = await this.transact(buildBlProgram(addr, data), opts);
    const st = this._requireOk(reply, `Program(0x${addr.toString(16)})`);
    return { addr, len: data.length, status: st.hex, rttMs: this.lastRttMs };
  }

  async blVerifyBlock(addr, len = BL_BLOCK, opts) {
    const reply = await this.transact(buildBlVerify(addr, len), opts);
    this._requireOk(reply, `Verify(0x${addr.toString(16)})`);
    return parseBlVerifyData(reply, len);
  }

  async blExit() {
    await this.transact(buildBlExit(), { expectReply: false, allowResetError: true });
  }

  async close() {
    await this.transport.close();
    this.onDisconnect?.();
  }
}
