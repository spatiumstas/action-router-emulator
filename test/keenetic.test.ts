import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildKeeneticNandDir,
  EntwareDownloadError,
  ensureEntwarePortForward,
  getKeeneticBoard,
  resolveEntwareUrl,
  stripKeeneticFooter,
  waitForEntwareInstall,
} from '../src/keenetic.ts';
import { parseLanForwards, resolvePresetFile } from '../src/preset.ts';

function makeZnbgFooter(label: string): Buffer {
  const footer = Buffer.alloc(60, 0);
  footer.write('ZNBG', 0, 'ascii');
  footer.writeUInt32BE(0x10198000, 4);
  footer.write(label, 8, 'ascii');
  footer.writeUInt32BE(0x582c2f6f, 56);
  return footer;
}

test('stripKeeneticFooter strips 60-byte ZNBG trailer and extracts version label', () => {
  const payload = Buffer.from([0x27, 0x05, 0x19, 0x56, 0xaa, 0xbb]);
  const withFooter = Buffer.concat([payload, makeZnbgFooter('KN-1910 5.02.C.2.0-1')]);

  const stripped = stripKeeneticFooter(withFooter);
  assert.deepEqual(stripped.payload, payload);
  assert.equal(stripped.footerInfo, 'KN-1910 5.02.C.2.0-1');

  const plain = stripKeeneticFooter(payload);
  assert.deepEqual(plain.payload, payload);
  assert.equal(plain.footerInfo, undefined);
});

