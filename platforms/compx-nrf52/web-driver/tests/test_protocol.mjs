import assert from 'node:assert/strict';
import {
  VID_COMPX,
  PID_MOUSE_APP,
  PID_RECEIVER_APP,
  PID_MOUSE_BL,
  PID_RECEIVER_BL,
  REPORT_LEN,
  TARGET_LOCAL,
  TARGET_RELAY,
  STATUS_PENDING,
  STATUS_OK,
  STATUS_OK_ALT,
  STATUS_FAIL,
  STATUS_UNKNOWN,
  STATUS_UNREACHABLE,
  BL_BLOCK,
  BL_XOR_KEY,
  BL_BANK_OFFSET,
  MOUSE_APP_BASE,
  MOUSE_PROGRAM_TOP,
  MOUSE_READ_TOP,
  RECEIVER_APP_BASE,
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
  encodeActionPreset,
  parseBlVersion,
  parseBlVerifyData,
  hexBytes,
} from '../js/protocol.js';
import {
  isWebHidSupported,
  getHidFilters,
  findVendorFeatureDevice,
  CompxClient,
  MockTransport,
} from '../js/transport.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
}

// --- Constants ---
await test('constants match verified hardware spec', () => {
  assert.equal(VID_COMPX, 0x258a);
  assert.equal(PID_MOUSE_APP, 0x2018);
  assert.equal(PID_RECEIVER_APP, 0x2031);
  assert.equal(PID_MOUSE_BL, 0x2103);
  assert.equal(PID_RECEIVER_BL, 0x2113);
  assert.equal(REPORT_LEN, 64);
  assert.equal(BL_BLOCK, 32);
  assert.equal(BL_XOR_KEY, 0x55);
  assert.equal(BL_BANK_OFFSET, 0x47800);
  assert.equal(MOUSE_APP_BASE, 0x6000);
  assert.equal(MOUSE_PROGRAM_TOP, 0x36800);
  assert.equal(MOUSE_READ_TOP, 0x4D800);
  assert.equal(RECEIVER_APP_BASE, 0x7000);
  assert.equal(TESTED_BL_VERSION, 'b0010000');
  assert.deepEqual(
    BUTTON_SLOTS.map((s) => s.code),
    [0x01, 0x02, 0x03, 0x04, 0x05, 0x14, 0x10, 0x11]
  );
});

// --- Safety firewall ---
await test('assertSafePacket blocks dangerous commands', () => {
  assert.throws(() => assertSafePacket('mouse', new Uint8Array(63)));
  // Receiver-local 0x00 (bootloader) blocked.
  const rxBl = buildEnterBootloaderFromApp();
  assert.throws(() => assertSafePacket('receiver', rxBl), /0x00/);
  // Receiver-local 0x0A (RF ID write) blocked.
  const rxRf = new Uint8Array(64);
  rxRf[4] = 0x00; rxRf[5] = 0x0A;
  assert.throws(() => assertSafePacket('receiver', rxRf), /0x0A/);
  // Relayed 0x00/0x0A allowed by receiver firewall.
  const relayOk = new Uint8Array(64);
  relayOk[2] = TARGET_RELAY; relayOk[4] = 0x00; relayOk[5] = 0x0A;
  assert.doesNotThrow(() => assertSafePacket('receiver', relayOk));
  // Stock brightness-read bug (group 0x02, opcode 0x82) blocked everywhere.
  const bri = new Uint8Array(64);
  bri[4] = 0x02; bri[5] = 0x82;
  assert.throws(() => assertSafePacket('mouse', bri), /0x82/);
  assert.throws(() => assertSafePacket('receiver', bri), /0x82/);
  // Wired mouse bootloader entry allowed on mouse.
  assert.doesNotThrow(() => assertSafePacket('mouse', rxBl));
});

