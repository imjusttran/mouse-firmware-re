/**
 * Zero-dependency Intel HEX parser/encoder, offline safety auditor, flash-map
 * builder, and bootloader verify/dump/flash orchestrator for Compx nRF52840.
 *
 * Mirrors platforms/compx-nrf52/tools/compx_hex_tool.py and
 * platforms/compx-nrf52/tools/compx_usb_flasher.py safety rules.
 */

import {
  BL_BANK_OFFSET,
  BL_BLOCK,
  MOUSE_APP_BASE,
  MOUSE_PROGRAM_TOP,
  MOUSE_READ_TOP,
  RECEIVER_APP_BASE,
  TESTED_BL_VERSION,
} from './protocol.js';

const VECTOR_TABLE_SIZE = 0x100;
const BOOTLOADER_MAGIC_VAL = 0xa55aa55a;
const MOUSE_SRAM_START = 0x20000000;
const MOUSE_SRAM_END = 0x20040000;
const MOUSE_SRAM_SAFE_TOP = 0x2003fff0;
const RECEIVER_APP_LIMIT = 0x38000;
const RECEIVER_SRAM_END = 0x20008000;
const MAX_MATERIALIZE_SPAN = 16 * 1024 * 1024;
const HEX_RE = /^[0-9A-Fa-f]*$/;

// record type -> required byte count (null = variable)
const RECORD_LEN = Object.freeze({
  0x00: null,
  0x01: 0,
  0x02: 2,
  0x03: 4,
  0x04: 2,
  0x05: 4,
});

function fmtHex(value, width = 0) {
  const s = (value >>> 0).toString(16).toUpperCase();
  return '0x' + (width ? s.padStart(width, '0') : s);
}

function makeAbortError() {
  if (typeof DOMException === 'function') {
    return new DOMException('Operation aborted', 'AbortError');
  }
  const err = new Error('Operation aborted');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : makeAbortError();
  }
}

function readByte(parsed, addr) {
  if (parsed.bytes instanceof Map) {
    return parsed.bytes.get(addr) ?? 0xff;
  }
  const offset = addr - parsed.minAddr;
  if (offset < 0 || offset >= parsed.bytes.length) return 0xff;
  return parsed.bytes[offset];
}

function readU32LE(parsed, addr) {
  return (
    (readByte(parsed, addr) |
      (readByte(parsed, addr + 1) << 8) |
      (readByte(parsed, addr + 2) << 16) |
      (readByte(parsed, addr + 3) << 24)) >>>
    0
  );
}

function materializeSpan(parsed, endExclusive) {
  const span = endExclusive - parsed.minAddr;
  if (span < 0 || span > MAX_MATERIALIZE_SPAN) {
    throw new Error(`Firmware address span too large to materialize (${span} bytes)`);
  }
  const out = new Uint8Array(span);
  out.fill(0xff);
  if (Array.isArray(parsed.segments) && parsed.segments.length > 0) {
    for (const seg of parsed.segments) {
      out.set(seg.data, seg.addr - parsed.minAddr);
    }
  } else if (parsed.bytes instanceof Map) {
    for (const [addr, val] of parsed.bytes) {
      if (addr >= parsed.minAddr && addr < endExclusive) {
        out[addr - parsed.minAddr] = val;
      }
    }
  } else if (parsed.bytes instanceof Uint8Array) {
    const len = Math.min(parsed.bytes.length, span);
    out.set(parsed.bytes.subarray(0, len), 0);
  }
  return out;
}

function containsU32LE(parsed, magic) {
  const b0 = magic & 0xff;
  const b1 = (magic >>> 8) & 0xff;
  const b2 = (magic >>> 16) & 0xff;
  const b3 = (magic >>> 24) & 0xff;
  if (!Array.isArray(parsed.segments)) return false;
  for (const seg of parsed.segments) {
    const d = seg.data;
    for (let i = 0; i <= d.length - 4; i++) {
      if (d[i] === b0 && d[i + 1] === b1 && d[i + 2] === b2 && d[i + 3] === b3) {
        return true;
      }
    }
  }
  return false;
}

