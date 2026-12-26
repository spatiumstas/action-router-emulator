import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getKeeneticBoard, KEENETIC_BOARDS } from './keenetic.ts';
import type { PortForward, PresetData } from './types.ts';

// Mirrors hw/arm/filogic/flash_chips.h as a
// fallback when qemu-patches/ is absent from the binary release tarball.
export const KNOWN_FLASH_CHIPS: Record<string, number> = {
  // SPI-NOR
  ef4018: 16,
  '204018': 16,
  c84018: 16,
  ef4019: 32,
  ef4020: 64,
  // SPI-NAND
  efaa21: 128,
  c8017f7f7f: 128,
  efaa22: 256,
  efaa23: 512,
  // MT7621 parallel NAND
  ecf1009540: 128,
  c2f18095: 128,
};

const DEFAULT_FLASH_MB: Record<string, number> = {
  nor: 16,
  nand: 128,
  'parallel-nand': 128,
};

export function parsePresetIni(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split('\n')) {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line || line.startsWith(';') || line.startsWith('#') || line.startsWith('[')) {
      continue;
    }
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key) {
      result[key] = val;
    }
  }
  return result;
}

export function hashPresetContent(content: string): string {
  return crypto.createHash('sha256').update(content.replace(/\r\n/g, '\n')).digest('hex').slice(0, 12);
}

export function resolvePresetFile(
  emulatorDir: string,
  presetInput: string,
  builtinOutDir?: string,
): PresetData {
  const candidates = [
    path.resolve(presetInput),
    path.join(emulatorDir, 'presets', `${presetInput}.ini`),
  ];

  let foundPath: string | undefined;
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      foundPath = candidate;
      break;
    }
  }

  const presetsDir = path.join(emulatorDir, 'presets');
  if (!foundPath && fs.existsSync(presetsDir)) {
    for (const file of fs.readdirSync(presetsDir)) {
      if (!file.endsWith('.ini')) continue;
      const fullPath = path.join(presetsDir, file);
      const parsed = parsePresetIni(fs.readFileSync(fullPath, 'utf8'));
      if (parsed.name === presetInput) {
        foundPath = fullPath;
        break;
      }
    }
  }

  if (!foundPath) {
    const builtin = getKeeneticBoard(presetInput);
    if (builtin) {
      const outDir = builtinOutDir ?? emulatorDir;
      fs.mkdirSync(outDir, { recursive: true });
      const filePath = path.join(outDir, `${builtin.key}.ini`);
      fs.writeFileSync(filePath, builtin.iniContent, 'utf8');
      const values = parsePresetIni(builtin.iniContent);
      return {
        filePath,
        key: builtin.key,
        name: values.name || builtin.key,
        contentHash: hashPresetContent(builtin.iniContent),
        values,
        extraQemuArgs: builtin.extraQemuArgs,
      };
    }

    const upstream = fs.existsSync(presetsDir)
      ? fs
          .readdirSync(presetsDir)
          .filter((f) => f.endsWith('.ini'))
          .map((f) => f.replace(/\.ini$/, ''))
      : [];
    const available = [...new Set([...upstream, ...Object.keys(KEENETIC_BOARDS)])].sort().join(', ') || '(none)';
    throw new Error(`Preset '${presetInput}' not found. Available presets: ${available}`);
  }

  const rawContent = fs.readFileSync(foundPath, 'utf8');
  const values = parsePresetIni(rawContent);
  const key = path.basename(foundPath, '.ini');
  const keenetic = getKeeneticBoard(key);
  return {
    filePath: foundPath,
    key,
    name: values.name || key,
    contentHash: hashPresetContent(rawContent),
    values,
    extraQemuArgs: keenetic?.extraQemuArgs,
  };
}