// --- Frame builders ---
await test('application frame builders match verified layouts', () => {
  const fw = buildGetFw(TARGET_RELAY);
  assert.equal(fw.length, 64);
  assert.deepEqual([...fw.slice(0, 6)], [0, 0, 0x02, 0x06, 0x00, 0x81]);

  const bat = buildGetBattery(TARGET_LOCAL);
  assert.deepEqual([...bat.slice(0, 6)], [0, 0, 0x00, 0x02, 0x00, 0x83]);

  const gp = buildGetActiveProfile(TARGET_RELAY);
  assert.deepEqual([...gp.slice(0, 6)], [0, 0, 0x02, 0x01, 0x00, 0x85]);

  const sp = buildSetActiveProfile(2, 3, TARGET_RELAY);
  assert.deepEqual([...sp.slice(0, 7)], [0, 0, 0x02, 0x01, 0x00, 0x05, 2]);
  assert.throws(() => buildSetActiveProfile(0, 3), /0/);
  assert.throws(() => buildSetActiveProfile(4, 3));
  assert.throws(() => buildSetActiveProfile(1.5, 3));

  const pc = buildGetProfileCount(TARGET_RELAY);
  assert.deepEqual([...pc.slice(0, 6)], [0, 0, 0x02, 0x01, 0x00, 0x86]);

  const ls = buildGetLinkState();
  assert.deepEqual([...ls.slice(0, 6)], [0, 0, 0x00, 0x00, 0x00, 0x89]);

  const rf = buildGetRfId();
  assert.deepEqual([...rf.slice(0, 6)], [0, 0, 0x00, 0x04, 0x00, 0x8A]);

  // Crucial: feat[3] === 0x0A so receiver relays full 16 bytes.
  const gb = buildGetButtonAction(1, 0x04, 0, TARGET_RELAY);
  assert.deepEqual([...gb.slice(0, 9)], [0, 0, 0x02, 0x0A, 0x03, 0x80, 1, 0x04, 0]);

  const act = encodeActionPreset({ kind: 'dpi_shift', dpiX: 400, dpiY: 400 });
  assert.deepEqual([...act], [0x07, 0x05, 0x05, 0x01, 0x90, 0x01, 0x90]);
  const sb = buildSetButtonAction(1, 0x04, 0, act, TARGET_RELAY);
  assert.deepEqual([...sb.slice(0, 16)], [0, 0, 0x02, 0x0A, 0x03, 0x00, 1, 0x04, 0, 0x07, 0x05, 0x05, 0x01, 0x90, 0x01, 0x90]);

  const enter = buildEnterBootloaderFromApp();
  assert.deepEqual([...enter.slice(0, 7)], [0, 0, 0x00, 0x01, 0x00, 0x00, 0xB0]);
});

await test('bootloader frame builders match verified layouts and XOR 0x55', () => {
  assert.deepEqual([...buildBlGetVersion().slice(0, 6)], [0, 0, 0, 0x06, 0xB0, 0x80]);
  assert.deepEqual([...buildBlErase().slice(0, 6)], [0, 0, 0, 0x08, 0xB0, 0x01]);
  assert.deepEqual([...buildBlExit().slice(0, 7)], [0, 0, 0, 0x01, 0xB0, 0x04, 0x01]);

  const plain = new Uint8Array([0x00, 0x55, 0xAA, 0xFF]);
  const prog = buildBlProgram(0x6000, plain);
  assert.deepEqual([...prog.slice(0, 11)], [0, 0, 0, 9, 0xB0, 0x02, 4, 0x00, 0x00, 0x60, 0x00]);
  assert.deepEqual([...prog.slice(11, 15)], [0x55, 0x00, 0xFF, 0xAA]);

  assert.throws(() => buildBlProgram(0x5FFF, plain));
  assert.throws(() => buildBlProgram(0x4D800, plain));
  assert.throws(() => buildBlProgram(0x6000, new Uint8Array(33)));

  const ver = buildBlVerify(0x00012340, 32);
  assert.deepEqual([...ver.slice(0, 11)], [0, 0, 0, 0x20, 0xB0, 0x83, 32, 0x00, 0x01, 0x23, 0x40]);
  assert.throws(() => buildBlVerify(0x4D7F0, 32));
});

