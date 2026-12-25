import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeLinuxArch, planReleaseDownloads } from '../src/release.ts';
import type { GitHubRelease } from '../src/types.ts';

const RELEASES: GitHubRelease[] = [
  {
    tag_name: 'v4.2.1',
    assets: [
      {
        name: 'Router-Emulator-4.2.1-presets.zip',
        browser_download_url: 'https://example.test/v4.2.1/Router-Emulator-4.2.1-presets.zip',
      },
    ],
  },
  {
    tag_name: 'v4.2',
    assets: [
      {
        name: 'Router-Emulator-4.2-linux-x86_64.tar.gz',
        browser_download_url: 'https://example.test/v4.2/Router-Emulator-4.2-linux-x86_64.tar.gz',
      },
      {
        name: 'Router-Emulator-4.2-linux-aarch64.tar.gz',
        browser_download_url: 'https://example.test/v4.2/Router-Emulator-4.2-linux-aarch64.tar.gz',
      },
      {
        name: 'Router-Emulator-4.2-presets.zip',
        browser_download_url: 'https://example.test/v4.2/Router-Emulator-4.2-presets.zip',
      },
    ],
  },
  {
    tag_name: 'v4.1',
    assets: [
      {
        name: 'Router-Emulator-4.1-linux-x86_64.tar.gz',
        browser_download_url: 'https://example.test/v4.1/Router-Emulator-4.1-linux-x86_64.tar.gz',
      },
      {
        name: 'Router-Emulator-4.1-presets.zip',
        browser_download_url: 'https://example.test/v4.1/Router-Emulator-4.1-presets.zip',
      },
    ],
  },
];

test('normalizeLinuxArch maps node arches and rejects unsupported ones', () => {
  assert.equal(normalizeLinuxArch('x64'), 'x86_64');
  assert.equal(normalizeLinuxArch('arm64'), 'aarch64');
  assert.throws(() => normalizeLinuxArch('ia32'), /Unsupported Linux architecture/);
});

test('planReleaseDownloads combines presets-only latest (4.2.1) with parent binary (4.2)', () => {
  const plan = planReleaseDownloads(RELEASES, 'latest', 'x86_64');
  assert.equal(plan.presetsVersion, '4.2.1');
  assert.equal(plan.binaryVersion, '4.2');
  assert.equal(plan.presetsAssetName, 'Router-Emulator-4.2.1-presets.zip');
  assert.equal(plan.binaryAssetName, 'Router-Emulator-4.2-linux-x86_64.tar.gz');
});

test('planReleaseDownloads resolves pinned binary release (4.2) for aarch64', () => {
  const plan = planReleaseDownloads(RELEASES, 'v4.2', 'aarch64');
  assert.equal(plan.presetsVersion, '4.2');
  assert.equal(plan.binaryVersion, '4.2');
  assert.equal(plan.binaryAssetName, 'Router-Emulator-4.2-linux-aarch64.tar.gz');
});

test('planReleaseDownloads resolves pinned presets-only release (4.2.1)', () => {
  const plan = planReleaseDownloads(RELEASES, '4.2.1', 'aarch64');
  assert.equal(plan.presetsVersion, '4.2.1');
  assert.equal(plan.binaryVersion, '4.2');
});

test('planReleaseDownloads fails cleanly on unknown version', () => {
  assert.throws(() => planReleaseDownloads(RELEASES, '9.9', 'x86_64'), /not found/);
});
