// Compx nRF52840 / Glorious Series One Pro HID Feature-report protocol layer.
// Zero dependencies. Byte layouts grounded in:
//   - platforms/compx-nrf52/bootloader-protocol.md
//   - platforms/compx-nrf52/tools/compx_usb_flasher.py
//   - devices/glorious-series-one-pro/receiver.md
//   - devices/glorious-series-one-pro/hardware.md (2.2, 2.3, 4.1, 4.3)

export const VID_COMPX = 0x258a;
export const PID_MOUSE_APP = 0x2018;
export const PID_RECEIVER_APP = 0x2031;
export const PID_MOUSE_BL = 0x2103;
export const PID_RECEIVER_BL = 0x2113;

export const REPORT_ID = 0;
export const REPORT_LEN = 64;

export const TARGET_LOCAL = 0x00;
export const TARGET_RELAY = 0x02;

export const STATUS_PENDING = 0xA0;
export const STATUS_OK = 0xA1;
export const STATUS_OK_ALT = 0x02;
export const STATUS_FAIL = 0xA2;
export const STATUS_UNKNOWN = 0xA3;
export const STATUS_UNREACHABLE = 0xA4;

export const BL_BLOCK = 32;
export const BL_XOR_KEY = 0x55;
export const BL_BANK_OFFSET = 0x47800;

export const MOUSE_APP_BASE = 0x6000;
export const MOUSE_PROGRAM_TOP = 0x36800;
export const MOUSE_READ_TOP = 0x4D800;
export const RECEIVER_APP_BASE = 0x7000;
export const TESTED_BL_VERSION = 'b0010000';

export const BUTTON_SLOTS = Object.freeze([
  Object.freeze({ code: 0x01, name: 'left', label: 'Left' }),
  Object.freeze({ code: 0x02, name: 'right', label: 'Right' }),
  Object.freeze({ code: 0x03, name: 'middle', label: 'Middle' }),
  Object.freeze({ code: 0x04, name: 'back', label: 'Back' }),
  Object.freeze({ code: 0x05, name: 'forward', label: 'Forward' }),
  Object.freeze({ code: 0x14, name: 'dpi', label: 'DPI' }),
  Object.freeze({ code: 0x10, name: 'wheel_up', label: 'Wheel Up' }),
  Object.freeze({ code: 0x11, name: 'wheel_down', label: 'Wheel Down' }),
]);

const MOUSE_BUTTON_LABELS = Object.freeze({
  0x01: 'Left Click',
  0x02: 'Right Click',
  0x03: 'Middle Click',
  0x04: 'Back',
  0x05: 'Forward',
  0x10: 'Wheel Up',
  0x11: 'Wheel Down',
});

const PROFILE_SWITCH_LABELS = Object.freeze({
  1: 'Profile Next (Clamp)',
  2: 'Profile Prev (Clamp)',
  3: 'Profile Next (Wrap)',
  4: 'Profile Prev (Wrap)',
});

function assertByte(val, name) {
  if (!Number.isInteger(val) || val < 0 || val > 0xFF) {
    throw new RangeError(`${name} must be an integer 0..255, got ${val}`);
  }
}

function assertTarget(target) {
  if (target !== TARGET_LOCAL && target !== TARGET_RELAY) {
    throw new RangeError(`target must be 0x00 (local) or 0x02 (relay), got 0x${Number(target).toString(16)}`);
  }
}

function assertLayer(layer) {
  if (layer !== 0 && layer !== 1) {
    throw new RangeError(`layer must be 0 or 1, got ${layer}`);
  }
}

function assertBlRange(addr, len) {
  if (!Number.isInteger(len) || len < 1 || len > BL_BLOCK) {
    throw new RangeError(`bootloader block len must be 1..${BL_BLOCK}, got ${len}`);
  }
  if (!Number.isInteger(addr) || addr < MOUSE_APP_BASE || addr + len > MOUSE_READ_TOP) {
    throw new RangeError(
      `bootloader range 0x${Number(addr).toString(16)}..+0x${len.toString(16)} outside ` +
      `[0x${MOUSE_APP_BASE.toString(16)}, 0x${MOUSE_READ_TOP.toString(16)})`
    );
  }
}