export function parseQemuChipHelp(helpOutput: string): Map<string, number> {
  const chips = new Map<string, number>();
  // Matches entries printed by flash_chip_list(): "ef4018 (16 MB)"
  const rx = /\b([0-9a-f]{6,10})\s*\((\d+)\s*MB\)/gi;
  for (const match of helpOutput.matchAll(rx)) {
    const id = match[1]?.toLowerCase();
    const mb = Number(match[2]);
    if (id && Number.isFinite(mb) && mb > 0) {
      chips.set(id, mb);
    }
  }
  return chips;
}

export function resolveFlashMb(
  flashType: string,
  flashId: string | undefined,
  explicitMb: string | undefined,
  discoveredChips?: Map<string, number>,
): number | undefined {
  if (flashType === 'emmc') return undefined;
  if (explicitMb) {
    const n = Number(explicitMb);
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error(`Invalid flash-mb value: '${explicitMb}'`);
    }
    return n;
  }
  if (flashId) {
    const normalized = flashId.toLowerCase();
    const mb = discoveredChips?.get(normalized) ?? KNOWN_FLASH_CHIPS[normalized];
    if (mb !== undefined) return mb;
    throw new Error(
      `Unknown ${flashType} flash-id '${flashId}'. Specify flash-mb explicitly in preset or machine-options.`,
    );
  }
  return DEFAULT_FLASH_MB[flashType] ?? 128;
}

export function buildPrepareNandArgs(
  preset: Record<string, string>,
  openwrtVersion: string,
  outDir: string,
  discoveredChips?: Map<string, number>,
): string[] {
  const profile = preset.openwrt;
  if (!profile) {
    throw new Error(
      `Preset '${preset.name || 'unknown'}' has no 'openwrt=' profile. Provide 'dump-dir' with pre-built or real router flash dumps instead.`,
    );
  }
  if (preset['openwrt-stock'] || preset['openwrt-local']) {
    throw new Error(
      `Preset '${preset.name || profile}' requires vendor bootloader or local build dumps (${
        preset['openwrt-stock'] ? 'openwrt-stock' : 'openwrt-local'
      }). Provide 'dump-dir' instead of automatic OpenWrt download.`,
    );
  }

  const args: string[] = [];
  const flashType = preset['flash-type'] || (preset['openwrt-emmc'] === '1' ? 'emmc' : 'nand');

  if (preset['flash-type']) args.push('--flash-type', preset['flash-type']);
  if (preset['flash-id']) args.push('--flash-id', preset['flash-id']);

  // Always pass --flash-mb / --flash2-mb for non-eMMC boards because the
  // binary release tarball does not ship qemu-patches/ for chip_mb() lookup.
  const primaryMb = resolveFlashMb(flashType, preset['flash-id'], preset['flash-mb'], discoveredChips);
  if (primaryMb !== undefined) {
    args.push('--flash-mb', String(primaryMb));
  }

  if (preset['flash2-id'] || preset['flash2-mb']) {
    if (preset['flash2-id']) args.push('--flash2-id', preset['flash2-id']);
    const secondaryType = flashType === 'nor' ? 'nand' : 'nor';
    const secondaryMb = resolveFlashMb(
      secondaryType,
      preset['flash2-id'],
      preset['flash2-mb'],
      discoveredChips,
    );
    if (secondaryMb !== undefined) {
      args.push('--flash2-mb', String(secondaryMb));
    }
  }

  if (preset['openwrt-no-bdinfo'] === '1') args.push('--no-bdinfo');
  if (preset.soc) args.push('--soc', preset.soc);
  if (preset['openwrt-emmc'] === '1') args.push('--emmc');
  if (preset['openwrt-emmc-layout']) args.push('--emmc-layout', preset['openwrt-emmc-layout']);
  if (preset['openwrt-uboot']) args.push('--uboot', preset['openwrt-uboot']);
  if (preset['openwrt-ubi-fip'] === '1') args.push('--ubi-fip');
  if (preset['openwrt-ubi-factory']) args.push('--ubi-factory', preset['openwrt-ubi-factory']);
  if (preset['openwrt-parts']) args.push('--parts', preset['openwrt-parts']);
  if (preset['openwrt-mtdparts']) args.push('--mtdparts', preset['openwrt-mtdparts']);
  if (preset['openwrt-nor-nand']) args.push('--nor-nand', preset['openwrt-nor-nand']);

  const effectiveVersion = openwrtVersion.trim() || preset['openwrt-version'] || '25.12.5';
  args.push(profile, effectiveVersion, outDir);
  return args;
}

