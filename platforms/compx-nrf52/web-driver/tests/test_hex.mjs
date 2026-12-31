import assert from 'node:assert/strict';
import {
  auditFirmware,
  buildBlocks,
  computeSha256,
  dumpBootloaderBackup,
  encodeIntelHex,
  flashBootloaderImage,
  parseIntelHex,
  verifyBootloaderImage,
} from '../js/hex.js';

function makeValidMouseImage({ size = 0x200, sp = 0x20030000, reset = 0x6101, includeMagic = true } = {}) {
  const data = new Uint8Array(size);
  data.fill(0xff);
  const dv = new DataView(data.buffer);
  dv.setUint32(0, sp, true);
  dv.setUint32(4, reset, true);
  for (let i = 0x100; i < size; i++) data[i] = (i * 13 + 7) & 0xff;
  if (includeMagic && size >= 0x120) {
    dv.setUint32(0x104, 0xa55aa55a, true);
  }
  return data;
}

function rawHexLine(addr16, recType, bytes) {
  const buf = [bytes.length, (addr16 >> 8) & 0xff, addr16 & 0xff, recType, ...bytes];
  const cksum = (-buf.reduce((a, b) => a + b, 0)) & 0xff;
  return (
    ':' +
    [...buf, cksum]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  );
}

function makeFakeBlClient({ blVersion = 'b0010000', baseAddr = 0x6000, size = 0x400, corruptVerifyAt = null, shortReadAt = null, failAt = null } = {}) {
  const flash = new Uint8Array(size);
  flash.fill(0xff);
  const ops = [];
  return {
    flash,
    ops,
    async blGetVersion() {
      ops.push('getVersion');
      return { hex: blVersion, isTested: blVersion === 'b0010000' };
    },
    async blErase() {
      ops.push('erase');
    },
    async blProgramBlock(addr, data) {
      ops.push(`program:0x${addr.toString(16)}`);
      const off = addr - baseAddr;
      if (off < 0 || off + data.length > flash.length) {
        throw new Error(`out of bounds program 0x${addr.toString(16)}`);
      }
      flash.set(data, off);
    },
    async blVerifyBlock(addr, len) {
      ops.push(`verify:0x${addr.toString(16)}`);
      if (failAt !== null && addr === failAt) {
        throw new Error(`simulated read failure at 0x${addr.toString(16)}`);
      }
      const off = addr - baseAddr;
      const out = flash.slice(off, off + len);
      if (shortReadAt !== null && addr === shortReadAt) {
        return out.slice(0, Math.max(0, len - 1));
      }
      if (corruptVerifyAt !== null && corruptVerifyAt >= addr && corruptVerifyAt < addr + len) {
        out[corruptVerifyAt - addr] ^= 0xff;
      }
      return out;
    },
    async blExit() {
      ops.push('exit');
    },
  };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log('Running hex.js tests...');

await test('encodeIntelHex / parseIntelHex roundtrip across 64KB bank boundary', () => {
  const len = 0x10210; // crosses 0x10000 from base 0x6000
  const src = new Uint8Array(len);
  for (let i = 0; i < len; i++) src[i] = (i * 31 + 3) & 0xff;
  const text = encodeIntelHex(src, 0x6000, 16);
  assert.ok(!text.includes('\r'), 'must use LF line endings');
  assert.ok(text.trimEnd().endsWith(':00000001FF'), 'must end with EOF');
  assert.equal((text.match(/^:02000004/gm) || []).length, 2, 'two 0x04 records for 0x0000 and 0x0001');

  const parsed = parseIntelHex(text);
  assert.equal(parsed.minAddr, 0x6000);
  assert.equal(parsed.maxAddr, 0x6000 + len - 1);
  assert.equal(parsed.size, len);
  assert.equal(parsed.segments.length, 1, 'contiguous segments merged');
  assert.deepEqual(parsed.segments[0].data, src);
});

await test('encodeIntelHex splits record at unaligned 64KB crossing', () => {
  const src = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const text = encodeIntelHex(src, 0xfffc, 16);
  const parsed = parseIntelHex(text);
  assert.equal(parsed.minAddr, 0xfffc);
  assert.equal(parsed.maxAddr, 0x10005);
  assert.equal(parsed.size, 10);
  assert.deepEqual(parsed.segments[0].data, src);
});

await test('parseIntelHex supports record types 02, 03, 04, 05 and merges contiguous', () => {
  const hex = [
    rawHexLine(0x0000, 0x02, [0x06, 0x00]), // seg 0x0600 << 4 = 0x6000
    rawHexLine(0x0000, 0x00, [0x00, 0x00, 0x03, 0x20]),
    rawHexLine(0x0004, 0x00, [0x01, 0x61, 0x00, 0x00]),
    rawHexLine(0x0000, 0x03, [0x00, 0x00, 0x00, 0x01]), // ignored
    rawHexLine(0x0000, 0x05, [0x00, 0x00, 0x61, 0x01]), // SLA
    rawHexLine(0x0000, 0x01, []),
  ].join('\n');
  const parsed = parseIntelHex(hex);
  assert.equal(parsed.minAddr, 0x6000);
  assert.equal(parsed.maxAddr, 0x6007);
  assert.equal(parsed.size, 8);
  assert.equal(parsed.recordCount, 6);
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.entryVectors.sp, 0x20030000);
  assert.equal(parsed.entryVectors.resetHandler, 0x6101);
  assert.equal(parsed.slaEntry, 0x6101);
});