function newFrame(target = TARGET_LOCAL, len = 0, group = 0, opcode = 0) {
  const f = new Uint8Array(REPORT_LEN);
  f[2] = target;
  f[3] = len;
  f[4] = group;
  f[5] = opcode;
  return f;
}

function writeBe32(buf, offset, val) {
  buf[offset] = (val >>> 24) & 0xFF;
  buf[offset + 1] = (val >>> 16) & 0xFF;
  buf[offset + 2] = (val >>> 8) & 0xFF;
  buf[offset + 3] = val & 0xFF;
}

export function hexBytes(u8, sep = ' ') {
  const arr = u8 instanceof Uint8Array ? u8 : Uint8Array.from(u8);
  const parts = new Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    parts[i] = arr[i].toString(16).padStart(2, '0');
  }
  return parts.join(sep);
}

/**
 * Safety firewall enforced before every outgoing Feature report.
 * Blocks receiver-local mode change (0x00), RF ID rewrite (0x0A),
 * and the stock brightness-read bug (group 0x02, opcode 0x82).
 */
export function assertSafePacket(mode, frame) {
  if (!frame || !ArrayBuffer.isView(frame) || frame.length !== REPORT_LEN) {
    throw new Error(`Feature report must be a ${REPORT_LEN}-byte typed array`);
  }
  if (mode === 'receiver' && frame[2] !== TARGET_RELAY && frame[4] === 0x00 && (frame[5] === 0x00 || frame[5] === 0x0A)) {
    throw new Error(
      `Blocked unsafe receiver-local command 0x${frame[5].toString(16).padStart(2, '0').toUpperCase()} ` +
      `(0x00 enters uncharacterized bootloader 258a:2113; 0x0A overwrites RF pairing ID)`
    );
  }
  if (frame[4] === 0x02 && frame[5] === 0x82) {
    throw new Error('Blocked unsafe command group 0x02 opcode 0x82 (stock brightness read bug writes byte[7])');
  }
}

// --- Application-mode frame builders ---

export function buildGetFw(target = TARGET_LOCAL) {
  assertTarget(target);
  return newFrame(target, 0x06, 0x00, 0x81);
}

export function buildGetBattery(target = TARGET_LOCAL) {
  assertTarget(target);
  return newFrame(target, 0x02, 0x00, 0x83);
}

export function buildGetActiveProfile(target = TARGET_LOCAL) {
  assertTarget(target);
  return newFrame(target, 0x01, 0x00, 0x85);
}

export function buildSetActiveProfile(profile1Based, profileCount = 3, target = TARGET_LOCAL) {
  assertTarget(target);
  if (!Number.isInteger(profileCount) || profileCount < 1 || profileCount > 255) {
    throw new RangeError(`profileCount must be an integer 1..255, got ${profileCount}`);
  }
  if (!Number.isInteger(profile1Based) || profile1Based < 1 || profile1Based > profileCount) {
    throw new RangeError(`profile1Based must be an integer 1..${profileCount}, got ${profile1Based} (0 triggers stock 0xFF bug)`);
  }
  const f = newFrame(target, 0x01, 0x00, 0x05);
  f[6] = profile1Based;
  return f;
}

export function buildGetProfileCount(target = TARGET_LOCAL) {
  assertTarget(target);
  return newFrame(target, 0x01, 0x00, 0x86);
}

export function buildGetLinkState() {
  return newFrame(TARGET_LOCAL, 0x00, 0x00, 0x89);
}

export function buildGetRfId() {
  return newFrame(TARGET_LOCAL, 0x04, 0x00, 0x8A);
}

export function buildGetButtonAction(profile1Based, code, layer, target = TARGET_LOCAL) {
  assertTarget(target);
  if (!Number.isInteger(profile1Based) || profile1Based < 1 || profile1Based > 255) {
    throw new RangeError(`profile1Based must be an integer >= 1, got ${profile1Based}`);
  }
  assertByte(code, 'button code');
  assertLayer(layer);
  // feat[3] = 0x0A so the receiver relays the full 16 bytes (6 header + 10 payload).
  const f = newFrame(target, 0x0A, 0x03, 0x80);
  f[6] = profile1Based;
  f[7] = code;
  f[8] = layer;
  return f;
}