// --- Parsers ---
await test('parsers decode replies accurately', () => {
  assert.deepEqual(parseStatus(new Uint8Array([STATUS_OK])).ok, true);
  assert.deepEqual(parseStatus(new Uint8Array([STATUS_OK_ALT])).ok, true);
  assert.equal(parseStatus(new Uint8Array([STATUS_PENDING])).pending, true);
  assert.equal(parseStatus(new Uint8Array([STATUS_UNREACHABLE])).unreachable, true);
  assert.equal(parseStatus(new Uint8Array([STATUS_UNKNOWN])).unknown, true);
  assert.equal(parseStatus(new Uint8Array([STATUS_FAIL])).ok, false);

  const fw = parseFwVersion(new Uint8Array([0xA1, 0, 0, 3, 0, 0x81, 1, 0, 0, 0, 0x20, 0x18]));
  assert.equal(fw.version, '1.0.0.0');
  assert.equal(fw.pidHex, '0x2018');

  assert.deepEqual(parseBattery(new Uint8Array([0xA1, 0, 2, 2, 0, 0x83, 0, 100])), { charging: false, percent: 100 });
  assert.deepEqual(parseBattery(new Uint8Array([0xA1, 0, 0, 2, 0, 0x83, 1, 55])), { charging: true, percent: 55 });
  assert.deepEqual(parseLinkState(new Uint8Array([0xA1, 0, 0, 1, 0, 0x89, 1])), { linked: true });
  assert.deepEqual(parseProfile(new Uint8Array([0xA1, 0, 2, 1, 0, 0x85, 2])), { value: 2 });

  const rf = parseRfId(new Uint8Array([0xA1, 0, 0, 4, 0, 0x8A, 0x12, 0x34, 0x56, 0x78]));
  assert.equal(rf.hex, '12 34 56 78');
  assert.notEqual(rf.redacted, rf.hex);

  assert.equal(decodeAction(encodeActionPreset({ kind: 'mouse', button: 0x04 })).label, 'Back');
  assert.equal(decodeAction(encodeActionPreset({ kind: 'dpi_cycle' })).label, 'DPI Cycle');
  const shift = decodeAction(encodeActionPreset({ kind: 'dpi_shift', dpiX: 400, dpiY: 800 }));
  assert.equal(shift.dpiX, 400);
  assert.equal(shift.dpiY, 800);
  assert.match(shift.label, /400×800/);
  assert.match(decodeAction(encodeActionPreset({ kind: 'profile_switch', sub: 3 })).label, /Wrap/);
  assert.equal(hexBytes([0x0a, 0xff], ''), '0aff');

  const blReply = new Uint8Array([0xA1, 0, 0, 6, 0xB0, 0x80, 0x20, 0x18, 0xB0, 0x01, 0x00, 0x00]);
  assert.deepEqual(parseBlVersion(blReply), { hex: 'b0010000', isTested: true });

  const verReply = new Uint8Array(64);
  verReply[0] = 0xA1;
  verReply[11] = 0x12 ^ 0x55;
  verReply[12] = 0x34 ^ 0x55;
  assert.deepEqual([...parseBlVerifyData(verReply, 2)], [0x12, 0x34]);
});

// --- WebHID helpers ---
await test('WebHID helpers filter correctly', () => {
  assert.equal(typeof isWebHidSupported(), 'boolean');
  const filters = getHidFilters();
  assert.equal(filters.length, 3);
  assert.ok(filters.every((f) => f.vendorId === VID_COMPX && f.usagePage === 0xFFFF && f.usage === 0x00));
  const good = { collections: [{ usagePage: 0xFFFF, usage: 0x00, featureReports: [{ reportId: 0 }] }] };
  const bad = { collections: [{ usagePage: 0xFFFF, usage: 0x01, featureReports: [] }] };
  assert.equal(findVendorFeatureDevice(good), good);
  assert.equal(findVendorFeatureDevice(bad), null);
});