function makeRecord(addr16, recType, payload) {
  const len = payload.length;
  let sum = len + ((addr16 >>> 8) & 0xff) + (addr16 & 0xff) + recType;
  let hex =
    len.toString(16).padStart(2, '0') +
    ((addr16 >>> 8) & 0xff).toString(16).padStart(2, '0') +
    (addr16 & 0xff).toString(16).padStart(2, '0') +
    recType.toString(16).padStart(2, '0');
  for (let i = 0; i < len; i++) {
    const b = payload[i];
    sum += b;
    hex += b.toString(16).padStart(2, '0');
  }
  const cksum = (-sum) & 0xff;
  return ':' + (hex + cksum.toString(16).padStart(2, '0')).toUpperCase();
}

function toUint8Array(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new TypeError('Expected Uint8Array, ArrayBuffer, or ArrayBufferView');
}

function normalizeBlVersion(val) {
  if (typeof val === 'string') return val.trim().toLowerCase();
  if (val && typeof val.hex === 'string') return val.hex.trim().toLowerCase();
  if (val instanceof Uint8Array) {
    let out = '';
    for (let i = 0; i < val.length; i++) out += val[i].toString(16).padStart(2, '0');
    return out;
  }
  throw new Error(`Invalid GetBLFW response: ${String(val)}`);
}

/**
 * Parse a plain Intel HEX string into merged contiguous segments and metadata.
 * Supports record types 00, 01, 02, 03, 04, 05. Rejects malformed records, bad
 * checksums, missing EOF, data after EOF, and conflicting overlapping bytes.
 */