export function buildSetButtonAction(profile1Based, code, layer, action7, target = TARGET_LOCAL) {
  assertTarget(target);
  if (!Number.isInteger(profile1Based) || profile1Based < 1 || profile1Based > 255) {
    throw new RangeError(`profile1Based must be an integer >= 1, got ${profile1Based}`);
  }
  assertByte(code, 'button code');
  assertLayer(layer);
  if (!action7 || action7.length !== 7) {
    throw new RangeError('action7 must have length 7');
  }
  const f = newFrame(target, 0x0A, 0x03, 0x00);
  f[6] = profile1Based;
  f[7] = code;
  f[8] = layer;
  for (let i = 0; i < 7; i++) {
    assertByte(action7[i], `action7[${i}]`);
    f[9 + i] = action7[i];
  }
  return f;
}

/**
 * Wired mouse (258a:2018) ONLY: writes SRAM magic 0xA55AA55A and resets into 258a:2103.
 */
export function buildEnterBootloaderFromApp() {
  const f = newFrame(TARGET_LOCAL, 0x01, 0x00, 0x00);
  f[6] = 0xB0;
  return f;
}

// --- Bootloader-mode frame builders (group 0xB0, deviceID = 0x00) ---

export function buildBlGetVersion() {
  return newFrame(TARGET_LOCAL, 0x06, 0xB0, 0x80);
}

export function buildBlErase() {
  return newFrame(TARGET_LOCAL, 0x08, 0xB0, 0x01);
}

export function buildBlProgram(addr, plainBytes) {
  if (!plainBytes || plainBytes.length < 1 || plainBytes.length > BL_BLOCK) {
    throw new RangeError(`plainBytes length must be 1..${BL_BLOCK}, got ${plainBytes?.length}`);
  }
  const len = plainBytes.length;
  assertBlRange(addr, len);
  const f = newFrame(TARGET_LOCAL, len + 5, 0xB0, 0x02);
  f[6] = len;
  writeBe32(f, 7, addr);
  for (let i = 0; i < len; i++) {
    assertByte(plainBytes[i], `plainBytes[${i}]`);
    f[11 + i] = plainBytes[i] ^ BL_XOR_KEY;
  }
  return f;
}

export function buildBlVerify(addr, len = BL_BLOCK) {
  assertBlRange(addr, len);
  const f = newFrame(TARGET_LOCAL, 0x20, 0xB0, 0x83);
  f[6] = len;
  writeBe32(f, 7, addr);
  return f;
}

export function buildBlExit() {
  const f = newFrame(TARGET_LOCAL, 0x01, 0xB0, 0x04);
  f[6] = 0x01;
  return f;
}

// --- Reply parsers ---

export function parseStatus(reply) {
  const status = reply && reply.length > 0 ? reply[0] : -1;
  return {
    ok: status === STATUS_OK || status === STATUS_OK_ALT,
    pending: status === STATUS_PENDING,
    unreachable: status === STATUS_UNREACHABLE,
    unknown: status === STATUS_UNKNOWN,
    status,
    hex: status >= 0 ? `0x${status.toString(16).padStart(2, '0').toUpperCase()}` : '0x??',
  };
}

export function parseFwVersion(reply) {
  if (!reply || reply.length < 12) {
    throw new Error('FW version reply too short');
  }
  const raw = Uint8Array.from(reply.slice(6, 12));
  const version = `${raw[0]}.${raw[1]}.${raw[2]}.${raw[3]}`;
  const pid = (raw[4] << 8) | raw[5];
  const pidHex = `0x${pid.toString(16).padStart(4, '0').toUpperCase()}`;
  return { version, pidHex, raw };
}

export function parseBattery(reply) {
  if (!reply || reply.length < 8) {
    throw new Error('Battery reply too short');
  }
  return {
    charging: reply[6] !== 0,
    percent: reply[7],
  };
}

export function parseLinkState(reply) {
  if (!reply || reply.length < 7) {
    throw new Error('Link state reply too short');
  }
  return { linked: reply[6] === 1 };
}

export function parseProfile(reply) {
  if (!reply || reply.length < 7) {
    throw new Error('Profile reply too short');
  }
  return { value: reply[6] };
}

export function parseRfId(reply) {
  if (!reply || reply.length < 10) {
    throw new Error('RF ID reply too short');
  }
  const bytes = reply.slice(6, 10);
  return {
    hex: hexBytes(bytes, ' '),
    redacted: '•• •• •• ••',
  };
}

