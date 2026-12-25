import fs from 'node:fs';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { GitHubRelease, ReleasePlan } from './types.ts';

const UPSTREAM_REPO = 'stavultras/router-emulator';

export type LinuxArch = 'x86_64' | 'aarch64';

export function normalizeLinuxArch(nodeArch: string): LinuxArch {
  if (nodeArch === 'x64') return 'x86_64';
  if (nodeArch === 'arm64') return 'aarch64';
  throw new Error(`Unsupported Linux architecture '${nodeArch}' (supported: x64, arm64)`);
}

export function stripVersionPrefix(version: string): string {
  return version.trim().replace(/^v/i, '');
}

export function isPresetsOnlyVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(stripVersionPrefix(version));
}

export function parentBinaryVersion(version: string): string {
  const clean = stripVersionPrefix(version);
  const parts = clean.split('.');
  if (parts.length >= 2) {
    return `${parts[0]}.${parts[1]}`;
  }
  return clean;
}

function findBinaryAsset(release: GitHubRelease, arch: LinuxArch) {
  const suffix = `-linux-${arch}.tar.gz`;
  return release.assets.find((a) => a.name.endsWith(suffix));
}

function findPresetsAsset(release: GitHubRelease) {
  return release.assets.find((a) => a.name.endsWith('-presets.zip'));
}

export function planReleaseDownloads(
  releases: GitHubRelease[],
  requestedVersion: string,
  arch: LinuxArch,
): ReleasePlan {
  const published = releases.filter((r) => !r.draft && !r.prerelease);
  if (published.length === 0) {
    throw new Error(`No published releases found in ${UPSTREAM_REPO}`);
  }

  let presetsRelease: GitHubRelease | undefined;
  let binaryRelease: GitHubRelease | undefined;

  const trimmed = requestedVersion.trim();
  if (!trimmed || trimmed === 'latest') {
    presetsRelease = published.find((r) => findPresetsAsset(r));
    if (!presetsRelease) {
      throw new Error(`No release with a -presets.zip archive found in ${UPSTREAM_REPO}`);
    }
    if (findBinaryAsset(presetsRelease, arch)) {
      binaryRelease = presetsRelease;
    } else {
      const parentTag = `v${parentBinaryVersion(presetsRelease.tag_name)}`;
      binaryRelease =
        published.find((r) => r.tag_name === parentTag && findBinaryAsset(r, arch)) ??
        published.find((r) => findBinaryAsset(r, arch));
    }
  } else {
    const clean = stripVersionPrefix(trimmed);
    const wantedTag = `v${clean}`;
    presetsRelease = published.find((r) => r.tag_name === wantedTag);
    if (!presetsRelease) {
      throw new Error(`Release '${wantedTag}' not found in ${UPSTREAM_REPO}`);
    }
    if (findBinaryAsset(presetsRelease, arch)) {
      binaryRelease = presetsRelease;
    } else if (isPresetsOnlyVersion(clean)) {
      const parentTag = `v${parentBinaryVersion(clean)}`;
      binaryRelease = published.find((r) => r.tag_name === parentTag && findBinaryAsset(r, arch));
    }
  }

  if (!binaryRelease) {
    throw new Error(
      `No linux-${arch} binary release found for requested version '${requestedVersion}' in ${UPSTREAM_REPO}`,
    );
  }

  const binaryAsset = findBinaryAsset(binaryRelease, arch);
  const presetsAsset = findPresetsAsset(presetsRelease);
  if (!binaryAsset || !presetsAsset) {
    throw new Error(
      `Incomplete release assets for '${requestedVersion}' (binary: ${Boolean(binaryAsset)}, presets: ${Boolean(presetsAsset)})`,
    );
  }

  return {
    presetsVersion: stripVersionPrefix(presetsRelease.tag_name),
    binaryVersion: stripVersionPrefix(binaryRelease.tag_name),
    binaryAssetName: binaryAsset.name,
    binaryAssetUrl: binaryAsset.browser_download_url,
    presetsAssetName: presetsAsset.name,
    presetsAssetUrl: presetsAsset.browser_download_url,
  };
}

function githubHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'action-router-emulator',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

export async function fetchUpstreamReleases(
  requestedVersion: string,
  token: string,
): Promise<GitHubRelease[]> {
  const headers = githubHeaders(token);
  const listUrl = `https://api.github.com/repos/${UPSTREAM_REPO}/releases?per_page=30`;
  const resp = await fetch(listUrl, { headers });
  if (!resp.ok) {
    throw new Error(`GitHub API error (${resp.status}) fetching ${listUrl}: ${await resp.text()}`);
  }
  const releases = (await resp.json()) as GitHubRelease[];

  // If user requested an older pinned tag outside the 30 most recent releases, fetch it directly.
  const trimmed = requestedVersion.trim();
  if (trimmed && trimmed !== 'latest') {
    const clean = stripVersionPrefix(trimmed);
    const wantedTags = [
      `v${clean}`,
      ...(isPresetsOnlyVersion(clean) ? [`v${parentBinaryVersion(clean)}`] : []),
    ];
    for (const tag of wantedTags) {
      if (releases.some((r) => r.tag_name === tag)) continue;
      const tagResp = await fetch(
        `https://api.github.com/repos/${UPSTREAM_REPO}/releases/tags/${encodeURIComponent(tag)}`,
        { headers },
      );
      if (tagResp.ok) {
        releases.push((await tagResp.json()) as GitHubRelease);
      }
    }
  }

  return releases;
}

export async function downloadFile(url: string, destPath: string, token: string): Promise<void> {
  const headers: Record<string, string> = { 'User-Agent': 'action-router-emulator' };
  if (token && url.startsWith('https://github.com/')) {
    headers.Authorization = `Bearer ${token}`;
  }
  const resp = await fetch(url, { headers, redirect: 'follow' });
  if (!resp.ok || !resp.body) {
    throw new Error(`Failed to download ${url}: HTTP ${resp.status}`);
  }
  const fileStream = fs.createWriteStream(destPath);
  await finished(Readable.fromWeb(resp.body as never).pipe(fileStream));
}