export function parseIntelHex(text) {
  if (typeof text !== 'string') {
    throw new TypeError('Intel HEX input must be a string');
  }
  const lines = text.split(/\r?\n/);
  let extAddr = 0;
  let slaEntry = null;
  let recordCount = 0;
  let eof = false;

  const bytes = new Map();
  const rawChunks = [];

  for (let i = 0; i < lines.length; i++) {
    const lineno = i + 1;
    const line = lines[i].trim();
    if (!line) continue;
    if (eof) {
      throw new Error(`line ${lineno}: data after EOF record`);
    }
    if (!line.startsWith(':')) {
      throw new Error(`line ${lineno}: does not start with ':'`);
    }
    const bodyHex = line.slice(1);
    if (bodyHex.length < 10 || (bodyHex.length & 1) !== 0 || !HEX_RE.test(bodyHex)) {
      throw new Error(`line ${lineno}: invalid hexadecimal record`);
    }

    const rawLen = bodyHex.length / 2;
    const raw = new Uint8Array(rawLen);
    let sum = 0;
    for (let j = 0; j < rawLen; j++) {
      const b = parseInt(bodyHex.slice(j * 2, j * 2 + 2), 16);
      raw[j] = b;
      sum += b;
    }

    const byteCount = raw[0];
    if (rawLen !== byteCount + 5) {
      throw new Error(`line ${lineno}: record length does not match byte count`);
    }
    if ((sum & 0xff) !== 0) {
      throw new Error(`line ${lineno}: checksum mismatch`);
    }

    recordCount++;
    const addr16 = (raw[1] << 8) | raw[2];
    const recType = raw[3];
    if (!Object.prototype.hasOwnProperty.call(RECORD_LEN, recType)) {
      throw new Error(`line ${lineno}: unknown record type ${fmtHex(recType, 2)}`);
    }
    const expectedLen = RECORD_LEN[recType];
    if (expectedLen !== null && byteCount !== expectedLen) {
      throw new Error(
        `line ${lineno}: record type ${fmtHex(recType, 2)} needs ${expectedLen} data bytes`
      );
    }

    const data = raw.subarray(4, 4 + byteCount);
    if (recType === 0x00) {
      const start = (extAddr + addr16) >>> 0;
      if (byteCount > 0) {
        const chunk = new Uint8Array(byteCount);
        for (let j = 0; j < byteCount; j++) {
          const addr = (start + j) >>> 0;
          const val = data[j];
          if (bytes.has(addr) && bytes.get(addr) !== val) {
            throw new Error(
              `line ${lineno}: conflicting overlap at ${fmtHex(addr, 8)} ` +
                `(${fmtHex(bytes.get(addr), 2)} vs ${fmtHex(val, 2)})`
            );
          }
          bytes.set(addr, val);
          chunk[j] = val;
        }
        rawChunks.push({ addr: start, data: chunk });
      }
    } else if (recType === 0x01) {
      eof = true;
    } else if (recType === 0x02) {
      extAddr = (((data[0] << 8) | data[1]) << 4) >>> 0;
    } else if (recType === 0x04) {
      extAddr = (((data[0] << 8) | data[1]) << 16) >>> 0;
    } else if (recType === 0x05) {
      slaEntry = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
    }
    // 0x03 (Start Segment Address) carries no flash data: accepted and ignored.
  }

  if (!eof) {
    throw new Error('missing EOF record (truncated file?)');
  }
  if (bytes.size === 0) {
    throw new Error('no data records');
  }

  // Merge sorted overlapping/contiguous raw chunks into minimal contiguous segments.
  rawChunks.sort((a, b) => a.addr - b.addr);
  const segments = [];
  let curStart = rawChunks[0].addr;
  let curEnd = curStart + rawChunks[0].data.length;
  let curParts = [{ addr: curStart, data: rawChunks[0].data }];

  const flush = () => {
    if (curParts.length === 1 && curParts[0].data.length === curEnd - curStart) {
      segments.push({ addr: curStart, data: curParts[0].data });
      return;
    }
    const merged = new Uint8Array(curEnd - curStart);
    for (const part of curParts) {
      merged.set(part.data, part.addr - curStart);
    }
    segments.push({ addr: curStart, data: merged });
  };

  for (let i = 1; i < rawChunks.length; i++) {
    const ch = rawChunks[i];
    const chEnd = ch.addr + ch.data.length;
    if (ch.addr <= curEnd) {
      curParts.push(ch);
      if (chEnd > curEnd) curEnd = chEnd;
    } else {
      flush();
      curStart = ch.addr;
      curEnd = chEnd;
      curParts = [ch];
    }
  }
  flush();

  const minAddr = segments[0].addr;
  const lastSeg = segments[segments.length - 1];
  const maxAddr = lastSeg.addr + lastSeg.data.length - 1;
  const size = maxAddr - minAddr + 1;
  const entryVectors =
    size >= 8
      ? {
          sp: readU32LE({ bytes, minAddr }, minAddr),
          resetHandler: readU32LE({ bytes, minAddr }, minAddr + 4),
        }
      : null;

  return { segments, bytes, minAddr, maxAddr, size, recordCount, entryVectors, slaEntry };
}

/**
 * Encode raw binary bytes as plain Intel HEX with 0x04 extended linear address
 * records on every 64 KB bank change, LF line endings, and EOF `:00000001FF`.
 */
export function encodeIntelHex(data, baseAddr = MOUSE_APP_BASE, lineSize = 16) {
  const buf = toUint8Array(data);
  if (!Number.isInteger(baseAddr) || baseAddr < 0 || baseAddr > 0xffffffff) {
    throw new RangeError(`Invalid baseAddr: ${baseAddr}`);
  }
  if (!Number.isInteger(lineSize) || lineSize < 1 || lineSize > 255) {
    throw new RangeError(`Invalid lineSize: ${lineSize}`);
  }

  const lines = [];
  let currentUpper = -1;
  let offset = 0;

  while (offset < buf.length) {
    const absAddr = (baseAddr + offset) >>> 0;
    const upper = absAddr >>> 16;
    if (upper !== currentUpper) {
      currentUpper = upper;
      lines.push(makeRecord(0x0000, 0x04, [(upper >>> 8) & 0xff, upper & 0xff]));
    }
    const addr16 = absAddr & 0xffff;
    const bankRemain = 0x10000 - addr16;
    const chunkLen = Math.min(lineSize, buf.length - offset, bankRemain);
    lines.push(makeRecord(addr16, 0x00, buf.subarray(offset, offset + chunkLen)));
    offset += chunkLen;
  }

  lines.push(':00000001FF');
  return lines.join('\n') + '\n';
}