export function decodeAction(bytes7) {
  if (!bytes7 || bytes7.length !== 7) {
    throw new RangeError('decodeAction requires 7 bytes');
  }
  const raw = Uint8Array.from(bytes7);
  const type = raw[0];
  const sub = raw[2];
  const rawHex = hexBytes(raw, ' ');
  let dpiX = null;
  let dpiY = null;
  let label = `Raw (${rawHex})`;

  if (type === 1) {
    label = MOUSE_BUTTON_LABELS[sub] ?? `Mouse 0x${sub.toString(16).padStart(2, '0')}`;
  } else if (type === 7 && sub === 5) {
    dpiX = (raw[3] << 8) | raw[4];
    dpiY = (raw[5] << 8) | raw[6];
    label = dpiX === dpiY ? `DPI Shift (${dpiX})` : `DPI Shift (${dpiX}×${dpiY})`;
  } else if (type === 7 && sub === 6) {
    label = 'DPI Cycle';
  } else if (type === 8) {
    label = PROFILE_SWITCH_LABELS[sub] ?? `Profile Switch (${sub})`;
  }

  return { type, sub, raw, label, dpiX, dpiY, rawHex };
}

export function encodeActionPreset(preset) {
  if (!preset || typeof preset !== 'object') {
    throw new TypeError('preset must be an object');
  }
  switch (preset.kind) {
    case 'mouse': {
      const btn = preset.button;
      if (!(btn in MOUSE_BUTTON_LABELS)) {
        throw new RangeError(`Unsupported mouse button code: ${btn}`);
      }
      return new Uint8Array([0x01, 0x01, btn, 0x00, 0x00, 0x00, 0x00]);
    }
    case 'dpi_cycle':
      return new Uint8Array([0x07, 0x01, 0x06, 0x00, 0x00, 0x00, 0x00]);
    case 'dpi_shift': {
      const dpiX = preset.dpiX;
      const dpiY = preset.dpiY ?? dpiX;
      if (!Number.isInteger(dpiX) || dpiX < 50 || dpiX > 19000) {
        throw new RangeError(`dpiX must be an integer 50..19000, got ${dpiX}`);
      }
      if (!Number.isInteger(dpiY) || dpiY < 50 || dpiY > 19000) {
        throw new RangeError(`dpiY must be an integer 50..19000, got ${dpiY}`);
      }
      return new Uint8Array([
        0x07, 0x05, 0x05,
        (dpiX >> 8) & 0xFF, dpiX & 0xFF,
        (dpiY >> 8) & 0xFF, dpiY & 0xFF,
      ]);
    }
    case 'profile_switch': {
      const sub = preset.sub;
      if (!Number.isInteger(sub) || sub < 1 || sub > 4) {
        throw new RangeError(`profile_switch sub must be 1..4, got ${sub}`);
      }
      return new Uint8Array([0x08, 0x01, sub, 0x00, 0x00, 0x00, 0x00]);
    }
    case 'raw': {
      if (!preset.bytes || preset.bytes.length !== 7) {
        throw new RangeError('raw preset requires exactly 7 bytes');
      }
      const out = new Uint8Array(7);
      for (let i = 0; i < 7; i++) {
        assertByte(preset.bytes[i], `bytes[${i}]`);
        out[i] = preset.bytes[i];
      }
      return out;
    }
    default:
      throw new RangeError(`Unknown preset kind: ${preset.kind}`);
  }
}

export function parseBlVersion(reply) {
  if (!reply || reply.length < 12) {
    throw new Error('Bootloader version reply too short');
  }
  const hex = hexBytes(reply.slice(8, 12), '');
  return { hex, isTested: hex === TESTED_BL_VERSION };
}

export function parseBlVerifyData(reply, len = BL_BLOCK) {
  if (!Number.isInteger(len) || len < 1 || len > BL_BLOCK) {
    throw new RangeError(`len must be 1..${BL_BLOCK}, got ${len}`);
  }
  if (!reply || reply.length < 11 + len) {
    throw new Error('Bootloader verify reply too short');
  }
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = reply[11 + i] ^ BL_XOR_KEY;
  }
  return out;
}