export function parseLanForwards(raw: string): PortForward[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const entries = trimmed.split(/[,;\s]+/).filter(Boolean);
  return entries.map((entry) => {
    const slashIdx = entry.indexOf('/');
    let portSpec = entry;
    let protocol: 'tcp' | 'udp' = 'tcp';
    if (slashIdx !== -1) {
      portSpec = entry.slice(0, slashIdx);
      const rawProto = entry.slice(slashIdx + 1).toLowerCase();
      if (rawProto !== 'tcp' && rawProto !== 'udp') {
        throw new Error(
          `Invalid protocol in lan-forwards entry '${entry}': expected 'tcp' or 'udp'`,
        );
      }
      protocol = rawProto;
    }
    const parts = portSpec.split(':');
    if (parts.length !== 2) {
      throw new Error(
        `Invalid lan-forwards entry '${entry}': expected 'hostPort:guestPort[/tcp|/udp]'`,
      );
    }
    const hostPort = Number(parts[0]);
    const guestPort = Number(parts[1]);
    if (
      !Number.isInteger(hostPort) ||
      !Number.isInteger(guestPort) ||
      hostPort < 1 ||
      hostPort > 65535 ||
      guestPort < 1 ||
      guestPort > 65535
    ) {
      throw new Error(`Invalid port range in lan-forwards entry '${entry}'`);
    }
    return { hostPort, guestPort, protocol };
  });
}

export function formatLanForwardsForOverride(forwards: PortForward[]): string {
  // emulator.sh splits -o on commas and creates TCP hostfwd entries from lan-forwards.
  return forwards
    .filter((f) => f.protocol === 'tcp')
    .map((f) => `${f.hostPort}:${f.guestPort}`)
    .join(';');
}

export function buildLanExtra(
  forwards: PortForward[],
  lanIp: string,
  userLanExtra: string,
): string {
  const udpForwards = forwards.filter((f) => f.protocol === 'udp');
  if (udpForwards.length === 0) return userLanExtra;

  const parts: string[] = [];
  // libslirp drops guest UDP replies when restrict=on (set by emulator.sh), even for hostfwd=udp.
  if (!/(^|,)restrict=/.test(userLanExtra)) {
    parts.push('restrict=off');
  }
  for (const f of udpForwards) {
    parts.push(`hostfwd=udp:127.0.0.1:${f.hostPort}-${lanIp}:${f.guestPort}`);
  }
  const generated = `,${parts.join(',')}`;
  if (!userLanExtra) return generated;
  return userLanExtra.startsWith(',')
    ? `${generated}${userLanExtra}`
    : `${generated},${userLanExtra}`;
}

export function findHostPort(
  forwards: PortForward[],
  guestPort: number,
  protocol: 'tcp' | 'udp' = 'tcp',
): number | undefined {
  return forwards.find((f) => f.guestPort === guestPort && f.protocol === protocol)?.hostPort;
}

export function computeLanPortFixup(
  preset: Record<string, string>,
  machineOptions: string,
): string | undefined {
  // emulator.sh -l user always creates netdev id=lan1. Presets such as
  // openwrt-one wire their single LAN port as "lan" instead of "lan1".
  if ((preset.ports || '').split(':').includes('lan1')) return undefined;
  for (const key of ['gmac0-port', 'gmac1-port'] as const) {
    if (preset[key] === 'lan' && !machineOptions.includes(`${key}=`)) {
      return `${key}=lan1`;
    }
  }
  return undefined;
}