/**
 * Compute lowercase hex SHA-256 digest via Web Crypto API.
 */
export async function computeSha256(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== 'function') {
    throw new Error('Web Crypto API (crypto.subtle.digest) is unavailable in this environment');
  }
  const view = toUint8Array(bytes);
  // Copy into a standalone ArrayBuffer so views with non-zero byteOffset hash accurately.
  const copy = view.slice();
  const digest = new Uint8Array(await subtle.digest('SHA-256', copy));
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    hex += digest[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Run offline safety audit on a parsed Intel HEX image.
 */
export function auditFirmware(parsed, target = 'mouse') {
  if (target !== 'mouse' && target !== 'receiver') {
    throw new Error(`Unknown audit target: ${target}`);
  }
  if (!parsed || typeof parsed.minAddr !== 'number' || typeof parsed.maxAddr !== 'number') {
    throw new TypeError('Invalid parsed firmware object');
  }

  const { minAddr, maxAddr } = parsed;
  const endExclusive = maxAddr + 1;
  const size = endExclusive - minAddr;
  const errors = [];
  const warnings = [];
  const sp = parsed.entryVectors ? parsed.entryVectors.sp : null;
  const resetHandler = parsed.entryVectors ? parsed.entryVectors.resetHandler : null;

  const overlaps = (start, end) => minAddr <= end && maxAddr >= start;

  let regions;
  let flashAllowed;

  if (target === 'mouse') {
    if (minAddr !== MOUSE_APP_BASE) {
      errors.push(
        `Lowest address is ${fmtHex(minAddr, 5)}; expected mouse app base ${fmtHex(MOUSE_APP_BASE, 5)}`
      );
    }
    if (endExclusive > MOUSE_PROGRAM_TOP) {
      const mirroredEnd = endExclusive + BL_BANK_OFFSET;
      const details = ['0x7E000 (settings)'];
      if (endExclusive > 0x43800) details.push('0x8B000 (stock profiles)');
      if (endExclusive > 0x44800) details.push('0x8C000 (macro directory)');
      errors.push(
        `Image ends at ${fmtHex(endExclusive, 5)}, exceeding safe limit ${fmtHex(MOUSE_PROGRAM_TOP, 5)} ` +
          `(0x7E000 - ${fmtHex(BL_BANK_OFFSET, 5)}): bootloader mirrors writes to ${fmtHex(mirroredEnd, 5)}, ` +
          `overlapping ${details.join(', ')}`
      );
    }

    if (size < 8 || sp === null || resetHandler === null) {
      errors.push('Image is shorter than 8 bytes; missing Cortex-M SP / Reset_Handler vectors');
    } else {
      if (sp <= MOUSE_SRAM_START || sp > MOUSE_SRAM_END || (sp & 3) !== 0) {
        errors.push(
          `Initial SP ${fmtHex(sp, 8)} is invalid (must be 4-byte aligned in SRAM ` +
            `${fmtHex(MOUSE_SRAM_START, 8)}..${fmtHex(MOUSE_SRAM_END, 8)})`
        );
      } else if ((sp & 7) !== 0 || sp > MOUSE_SRAM_SAFE_TOP) {
        warnings.push(
          `Initial SP ${fmtHex(sp, 8)} is valid 4-byte aligned SRAM but violates stricter ` +
            `8-byte / <= ${fmtHex(MOUSE_SRAM_SAFE_TOP, 8)} guideline`
        );
      }

      const resetAddr = (resetHandler & ~1) >>> 0;
      if ((resetHandler & 1) !== 1) {
        errors.push(`Reset_Handler ${fmtHex(resetHandler, 8)} does not have Thumb bit set`);
      } else if (resetAddr < minAddr || resetAddr >= endExclusive) {
        errors.push(
          `Reset_Handler ${fmtHex(resetHandler, 8)} (${fmtHex(resetAddr, 5)}) is outside image ` +
            `[${fmtHex(minAddr, 5)}, ${fmtHex(endExclusive, 5)})`
        );
      } else if (resetAddr < minAddr + VECTOR_TABLE_SIZE) {
        warnings.push(
          `Reset_Handler ${fmtHex(resetAddr, 5)} lies inside the first ${fmtHex(VECTOR_TABLE_SIZE)} bytes (vector table)`
        );
      }
    }

    if (!containsU32LE(parsed, BOOTLOADER_MAGIC_VAL)) {
      warnings.push(
        `Heuristic: bootloader re-entry magic ${fmtHex(BOOTLOADER_MAGIC_VAL, 8)} not found as 32-bit LE literal`
      );
    }
    if (Array.isArray(parsed.segments) && parsed.segments.length > 1) {
      warnings.push(
        `Image has ${parsed.segments.length} non-contiguous segments; gaps will be filled with 0xFF`
      );
    }

    regions = [
      {
        name: 'Bootloader (24 KB, protected)',
        start: 0x00000,
        end: 0x05fff,
        overlap: overlaps(0x00000, 0x05fff),
        status: overlaps(0x00000, 0x05fff) ? 'error' : 'protected',
      },
      {
        name: 'Safe App Window (194 KB)',
        start: 0x06000,
        end: 0x367ff,
        overlap: overlaps(0x06000, 0x367ff),
        status: overlaps(0x06000, 0x367ff) ? 'used' : 'safe',
      },
      {
        name: 'Mirror Overlap Zone (-> 0x7E000..0x94FFF)',
        start: 0x36800,
        end: 0x4d7ff,
        overlap: overlaps(0x36800, 0x4d7ff),
        status: overlaps(0x36800, 0x4d7ff) ? 'error' : 'forbidden',
      },
      {
        name: 'Second Copy Bank & Settings Pages',
        start: 0x4d800,
        end: 0x94fff,
        overlap: overlaps(0x4d800, 0x94fff),
        status: overlaps(0x4d800, 0x94fff) ? 'error' : 'reserved',
      },
    ];

    flashAllowed = errors.length === 0;
  } else {
    if (minAddr !== RECEIVER_APP_BASE) {
      errors.push(
        `Lowest address is ${fmtHex(minAddr, 5)}; expected receiver app base ${fmtHex(RECEIVER_APP_BASE, 5)}`
      );
    }
    if (endExclusive > RECEIVER_APP_LIMIT) {
      errors.push(
        `Image ends at ${fmtHex(endExclusive, 5)}, exceeding receiver limit ${fmtHex(RECEIVER_APP_LIMIT, 5)} ` +
          `(RF ID/config page at ${fmtHex(RECEIVER_APP_LIMIT, 5)})`
      );
    }
    if (size >= 8 && sp !== null && resetHandler !== null) {
      if (sp <= MOUSE_SRAM_START || sp > RECEIVER_SRAM_END || (sp & 3) !== 0) {
        warnings.push(
          `Receiver initial SP ${fmtHex(sp, 8)} is outside inferred nRF52820 SRAM ` +
            `${fmtHex(MOUSE_SRAM_START, 8)}..${fmtHex(RECEIVER_SRAM_END, 8)}`
        );
      }
      const resetAddr = (resetHandler & ~1) >>> 0;
      if ((resetHandler & 1) !== 1 || resetAddr < minAddr || resetAddr >= endExclusive) {
        warnings.push(
          `Receiver Reset_Handler ${fmtHex(resetHandler, 8)} fails Thumb/range check`
        );
      }
    }
    warnings.push(
      'Receiver bootloader (258a:2113) Erase extent and bank offset are uncharacterized; flashing is disabled'
    );

    regions = [
      {
        name: 'Receiver Bootloader (28 KB, protected)',
        start: 0x00000,
        end: 0x06fff,
        overlap: overlaps(0x00000, 0x06fff),
        status: overlaps(0x00000, 0x06fff) ? 'error' : 'protected',
      },
      {
        name: 'Receiver App Window (196 KB, read-only)',
        start: 0x07000,
        end: 0x37fff,
        overlap: overlaps(0x07000, 0x37fff),
        status: overlaps(0x07000, 0x37fff) ? 'used' : 'safe',
      },
      {
        name: 'RF ID / Config Page',
        start: 0x38000,
        end: 0x3ffff,
        overlap: overlaps(0x38000, 0x3ffff),
        status: overlaps(0x38000, 0x3ffff) ? 'error' : 'reserved',
      },
    ];

    flashAllowed = false;
  }

  return {
    ok: errors.length === 0,
    target,
    minAddr,
    maxAddr,
    endExclusive,
    size,
    errors,
    warnings,
    regions,
    sp,
    resetHandler,
    flashAllowed,
  };
}

/**
 * Split a parsed firmware image into contiguous 0xFF-padded blocks of `blockSize`.
 * Separates the block starting at MOUSE_APP_BASE (0x6000) as `vectorBlock` so it
 * can be programmed last for safety parity with compx_usb_flasher.py.
 */
export function buildBlocks(parsed, blockSize = BL_BLOCK) {
  if (!Number.isInteger(blockSize) || blockSize < 1 || blockSize > BL_BLOCK) {
    throw new RangeError(`Invalid blockSize: ${blockSize} (must be 1..${BL_BLOCK})`);
  }
  const endExclusive = parsed.maxAddr + 1;
  const rawSpan = endExclusive - parsed.minAddr;
  const padLen = (blockSize - (rawSpan % blockSize)) % blockSize;
  const paddedEnd = endExclusive + padLen;
  const image = materializeSpan(parsed, paddedEnd);

  const blocks = [];
  let vectorBlock = null;
  for (let offset = 0; offset < image.length; offset += blockSize) {
    const addr = (parsed.minAddr + offset) >>> 0;
    const block = { addr, data: image.subarray(offset, offset + blockSize) };
    if (offset === 0 && addr === MOUSE_APP_BASE) {
      vectorBlock = block;
    } else {
      blocks.push(block);
    }
  }
  return { blocks, vectorBlock };
}

/**
 * Read back every block in `parsed` via `VerifyByAddress` and compare byte-for-byte.
 * Only calls `blExit()` when `autoExit && matched`.
 */
export async function verifyBootloaderImage(
  client,
  parsed,
  { onProgress, signal, autoExit = false, allowUntested = false, maxMismatches = 16 } = {}
) {
  throwIfAborted(signal);
  const blVersion = normalizeBlVersion(await client.blGetVersion());
  if (blVersion !== TESTED_BL_VERSION && !allowUntested) {
    throw new Error(
      `Untested bootloader version ${blVersion} (expected ${TESTED_BL_VERSION})`
    );
  }

  const { blocks, vectorBlock } = buildBlocks(parsed, BL_BLOCK);
  const ordered = vectorBlock ? [vectorBlock, ...blocks] : blocks;
  const totalBytes = ordered.reduce((acc, b) => acc + b.data.length, 0);

  let done = 0;
  let mismatchCount = 0;
  let firstMismatchAddr = null;
  const mismatches = [];

  for (const block of ordered) {
    throwIfAborted(signal);
    const actual = await client.blVerifyBlock(block.addr, block.data.length);
    if (!(actual instanceof Uint8Array) || actual.length !== block.data.length) {
      throw new Error(
        `Short VerifyByAddress read at ${fmtHex(block.addr, 8)}: got ${actual?.length ?? 0}, ` +
          `expected ${block.data.length}`
      );
    }
    for (let i = 0; i < block.data.length; i++) {
      if (actual[i] !== block.data[i]) {
        const addr = (block.addr + i) >>> 0;
        if (firstMismatchAddr === null) firstMismatchAddr = addr;
        mismatchCount++;
        if (mismatches.length < maxMismatches) {
          mismatches.push({ addr, expected: block.data[i], actual: actual[i] });
        }
      }
    }
    done += block.data.length;
    onProgress?.({
      phase: 'verify',
      done,
      total: totalBytes,
      addr: block.addr,
      percent: totalBytes ? Math.round((done * 100) / totalBytes) : 100,
    });
  }

  const matched = mismatchCount === 0;
  let exited = false;
  if (matched && autoExit) {
    throwIfAborted(signal);
    await client.blExit();
    exited = true;
  }

  return {
    matched,
    blVersion,
    totalBytes,
    checkedBytes: done,
    mismatchCount,
    mismatches,
    firstMismatchAddr,
    exited,
  };
}

/**
 * Dump flash range [startAddr, endAddr) in 32-byte blocks.
 * Throws immediately on abort, error, or short read so a truncated backup is never returned.
 */
export async function dumpBootloaderBackup(
  client,
  { startAddr = MOUSE_APP_BASE, endAddr = MOUSE_READ_TOP, onProgress, signal } = {}
) {
  if (
    !Number.isInteger(startAddr) ||
    !Number.isInteger(endAddr) ||
    startAddr < 0 ||
    startAddr % BL_BLOCK !== 0 ||
    startAddr >= endAddr ||
    endAddr > MOUSE_READ_TOP
  ) {
    throw new RangeError(
      `Invalid dump range [${fmtHex(startAddr)}, ${fmtHex(endAddr)}): ` +
        `need 0 <= start < end <= ${fmtHex(MOUSE_READ_TOP)} and start ${BL_BLOCK}-byte aligned`
    );
  }

  const total = endAddr - startAddr;
  const data = new Uint8Array(total);
  for (let offset = 0; offset < total; offset += BL_BLOCK) {
    throwIfAborted(signal);
    const addr = (startAddr + offset) >>> 0;
    const len = Math.min(BL_BLOCK, total - offset);
    const chunk = await client.blVerifyBlock(addr, len);
    if (!(chunk instanceof Uint8Array) || chunk.length !== len) {
      throw new Error(
        `Short VerifyByAddress read at ${fmtHex(addr, 8)}: got ${chunk?.length ?? 0}, expected ${len}`
      );
    }
    data.set(chunk, offset);
    const done = offset + len;
    if (offset === 0 || done % 1024 === 0 || done === total) {
      onProgress?.({
        phase: 'dump',
        done,
        total,
        addr,
        percent: Math.round((done * 100) / total),
      });
    }
  }

  const hexText = encodeIntelHex(data, startAddr, 16);
  const sha256 = await computeSha256(data);
  return { data, startAddr, endAddr, hexText, sha256 };
}

/**
 * Audit, erase, program (non-vector blocks first, 0x6000 vector block last),
 * fully verify by read-back, and call Exit ONLY after 100% match.
 */
export async function flashBootloaderImage(
  client,
  parsed,
  { onProgress, signal, dryRun = false } = {}
) {
  const audit = auditFirmware(parsed, 'mouse');
  if (!audit.ok || !audit.flashAllowed) {
    throw new Error(`Refusing to flash: safety audit failed: ${audit.errors.join('; ')}`);
  }

  const { blocks, vectorBlock } = buildBlocks(parsed, BL_BLOCK);
  if (!vectorBlock) {
    throw new Error(`Refusing to flash: missing vector table block at ${fmtHex(MOUSE_APP_BASE, 5)}`);
  }
  const lastBlock = blocks.length ? blocks[blocks.length - 1] : vectorBlock;
  const paddedEnd = lastBlock.addr + lastBlock.data.length;
  if (paddedEnd > MOUSE_PROGRAM_TOP) {
    throw new Error(
      `Refusing to flash: padded end ${fmtHex(paddedEnd, 5)} exceeds ${fmtHex(MOUSE_PROGRAM_TOP, 5)}`
    );
  }

  throwIfAborted(signal);
  const blVersion = normalizeBlVersion(await client.blGetVersion());
  if (blVersion !== TESTED_BL_VERSION) {
    throw new Error(
      `Refusing to flash: untested bootloader GetBLFW ${blVersion} (tested ${TESTED_BL_VERSION}); ` +
        'nothing was erased or written'
    );
  }

  const totalBytes = paddedEnd - MOUSE_APP_BASE;
  const blockCount = blocks.length + 1;
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      blVersion,
      audit,
      blockCount,
      totalBytes,
      verified: false,
      exited: false,
    };
  }

  // 1. Erase
  throwIfAborted(signal);
  onProgress?.({ phase: 'erase', done: 0, total: totalBytes, addr: MOUSE_APP_BASE, percent: 0 });
  await client.blErase();

  // 2. Program all non-vector blocks first (0x6020..end)
  let progDone = 0;
  for (const block of blocks) {
    throwIfAborted(signal);
    await client.blProgramBlock(block.addr, block.data);
    progDone += block.data.length;
    onProgress?.({
      phase: 'program',
      done: progDone,
      total: totalBytes,
      addr: block.addr,
      percent: Math.round((progDone * 100) / totalBytes),
    });
  }

  // 3. Verify all non-vector blocks before writing the vector table block
  let verDone = 0;
  for (const block of blocks) {
    throwIfAborted(signal);
    const actual = await client.blVerifyBlock(block.addr, block.data.length);
    if (!(actual instanceof Uint8Array) || actual.length !== block.data.length) {
      throw new Error(
        `VERIFY READ ERROR at ${fmtHex(block.addr, 8)}: vector table not written`
      );
    }
    for (let i = 0; i < block.data.length; i++) {
      if (actual[i] !== block.data[i]) {
        throw new Error(
          `VERIFY MISMATCH at ${fmtHex(block.addr + i, 8)} ` +
            `(expected ${fmtHex(block.data[i], 2)}, got ${fmtHex(actual[i], 2)}); vector table not written`
        );
      }
    }
    verDone += block.data.length;
    onProgress?.({
      phase: 'verify',
      done: verDone,
      total: totalBytes,
      addr: block.addr,
      percent: Math.round((verDone * 100) / totalBytes),
    });
  }

  // 4. Program vector table block (0x6000) LAST and verify immediately
  throwIfAborted(signal);
  await client.blProgramBlock(vectorBlock.addr, vectorBlock.data);
  onProgress?.({
    phase: 'program-vector',
    done: totalBytes,
    total: totalBytes,
    addr: vectorBlock.addr,
    percent: 100,
  });

  throwIfAborted(signal);
  const vecActual = await client.blVerifyBlock(vectorBlock.addr, vectorBlock.data.length);
  if (!(vecActual instanceof Uint8Array) || vecActual.length !== vectorBlock.data.length) {
    throw new Error('VERIFY READ ERROR in vector table block 0x6000; staying in bootloader');
  }
  for (let i = 0; i < vectorBlock.data.length; i++) {
    if (vecActual[i] !== vectorBlock.data[i]) {
      throw new Error(
        `VERIFY MISMATCH in vector table block at ${fmtHex(vectorBlock.addr + i, 8)} ` +
          `(expected ${fmtHex(vectorBlock.data[i], 2)}, got ${fmtHex(vecActual[i], 2)}); staying in bootloader`
      );
    }
  }

  // 5. Exit ONLY after 100% read-back match
  await client.blExit();
  onProgress?.({ phase: 'done', done: totalBytes, total: totalBytes, addr: MOUSE_APP_BASE, percent: 100 });

  return {
    ok: true,
    dryRun: false,
    blVersion,
    audit,
    blockCount,
    totalBytes,
    verified: true,
    exited: true,
  };
}
