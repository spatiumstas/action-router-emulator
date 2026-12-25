import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildLanExtra,
  buildPrepareNandArgs,
  computeLanPortFixup,
  findHostPort,
  formatLanForwardsForOverride,
  hashPresetContent,
  parseLanForwards,
  parsePresetIni,
  parseQemuChipHelp,
} from '../src/preset.ts';
import { isHttpReadyStatus } from '../src/runtime.ts';

test('parsePresetIni parses key=value lines and skips comments/sections', () => {
  const ini = [
    '; comment',
    '# another comment',
    '[preset]',
    'name=Cudy WR3000P v1',
    'flash-id=c8017f7f7f\r',
    'openwrt-mtdparts=spi0.0:1m(bl2),-(ubi)',
    '',
  ].join('\n');

  const parsed = parsePresetIni(ini);
  assert.equal(parsed.name, 'Cudy WR3000P v1');
  assert.equal(parsed['flash-id'], 'c8017f7f7f');
  assert.equal(parsed['openwrt-mtdparts'], 'spi0.0:1m(bl2),-(ubi)');
});

test('parseQemuChipHelp extracts chip IDs and sizes', () => {
  const help = `
    flash-id=<str> - SPI-NAND: efaa21 (128 MB), c8017f7f7f (128 MB), efaa22 (256 MB), efaa23 (512 MB)
    flash2-id=<str> - SPI-NOR: ef4018 (16 MB), ef4019 (32 MB), ef4020 (64 MB)
  `;
  const chips = parseQemuChipHelp(help);
  assert.equal(chips.get('efaa22'), 256);
  assert.equal(chips.get('c8017f7f7f'), 128);
  assert.equal(chips.get('ef4020'), 64);
});

test('buildPrepareNandArgs builds SPI-NAND args with explicit --flash-mb', () => {
  const preset = parsePresetIni(`
    [preset]
    name=Cudy WR3000P v1
    flash-type=nand
    flash-id=c8017f7f7f
    openwrt=cudy_wr3000p-v1
  `);
  const args = buildPrepareNandArgs(preset, '25.12.5', '/tmp/flash');
  assert.deepEqual(args, [
    '--flash-type',
    'nand',
    '--flash-id',
    'c8017f7f7f',
    '--flash-mb',
    '128',
    'cudy_wr3000p-v1',
    '25.12.5',
    '/tmp/flash',
  ]);
});

test('buildPrepareNandArgs handles dual-flash OpenWrt One', () => {
  const preset = parsePresetIni(`
    [preset]
    name=OpenWrt One
    flash-type=nand
    flash-id=efaa22
    flash2-id=ef4018
    openwrt=openwrt_one
    openwrt-nor-nand=openwrt-one
  `);
  const args = buildPrepareNandArgs(preset, '25.12.5', '/tmp/one');
  assert.deepEqual(args, [
    '--flash-type',
    'nand',
    '--flash-id',
    'efaa22',
    '--flash-mb',
    '256',
    '--flash2-id',
    'ef4018',
    '--flash2-mb',
    '16',
    '--nor-nand',
    'openwrt-one',
    'openwrt_one',
    '25.12.5',
    '/tmp/one',
  ]);
});

test('buildPrepareNandArgs handles eMMC board without --flash-mb', () => {
  const preset = parsePresetIni(`
    [preset]
    soc=mt7988
    flash-type=emmc
    openwrt=bananapi_bpi-r4
    openwrt-emmc=1
    openwrt-emmc-layout=bpi-r4
  `);
  const args = buildPrepareNandArgs(preset, '25.12.5', '/tmp/bpi');
  assert.deepEqual(args, [
    '--flash-type',
    'emmc',
    '--soc',
    'mt7988',
    '--emmc',
    '--emmc-layout',
    'bpi-r4',
    'bananapi_bpi-r4',
    '25.12.5',
    '/tmp/bpi',
  ]);
});