await test('parseIntelHex rejects bad checksum, missing EOF, data after EOF, bad len, conflicting overlap', () => {
  assert.throws(() => parseIntelHex(':020000040000F9\n:00000001FF\n'), /checksum/i);
  assert.throws(() => parseIntelHex(rawHexLine(0x6000, 0x00, [0xaa])), /EOF/i);
  assert.throws(
    () => parseIntelHex(rawHexLine(0x6000, 0x00, [0xaa]) + '\n:00000001FF\n' + rawHexLine(0x6001, 0x00, [0xbb])),
    /after EOF/i
  );
  assert.throws(() => parseIntelHex(':04000000AA52\n:00000001FF\n'), /length/i);
  assert.throws(() => parseIntelHex('not-a-hex-line\n:00000001FF\n'), /':'/);
  assert.throws(() => parseIntelHex(':02000000ZZZZ00\n:00000001FF\n'), /hex/i);
  assert.throws(
    () =>
      parseIntelHex(
        [
          rawHexLine(0x6000, 0x00, [0x11, 0x22]),
          rawHexLine(0x6001, 0x00, [0x33]),
          ':00000001FF',
        ].join('\n')
      ),
    /conflict/i
  );
  // Identical overlap is allowed
  const okOverlap = parseIntelHex(
    [
      rawHexLine(0x6000, 0x00, [0x11, 0x22]),
      rawHexLine(0x6001, 0x00, [0x22, 0x33]),
      ':00000001FF',
    ].join('\n')
  );
  assert.equal(okOverlap.size, 3);
  assert.deepEqual(okOverlap.segments[0].data, new Uint8Array([0x11, 0x22, 0x33]));
});

await test('computeSha256 matches known empty and abc vectors', async () => {
  assert.equal(
    await computeSha256(new Uint8Array(0)),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  );
  const abc = new TextEncoder().encode('abc');
  // Also test sub-view with non-zero byteOffset
  const padded = new Uint8Array([0xde, 0xad, ...abc, 0xbe]);
  assert.equal(
    await computeSha256(padded.subarray(2, 5)),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  );
});