test('buildKeeneticNandDir writes 5 MTD partitions leaving last 4 blocks uncovered for factory BBT', () => {
  const board = getKeeneticBoard('keenetic-kn-1910');
  assert.ok(board);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keenetic-nand-test-'));
  try {
    const boot = Buffer.from([0x27, 0x05, 0x19, 0x56, 0x01, 0x02]);
    // Exact Firmware_1 size + 60-byte ZNBG footer (matches real KN-1910 5.2.2 .bin)
    const fwPayload = Buffer.alloc(board.firmwareSize, 0x42);
    const fw = Buffer.concat([fwPayload, makeZnbgFooter('KN-1910 5.02.C.2.0-1')]);

    const { footerInfo } = buildKeeneticNandDir(board, boot, fw, tmpDir);
    assert.equal(footerInfo, 'KN-1910 5.02.C.2.0-1');

    const files = fs.readdirSync(tmpDir).sort();
    assert.deepEqual(files, [
      'kn1910.mtd0.u-boot.bin',
      'kn1910.mtd1.u-config.bin',
      'kn1910.mtd2.rf-eeprom.bin',
      'kn1910.mtd3.firmware_1.bin',
      'kn1910.mtd4.rest.bin',
    ]);

    const totalSize = files.reduce((sum, f) => sum + fs.statSync(path.join(tmpDir, f)).size, 0);
    assert.equal(totalSize, 128 * 1024 * 1024 - 4 * 128 * 1024);

    const mtd0 = fs.readFileSync(path.join(tmpDir, 'kn1910.mtd0.u-boot.bin'));
    assert.equal(mtd0.length, 0x80000);
    assert.deepEqual(mtd0.subarray(0, boot.length), boot);
    assert.equal(mtd0[boot.length], 0xff);

    const mtd3 = fs.readFileSync(path.join(tmpDir, 'kn1910.mtd3.firmware_1.bin'));
    assert.equal(mtd3.length, 0x1bc0000);
    assert.equal(mtd3[0], 0x42);
    assert.equal(mtd3[mtd3.length - 1], 0x42);

    assert.throws(
      () => buildKeeneticNandDir(board, Buffer.alloc(board.uBootSize + 1), fwPayload, tmpDir),
      /exceeds U-Boot partition size/,
    );
    assert.throws(
      () => buildKeeneticNandDir(board, boot, Buffer.alloc(board.firmwareSize + 1), tmpDir),
      /exceeds Firmware_1 partition size/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveEntwareUrl accepts false/empty or direct http(s) URL and rejects shorthands', () => {
  assert.equal(resolveEntwareUrl(''), undefined);
  assert.equal(resolveEntwareUrl('false'), undefined);
  assert.equal(
    resolveEntwareUrl('https://bin.entware.net/mipselsf-k3.4/installer/mipsel-installer.tar.gz'),
    'https://bin.entware.net/mipselsf-k3.4/installer/mipsel-installer.tar.gz',
  );
  assert.throws(() => resolveEntwareUrl('true'), /Invalid 'entware' value/);
  assert.throws(() => resolveEntwareUrl('auto'), /Invalid 'entware' value/);
});

test('ensureEntwarePortForward appends 8222:222, avoids collisions, and keeps explicit :222', () => {
  const base = parseLanForwards('8080:80,8022:22');
  const withDefault = ensureEntwarePortForward(base);
  assert.deepEqual(withDefault.at(-1), { hostPort: 8222, guestPort: 222, protocol: 'tcp' });

  const collision = parseLanForwards('8222:80,8022:22');
  const avoided = ensureEntwarePortForward(collision);
  assert.deepEqual(avoided.at(-1), { hostPort: 8223, guestPort: 222, protocol: 'tcp' });

  const explicit = parseLanForwards('8080:80,9222:222');
  assert.deepEqual(ensureEntwarePortForward(explicit), explicit);
});

test('resolvePresetFile resolves upstream keenetic-kn-1910 and keenetic-kn-3812 presets with board extraQemuArgs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keenetic-preset-test-'));
  try {
    const presetsDir = path.join(tmpDir, 'presets');
    fs.mkdirSync(presetsDir, { recursive: true });
    fs.writeFileSync(
      path.join(presetsDir, 'keenetic-kn-1910.ini'),
      '[preset]\nname=Keenetic KN-1910\nsoc=mt7621\nflash-type=parallel-nand\nflash-id=c2f18095\n',
    );
    fs.writeFileSync(
      path.join(presetsDir, 'keenetic-kn-3812.ini'),
      '[preset]\nname=Keenetic KN-3812\nflash-type=nand\nflash-id=efaa22\nddr=ddr4\nram=512\n',
    );

    const kn1910 = resolvePresetFile(tmpDir, 'keenetic-kn-1910');
    assert.equal(kn1910.key, 'keenetic-kn-1910');
    assert.equal(kn1910.values.soc, 'mt7621');
    assert.deepEqual(kn1910.extraQemuArgs, ['-smp', '1']);

    const kn3812 = resolvePresetFile(tmpDir, 'keenetic-kn-3812');
    assert.equal(kn3812.key, 'keenetic-kn-3812');
    assert.equal(kn3812.values['flash-id'], 'efaa22');
    assert.deepEqual(kn3812.extraQemuArgs, []);
    assert.equal(
      getKeeneticBoard('keenetic-kn-3812')?.ubootBootCommands?.some((c) => c.includes('/ethernet@15100000')),
      false,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildKeeneticNandDir writes 256 MB ARM64 NAND with BL2, FIP, Firmware_1, and U-State for KN-3812', () => {
  const board = getKeeneticBoard('keenetic-kn-3812');
  assert.ok(board);
  assert.ok(board.fipSize);
  const fipSize = board.fipSize;
  assert.ok(board.ubootBootCommands?.length);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keenetic-kn3812-test-'));
  try {
    const bl2 = Buffer.from('SPINAND!bl2');
    const fip = Buffer.from([0xaa, 0x64, 0x00, 0x01, 0xde, 0xad]);
    const fwPayload = Buffer.from([0xd0, 0x0d, 0xfe, 0xed, 0x11, 0x22]);
    const fw = Buffer.concat([fwPayload, makeZnbgFooter('KN-3812 5.02.C.2.0-1')]);

    assert.throws(() => buildKeeneticNandDir(board, bl2, fw, tmpDir), /requires a FIP binary/);
    assert.throws(
      () => buildKeeneticNandDir(board, bl2, fw, tmpDir, Buffer.alloc(fipSize + 1)),
      /exceeds FIP partition size/,
    );

    const { footerInfo } = buildKeeneticNandDir(board, bl2, fw, tmpDir, fip);
    assert.equal(footerInfo, 'KN-3812 5.02.C.2.0-1');

    const files = fs.readdirSync(tmpDir).sort();
    assert.deepEqual(files, [
      'kn3812.mtd0.bl2.bin',
      'kn3812.mtd1.gap.bin',
      'kn3812.mtd2.fip.bin',
      'kn3812.mtd3.firmware_1.bin',
      'kn3812.mtd4.rest.bin',
    ]);

    const sizes = files.map((f) => fs.statSync(path.join(tmpDir, f)).size);
    assert.deepEqual(sizes, [0x100000, 0x2c0000, 0x140000, 0x3a00000, 0xc100000]);
    assert.equal(
      sizes.reduce((a, b) => a + b, 0),
      256 * 1024 * 1024,
    );

    const mtd0 = fs.readFileSync(path.join(tmpDir, 'kn3812.mtd0.bl2.bin'));
    assert.deepEqual(mtd0.subarray(0, bl2.length), bl2);

    const mtd2 = fs.readFileSync(path.join(tmpDir, 'kn3812.mtd2.fip.bin'));
    assert.deepEqual(mtd2.subarray(0, fip.length), fip);

    const mtd3 = fs.readFileSync(path.join(tmpDir, 'kn3812.mtd3.firmware_1.bin'));
    assert.deepEqual(mtd3.subarray(0, fwPayload.length), fwPayload);

    // U-State header at absolute 0x07800000 -> offset 0x03900000 inside mtd4.rest.bin
    const fd = fs.openSync(path.join(tmpDir, 'kn3812.mtd4.rest.bin'), 'r');
    try {
      const ustate = Buffer.alloc(8);
      fs.readSync(fd, ustate, 0, 8, 0x07800000 - 0x03f00000);
      assert.deepEqual(ustate, Buffer.from([0x55, 0x53, 0x54, 0x41, 0x01, 0x01, 0x01, 0x00]));
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('waitForEntwareInstall includes console tail on download error and respects logOffset on retry', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keenetic-entware-test-'));
  const srv = net.createServer((sock) => {
    sock.end('SSH-2.0-dropbear_2024.86\r\n');
  });
  try {
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    assert.ok(addr && typeof addr !== 'string');

    const logFile = path.join(tmpDir, 'console_2027-01-01.log');
    const firstAttemptLog =
      'Opkg::Manager: failed to resolve host\nOpkg::Manager: /storage: unable to download a file.\n';
    fs.writeFileSync(logFile, firstAttemptLog);

    await assert.rejects(
      () => waitForEntwareInstall(addr.port, tmpDir, 5000, process.pid, 0),
      (err: unknown) => {
        assert.ok(err instanceof EntwareDownloadError);
        assert.match(err.message, /--- console log ---/);
        assert.match(err.message, /failed to resolve host/);
        return true;
      },
    );

    const logOffset = fs.statSync(logFile).size;
    fs.appendFileSync(logFile, 'Opkg::Manager: /storage: download succeeded.\n');
    const banner = await waitForEntwareInstall(addr.port, tmpDir, 5000, process.pid, logOffset);
    assert.equal(banner, 'SSH-2.0-dropbear_2024.86');
  } finally {
    srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