test('buildPrepareNandArgs handles MT7621 SPI-NOR preset', () => {
  const preset = parsePresetIni(`
    [preset]
    soc=mt7621
    flash-type=nor
    flash-id=ef4018
    openwrt=zbtlink_zbt-wg3526-16m
  `);
  const args = buildPrepareNandArgs(preset, '24.10.0', '/tmp/zbt');
  assert.deepEqual(args, [
    '--flash-type',
    'nor',
    '--flash-id',
    'ef4018',
    '--flash-mb',
    '16',
    '--soc',
    'mt7621',
    'zbtlink_zbt-wg3526-16m',
    '24.10.0',
    '/tmp/zbt',
  ]);
});

test('buildPrepareNandArgs rejects presets without openwrt= profile', () => {
  const preset = parsePresetIni(`
    [preset]
    name=Keenetic KN-1012
    flash-type=nand
    flash-id=efaa22
  `);
  assert.throws(() => buildPrepareNandArgs(preset, '25.12.5', '/tmp/kn'), /dump-dir/);
});

test('lan-forwards parsing, protocol handling, and port lookup', () => {
  const fwds = parseLanForwards('8080:80, 8443:443/tcp;8022:22,8053:53/udp');
  assert.equal(formatLanForwardsForOverride(fwds), '8080:80;8443:443;8022:22');
  assert.equal(findHostPort(fwds, 80), 8080);
  assert.equal(findHostPort(fwds, 22), 8022);
  assert.equal(findHostPort(fwds, 53), undefined);
  assert.equal(findHostPort(fwds, 53, 'udp'), 8053);
  assert.equal(findHostPort(fwds, 23), undefined);
  assert.throws(() => parseLanForwards('99999:22'), /Invalid port range/);
  assert.throws(() => parseLanForwards('8053:53/icmp'), /Invalid protocol/);
  assert.throws(() => parseLanForwards('bad'), /Invalid lan-forwards entry/);
});

test('buildLanExtra appends restrict=off and UDP hostfwd rules when UDP forwards exist', () => {
  const tcpOnly = parseLanForwards('8080:80,8022:22');
  assert.equal(buildLanExtra(tcpOnly, '192.168.1.1', ''), '');
  assert.equal(buildLanExtra(tcpOnly, '192.168.1.1', ',ipv6=off'), ',ipv6=off');

  const mixed = parseLanForwards('8022:22,8053:53,8053:53/udp');
  assert.equal(
    buildLanExtra(mixed, '192.168.1.1', ''),
    ',restrict=off,hostfwd=udp:127.0.0.1:8053-192.168.1.1:53',
  );
  assert.equal(
    buildLanExtra(mixed, '192.168.1.1', ',ipv6=off'),
    ',restrict=off,hostfwd=udp:127.0.0.1:8053-192.168.1.1:53,ipv6=off',
  );
  assert.equal(
    buildLanExtra(mixed, '192.168.1.1', ',restrict=on'),
    ',hostfwd=udp:127.0.0.1:8053-192.168.1.1:53,restrict=on',
  );
});

test('computeLanPortFixup rewrites openwrt-one gmac1-port=lan to lan1', () => {
  assert.equal(computeLanPortFixup({ 'gmac1-port': 'lan' }, ''), 'gmac1-port=lan1');
  assert.equal(computeLanPortFixup({ 'gmac1-port': 'lan' }, 'gmac1-port=lan1'), undefined);
  assert.equal(computeLanPortFixup({ ports: 'wan:lan1:lan2:lan3:lan4' }, ''), undefined);
});

test('hashPresetContent is stable across CRLF and changes on edits', () => {
  const a = hashPresetContent('[preset]\nram=512\n');
  const b = hashPresetContent('[preset]\r\nram=512\r\n');
  const c = hashPresetContent('[preset]\nram=1024\n');
  assert.equal(a.length, 12);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('isHttpReadyStatus accepts 2xx/3xx/401/403 and rejects 404/5xx', () => {
  for (const code of [200, 204, 302, 401, 403]) {
    assert.equal(isHttpReadyStatus(code), true, `expected ${code} to be ready`);
  }
  for (const code of [400, 404, 500, 502, 503]) {
    assert.equal(isHttpReadyStatus(code), false, `expected ${code} to be rejected`);
  }
});