await test('auditFirmware mouse: valid, exact limit 0x36800, overflow 0x36801, bad base, bad vectors', () => {
  const good = parseIntelHex(encodeIntelHex(makeValidMouseImage({ size: 0x200 }), 0x6000));
  const rGood = auditFirmware(good, 'mouse');
  assert.equal(rGood.ok, true);
  assert.equal(rGood.flashAllowed, true);
  assert.equal(rGood.errors.length, 0);
  assert.equal(rGood.endExclusive, 0x6200);
  assert.equal(rGood.regions.length, 4);
  assert.equal(rGood.regions[0].status, 'protected');
  assert.equal(rGood.regions[1].status, 'used');
  assert.equal(rGood.regions[2].status, 'forbidden');

  // Exact upper bound 0x36800 passes
  const exactLimit = parseIntelHex(encodeIntelHex(makeValidMouseImage({ size: 0x36800 - 0x6000 }), 0x6000));
  const rExact = auditFirmware(exactLimit, 'mouse');
  assert.equal(rExact.ok, true);
  assert.equal(rExact.flashAllowed, true);
  assert.equal(rExact.endExclusive, 0x36800);

  // One byte past 0x36800 fails and mentions 0x7E000 / 0x8B000 / 0x8C000
  const over = parseIntelHex(encodeIntelHex(makeValidMouseImage({ size: 0x45000 - 0x6000 }), 0x6000));
  const rOver = auditFirmware(over, 'mouse');
  assert.equal(rOver.ok, false);
  assert.equal(rOver.flashAllowed, false);
  assert.ok(rOver.errors.some((e) => e.includes('0x7E000') && e.includes('0x8B000') && e.includes('0x8C000')));
  assert.equal(rOver.regions[2].overlap, true);
  assert.equal(rOver.regions[2].status, 'error');

  // Wrong base fails
  const badBase = parseIntelHex(encodeIntelHex(makeValidMouseImage({ reset: 0x7101 }), 0x7000));
  assert.equal(auditFirmware(badBase, 'mouse').ok, false);

  // Bad SP / Reset_Handler without Thumb bit fails
  const badSp = parseIntelHex(encodeIntelHex(makeValidMouseImage({ sp: 0x10000000 }), 0x6000));
  assert.equal(auditFirmware(badSp, 'mouse').ok, false);
  const badReset = parseIntelHex(encodeIntelHex(makeValidMouseImage({ reset: 0x6100 }), 0x6000));
  assert.equal(auditFirmware(badReset, 'mouse').ok, false);

  // Warning-only: missing magic literal & 4-byte SP alignment
  const noMagic = parseIntelHex(
    encodeIntelHex(makeValidMouseImage({ sp: 0x20030004, includeMagic: false }), 0x6000)
  );
  const rWarn = auditFirmware(noMagic, 'mouse');
  assert.equal(rWarn.ok, true);
  assert.ok(rWarn.warnings.length >= 2);
});

await test('auditFirmware receiver: enforces 0x7000..0x38000 and flashAllowed=false always', () => {
  const rxImg = makeValidMouseImage({ size: 0x200, sp: 0x20007000, reset: 0x7101 });
  const parsed = parseIntelHex(encodeIntelHex(rxImg, 0x7000));
  const audit = auditFirmware(parsed, 'receiver');
  assert.equal(audit.ok, true);
  assert.equal(audit.flashAllowed, false, 'receiver flash must ALWAYS be forbidden');
  const badEnd = parseIntelHex(encodeIntelHex(new Uint8Array(0x31001).fill(0xff), 0x7000));
  assert.equal(auditFirmware(badEnd, 'receiver').ok, false);
});

await test('buildBlocks separates 0x6000 vectorBlock and pads tail to 32 bytes', () => {
  const parsed = parseIntelHex(encodeIntelHex(makeValidMouseImage({ size: 70 }), 0x6000));
  const { blocks, vectorBlock } = buildBlocks(parsed, 32);
  assert.ok(vectorBlock);
  assert.equal(vectorBlock.addr, 0x6000);
  assert.equal(vectorBlock.data.length, 32);
  assert.equal(blocks.length, 2); // 0x6020..0x603F and 0x6040..0x605F (padded)
  assert.equal(blocks[0].addr, 0x6020);
  assert.equal(blocks[1].addr, 0x6040);
  assert.equal(blocks[1].data[31], 0xff);
});

await test('verifyBootloaderImage checks GetBLFW, detects mismatch without Exit, exits on match when autoExit', async () => {
  const img = makeValidMouseImage({ size: 0x80 });
  const parsed = parseIntelHex(encodeIntelHex(img, 0x6000));

  const badVerClient = makeFakeBlClient({ blVersion: 'deadbeef' });
  await assert.rejects(() => verifyBootloaderImage(badVerClient, parsed), /untested/i);

  const client = makeFakeBlClient({ size: 0x80 });
  client.flash.set(img, 0);
  const resOk = await verifyBootloaderImage(client, parsed, { autoExit: true });
  assert.equal(resOk.matched, true);
  assert.equal(resOk.exited, true);
  assert.equal(client.ops[client.ops.length - 1], 'exit');

  const badClient = makeFakeBlClient({ size: 0x80, corruptVerifyAt: 0x6045 });
  badClient.flash.set(img, 0);
  const resBad = await verifyBootloaderImage(badClient, parsed, { autoExit: true });
  assert.equal(resBad.matched, false);
  assert.equal(resBad.exited, false);
  assert.equal(resBad.firstMismatchAddr, 0x6045);
  assert.equal(resBad.mismatches[0].addr, 0x6045);
  assert.ok(!badClient.ops.includes('exit'), 'must NOT Exit on mismatch');
});