// --- CompxClient + MockTransport ---
await test('MockTransport receiver mode relays full button map and retries transient 0xA4', async () => {
  const logs = [];
  const mock = new MockTransport({ mode: 'receiver', pendingTicks: 1 });
  const client = new CompxClient(mock, {
    onLog: (e) => logs.push(e),
    maxRelayRetry: 1,
    relayRetryDelayMs: 5,
    pollTimeoutMs: 500,
  });

  assert.equal(client.mode, 'demo');
  assert.equal(client.isDemo, true);

  const rxFw = await client.getFw(TARGET_LOCAL);
  assert.equal(rxFw.pidHex, '0x2031');
  const mouseFw = await client.getFw(TARGET_RELAY);
  assert.equal(mouseFw.pidHex, '0x2018');
  assert.equal((await client.getLinkState()).linked, true);
  assert.equal((await client.getBattery(TARGET_RELAY)).percent, 87);

  // Refuses bootloader entry while in receiver mode.
  await assert.rejects(() => client.enterBootloaderFromApp(), /Blocked unsafe receiver-local command 0x00/);

  // Full 3x8x2 button map read.
  const all = await client.getAllButtonActions(3, TARGET_RELAY);
  assert.equal(all.length, 48);
  assert.equal(all.find((x) => x.profile === 1 && x.code === 0x14 && x.layer === 0).action.label, 'DPI Cycle');

  // Set and read back DPI shift on Back button.
  const shiftBytes = encodeActionPreset({ kind: 'dpi_shift', dpiX: 400, dpiY: 400 });
  await client.setButtonAction(1, 0x04, 0, shiftBytes, TARGET_RELAY);
  const readBack = await client.getButtonAction(1, 0x04, 0, TARGET_RELAY);
  assert.equal(readBack.dpiX, 400);

  // Profile switch validates and persists.
  await client.setActiveProfile(2, 3, TARGET_RELAY);
  assert.equal((await client.getActiveProfile(TARGET_RELAY)).value, 2);

  // Transient 40ms drop recovers via automatic 0xA4 retry.
  mock.triggerTransientDrop(2);
  const afterDrop = await client.getBattery(TARGET_RELAY);
  assert.equal(afterDrop.percent, 87);
  assert.ok(logs.some((l) => l.cmd === 'relay-retry'));

  // Sustained link drop returns 0xA4 error after retry.
  mock.setLinkDropped(true);
  await assert.rejects(() => client.getBattery(TARGET_RELAY), /0xA4/);
});

await test('CompxClient serializes concurrent calls without interleaving', async () => {
  const mock = new MockTransport({ mode: 'receiver', pendingTicks: 2 });
  const client = new CompxClient(mock, { pollTimeoutMs: 500 });
  const [fw, bat, link, count] = await Promise.all([
    client.getFw(TARGET_RELAY),
    client.getBattery(TARGET_RELAY),
    client.getLinkState(),
    client.getProfileCount(TARGET_RELAY),
  ]);
  assert.equal(fw.pidHex, '0x2018');
  assert.equal(bat.percent, 87);
  assert.equal(link.linked, true);
  assert.equal(count.value, 3);
});

await test('CompxClient respects AbortSignal', async () => {
  const mock = new MockTransport({ mode: 'receiver', pendingTicks: 50 });
  const client = new CompxClient(mock, { pollTimeoutMs: 5000 });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 5);
  await assert.rejects(() => client.getFw(TARGET_RELAY, { signal: ac.signal }), { name: 'AbortError' });
});

await test('MockTransport bootloader bank + XOR 0x55 round trip', async () => {
  const mock = new MockTransport({ mode: 'mouse', pendingTicks: 0, simulateResetError: true });
  const client = new CompxClient(mock);

  // Enter bootloader tolerates simulated USB reset error.
  await client.enterBootloaderFromApp();
  assert.equal(mock.mode, 'bootloader');
  await assert.rejects(() => client.enterBootloaderFromApp(), /wired mouse/);

  const blv = await client.blGetVersion();
  assert.deepEqual(blv.hex, 'b0010000');
  assert.equal(blv.isTested, true);

  await client.blErase();

  const payload = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xFF);
  await client.blProgramBlock(0x6020, payload);
  // Running copy untouched until Exit!
  assert.notDeepEqual([...mock.getFlashSlice(0x6020, 32)], [...payload]);
  // Mirror bank holds payload.
  const verified = await client.blVerifyBlock(0x6020, 32);
  assert.deepEqual([...verified], [...payload]);

  // Out-of-range refused at protocol builder level.
  await assert.rejects(() => client.blVerifyBlock(0x4D800, 32));

  // Exit copies mirror bank to running app and resets to wired mouse.
  await client.blExit();
  assert.equal(mock.mode, 'mouse');
  assert.deepEqual([...mock.getFlashSlice(0x6020, 32)], [...payload]);
});

console.log(`test_protocol.mjs: ${passed} passed`);