await test('dumpBootloaderBackup returns full hex+sha256 and throws on short read, error, or abort', async () => {
  const client = makeFakeBlClient({ size: 0x80 });
  for (let i = 0; i < 0x80; i++) client.flash[i] = i;
  const dump = await dumpBootloaderBackup(client, { startAddr: 0x6000, endAddr: 0x6080 });
  assert.equal(dump.data.length, 0x80);
  assert.deepEqual(dump.data, client.flash);
  assert.equal(dump.sha256, await computeSha256(client.flash));
  assert.deepEqual(parseIntelHex(dump.hexText).segments[0].data, client.flash);

  const shortClient = makeFakeBlClient({ size: 0x80, shortReadAt: 0x6040 });
  await assert.rejects(() => dumpBootloaderBackup(shortClient, { startAddr: 0x6000, endAddr: 0x6080 }), /short/i);

  const errClient = makeFakeBlClient({ size: 0x80, failAt: 0x6020 });
  await assert.rejects(() => dumpBootloaderBackup(errClient, { startAddr: 0x6000, endAddr: 0x6080 }), /simulated/i);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => dumpBootloaderBackup(client, { startAddr: 0x6000, endAddr: 0x6080, signal: ac.signal }), /abort/i);
});

await test('flashBootloaderImage enforces order, audit, GetBLFW, dryRun, and no Exit on verify failure', async () => {
  const img = makeValidMouseImage({ size: 0x200 });
  const parsed = parseIntelHex(encodeIntelHex(img, 0x6000));

  // Refuses invalid/overflow image before touching device
  const badParsed = parseIntelHex(encodeIntelHex(makeValidMouseImage({ size: 0x36800 - 0x6000 + 1 }), 0x6000));
  const untouched = makeFakeBlClient({ size: 0x200 });
  await assert.rejects(() => flashBootloaderImage(untouched, badParsed), /audit failed/i);
  assert.equal(untouched.ops.length, 0);

  // Refuses untested bootloader BEFORE erase
  const wrongBl = makeFakeBlClient({ blVersion: 'b0020000', size: 0x200 });
  await assert.rejects(() => flashBootloaderImage(wrongBl, parsed), /untested/i);
  assert.deepEqual(wrongBl.ops, ['getVersion']);

  // dryRun never erases, programs, or exits
  const dryClient = makeFakeBlClient({ size: 0x200 });
  const dryRes = await flashBootloaderImage(dryClient, parsed, { dryRun: true });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.exited, false);
  assert.deepEqual(dryClient.ops, ['getVersion']);

  // Full flash order: getVersion -> erase -> non-vector program -> non-vector verify -> vector 0x6000 program -> vector verify -> exit
  const client = makeFakeBlClient({ size: 0x200 });
  const phases = [];
  const res = await flashBootloaderImage(client, parsed, { onProgress: (p) => phases.push(p.phase) });
  assert.equal(res.ok, true);
  assert.equal(res.verified, true);
  assert.equal(res.exited, true);
  assert.deepEqual(client.flash, img);
  const eraseIdx = client.ops.indexOf('erase');
  const firstProg = client.ops.indexOf('program:0x6020');
  const vecProg = client.ops.indexOf('program:0x6000');
  const vecVer = client.ops.lastIndexOf('verify:0x6000');
  const exitIdx = client.ops.indexOf('exit');
  assert.ok(eraseIdx < firstProg && firstProg < vecProg && vecProg < vecVer && vecVer < exitIdx);
  assert.ok(phases.includes('erase') && phases.includes('program-vector') && phases.includes('done'));

  // Non-vector verify mismatch aborts before programming 0x6000 and never calls exit
  const failBody = makeFakeBlClient({ size: 0x200, corruptVerifyAt: 0x6040 });
  await assert.rejects(() => flashBootloaderImage(failBody, parsed), /vector table not written/i);
  assert.ok(!failBody.ops.includes('program:0x6000'));
  assert.ok(!failBody.ops.includes('exit'));

  // Vector verify mismatch never calls exit
  const failVec = makeFakeBlClient({ size: 0x200, corruptVerifyAt: 0x6004 });
  await assert.rejects(() => flashBootloaderImage(failVec, parsed), /staying in bootloader/i);
  assert.ok(!failVec.ops.includes('exit'));
});

console.log(`All ${passed} hex.js tests passed.`);
