import * as cache from '@actions/cache';
import * as core from '@actions/core';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildLanExtra,
  buildPrepareNandArgs,
  computeLanPortFixup,
  findHostPort,
  formatLanForwardsForOverride,
  parseLanForwards,
  parseQemuChipHelp,
  resolvePresetFile,
} from './preset.ts';
import {
  downloadFile,
  fetchUpstreamReleases,
  normalizeLinuxArch,
  planReleaseDownloads,
} from './release.ts';
import {
  findConsoleLog,
  isProcessAlive,
  runSerialConsoleCommand,
  sleep,
  waitForConsolePattern,
  waitForHttp,
  waitForSshBanner,
  waitForTcpPort,
} from './runtime.ts';
import { STATE, type PresetData } from './types.ts';

function runSync(cmd: string, args: string[], opts?: { cwd?: string; quiet?: boolean }): string {
  const out = execFileSync(cmd, args, {
    cwd: opts?.cwd,
    encoding: 'utf8',
    stdio: opts?.quiet ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'inherit'],
  });
  return out;
}

function hasCommand(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function ensureHostPackages(packages: string[]): void {
  const toInstall: string[] = [];
  const checkCmd: Record<string, string> = {
    'mtd-utils': 'ubinize',
    gdisk: 'sgdisk',
    unzip: 'unzip',
    wget: 'wget',
    python3: 'python3',
  };
  for (const pkg of packages) {
    const bin = checkCmd[pkg] ?? pkg;
    if (!hasCommand(bin)) toInstall.push(pkg);
  }
  if (toInstall.length === 0) return;

  core.info(`Installing missing host packages: ${toInstall.join(', ')}`);
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const runApt = (args: string[]) =>
    isRoot
      ? execFileSync('apt-get', args, { stdio: 'inherit' })
      : execFileSync('sudo', ['apt-get', ...args], { stdio: 'inherit' });
  runApt(['update', '-qq']);
  runApt(['install', '-y', '-qq', ...toInstall]);
}

async function ensureEmulatorInstalled(
  requestedVersion: string,
  token: string,
  useCache: boolean,
): Promise<{
  emulatorDir: string;
  binaryVersion: string;
  presetsVersion: string;
  arch: string;
}> {
  const arch = normalizeLinuxArch(process.arch);
  const releases = await fetchUpstreamReleases(requestedVersion, token);
  const plan = planReleaseDownloads(releases, requestedVersion, arch);

  core.info(
    `Resolved router-emulator: binary v${plan.binaryVersion} (${arch}), presets v${plan.presetsVersion}`,
  );

  const baseRoot = path.join(
    process.env.RUNNER_TEMP || os.tmpdir(),
    'router-emulator-pkg',
    `b${plan.binaryVersion}-p${plan.presetsVersion}-${arch}`,
  );
  const emulatorDir = path.join(baseRoot, 'Router-Emulator');
  const cacheKey = `router-emulator-pkg-v1-${plan.binaryVersion}-${plan.presetsVersion}-${arch}`;

  if (useCache) {
    try {
      const hit = await cache.restoreCache([baseRoot], cacheKey);
      if (hit && fs.existsSync(path.join(emulatorDir, 'emulator.sh'))) {
        core.info(`Restored router-emulator from cache (${cacheKey})`);
        return {
          emulatorDir,
          binaryVersion: plan.binaryVersion,
          presetsVersion: plan.presetsVersion,
          arch,
        };
      }
    } catch (err) {
      core.warning(`Failed to restore emulator cache: ${(err as Error).message}`);
    }
  }

  ensureHostPackages(['unzip']);
  fs.rmSync(baseRoot, { recursive: true, force: true });
  fs.mkdirSync(baseRoot, { recursive: true });

  const binaryTar = path.join(baseRoot, plan.binaryAssetName);
  const presetsZip = path.join(baseRoot, plan.presetsAssetName);

  core.info(`Downloading ${plan.binaryAssetName}...`);
  await downloadFile(plan.binaryAssetUrl, binaryTar, token);
  core.info(`Downloading ${plan.presetsAssetName}...`);
  await downloadFile(plan.presetsAssetUrl, presetsZip, token);

  runSync('tar', ['-C', baseRoot, '-xzf', binaryTar]);
  runSync('unzip', ['-qo', presetsZip, '-d', baseRoot]);
  fs.rmSync(binaryTar, { force: true });
  fs.rmSync(presetsZip, { force: true });

  if (!fs.existsSync(path.join(emulatorDir, 'emulator.sh'))) {
    throw new Error(`Expected emulator.sh in ${emulatorDir} after extraction`);
  }

  if (useCache) {
    try {
      const cacheId = await cache.saveCache([baseRoot], cacheKey);
      if (cacheId !== -1) {
        core.info(`Saved router-emulator to cache (${cacheKey})`);
      }
    } catch (err) {
      core.warning(`Failed to save emulator cache: ${(err as Error).message}`);
    }
  }

  return {
    emulatorDir,
    binaryVersion: plan.binaryVersion,
    presetsVersion: plan.presetsVersion,
    arch,
  };
}

function discoverQemuFlashChips(emulatorDir: string, soc: string): Map<string, number> {
  const isMips = soc === 'mt7621';
  const binName = isMips ? 'qemu-system-mipsel' : 'qemu-system-aarch64';
  const binPath = path.join(emulatorDir, 'qemu', binName);
  const ldso = path.join(emulatorDir, 'qemu', 'lib', 'ld-linux-aarch64.so.1');
  const machine = `${soc}-router,help`;
  try {
    const out = fs.existsSync(ldso)
      ? runSync(ldso, ['--library-path', path.join(emulatorDir, 'qemu', 'lib'), binPath, '-M', machine], {
          quiet: true,
        })
      : runSync(binPath, ['-M', machine], { quiet: true });
    return parseQemuChipHelp(out);
  } catch {
    return new Map();
  }
}

async function prepareFlashDir(
  emulatorDir: string,
  preset: PresetData,
  openwrtVersion: string,
  dumpDirInput: string,
  runDir: string,
  binaryVersion: string,
  arch: string,
  useCache: boolean,
): Promise<string> {
  const activeFlashDir = path.join(runDir, 'flash');

  if (dumpDirInput) {
    const resolved = path.resolve(dumpDirInput);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`dump-dir '${dumpDirInput}' does not exist or is not a directory`);
    }
    core.info(`Copying flash dump from ${resolved} to ${activeFlashDir}`);
    fs.cpSync(resolved, activeFlashDir, { recursive: true });
    return activeFlashDir;
  }

  const effectiveOpenwrt = openwrtVersion.trim() || preset.values['openwrt-version'] || '25.12.5';
  const daySuffix =
    effectiveOpenwrt === 'snapshot' ? `-${new Date().toISOString().slice(0, 10)}` : '';
  const flashCacheKey = `router-emu-flash-v1-${preset.key}-${preset.contentHash}-${effectiveOpenwrt}${daySuffix}-b${binaryVersion}-${arch}`;
  const cachedFlashDir = path.join(
    process.env.RUNNER_TEMP || os.tmpdir(),
    'router-emulator-flash',
    `${preset.key}-${effectiveOpenwrt}`,
  );

  if (useCache) {
    try {
      const hit = await cache.restoreCache([cachedFlashDir], flashCacheKey);
      if (hit && fs.existsSync(cachedFlashDir) && fs.readdirSync(cachedFlashDir).length > 0) {
        core.info(`Restored prepared OpenWrt flash from cache (${flashCacheKey})`);
        fs.cpSync(cachedFlashDir, activeFlashDir, { recursive: true });
        return activeFlashDir;
      }
    } catch (err) {
      core.warning(`Failed to restore flash cache: ${(err as Error).message}`);
    }
  }

  const neededPkgs = ['wget', 'python3'];
  const flashType = preset.values['flash-type'] || (preset.values['openwrt-emmc'] === '1' ? 'emmc' : 'nand');
  if (flashType === 'emmc' || preset.values['openwrt-emmc'] === '1') {
    neededPkgs.push('gdisk');
  } else if (flashType !== 'nor' || Boolean(preset.values['flash2-id'])) {
    neededPkgs.push('mtd-utils');
  }
  ensureHostPackages(neededPkgs);

  const soc = preset.values.soc || 'mt7981';
  const discoveredChips = discoverQemuFlashChips(emulatorDir, soc);
  fs.rmSync(cachedFlashDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(cachedFlashDir), { recursive: true });

  const prepareArgs = buildPrepareNandArgs(
    preset.values,
    effectiveOpenwrt,
    cachedFlashDir,
    discoveredChips,
  );
  core.info(`Preparing OpenWrt ${effectiveOpenwrt} flash for preset '${preset.key}'...`);
  execFileSync('bash', [path.join(emulatorDir, 'tools', 'prepare-nand.sh'), ...prepareArgs], {
    cwd: emulatorDir,
    stdio: 'inherit',
  });

  if (useCache) {
    try {
      const cacheId = await cache.saveCache([cachedFlashDir], flashCacheKey);
      if (cacheId !== -1) {
        core.info(`Saved prepared OpenWrt flash to cache (${flashCacheKey})`);
      }
    } catch (err) {
      core.warning(`Failed to save flash cache: ${(err as Error).message}`);
    }
  }

  // Always copy to an ephemeral run directory because QEMU writes state back to the flash files.
  fs.cpSync(cachedFlashDir, activeFlashDir, { recursive: true });
  return activeFlashDir;
}

function generateEphemeralSshKey(runDir: string): { privateKeyPath: string; publicKey: string } {
  const privateKeyPath = path.join(runDir, 'id_ed25519');
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'action-router-emulator', '-f', privateKeyPath], {
    stdio: 'pipe',
  });
  fs.chmodSync(privateKeyPath, 0o600);
  const publicKey = fs.readFileSync(`${privateKeyPath}.pub`, 'utf8').trim();
  return { privateKeyPath, publicKey };
}

async function waitForOpenWrtOverlay(consoleSock: string, timeoutMs: number): Promise<void> {
  // On first boot of SquashFS boards (especially SPI-NOR JFFS2), dropbear can start
  // before mount_root finishes formatting and pivoting / onto overlayfs:/overlay.
  const cmd =
    "if grep -q ' /rom ' /proc/mounts; then " +
    "i=0; while [ $i -lt 60 ] && ! grep -q '^overlayfs:/overlay / ' /proc/mounts; do sleep 1; i=$((i+1)); done; " +
    'fi; true';
  await runSerialConsoleCommand(consoleSock, cmd, '__ACTION_OVERLAY_READY__', Math.min(timeoutMs, 65000));
}

async function injectSshKey(consoleSock: string, publicKey: string): Promise<void> {
  // Single-quote escape for POSIX sh on OpenWrt busybox ash
  const escaped = publicKey.replace(/'/g, `'\\''`);
  const cmd =
    `mkdir -p /etc/dropbear && chmod 700 /etc/dropbear && ` +
    `printf '%s\\n' '${escaped}' >> /etc/dropbear/authorized_keys && ` +
    `chmod 600 /etc/dropbear/authorized_keys`;
  await runSerialConsoleCommand(consoleSock, cmd, '__ACTION_SSH_READY__', 30000);
}

async function run(): Promise<void> {
  if (process.platform !== 'linux') {
    throw new Error(
      `action-router-emulator currently supports Linux runners (x86_64 and arm64) only; current platform is '${process.platform}'.`,
    );
  }

  const presetInput = core.getInput('preset') || 'cudy-wr3000p-v1';
  const emulatorVersion = core.getInput('emulator-version') || 'latest';
  const openwrtVersion = core.getInput('openwrt-version') || '25.12.5';
  const dumpDirInput = core.getInput('dump-dir').trim();
  const wanMode = core.getInput('wan-mode') || 'offline';
  const lanMode = core.getInput('lan-mode') || 'user';
  const lanIpOverride = core.getInput('lan-ip').trim();
  const lanForwardsRaw = core.getInput('lan-forwards') || '8080:80,8443:443,8022:22';
  const machineOptions = core.getInput('machine-options').trim();
  const usbDirInput = core.getInput('usb-dir').trim();
  const wanExtra = core.getInput('wan-extra');
  const lanExtra = core.getInput('lan-extra');
  const waitFor = (core.getInput('wait-for') || 'openwrt').trim();
  const bootTimeoutSec = Number(core.getInput('boot-timeout') || '480');
  const setupSsh = core.getBooleanInput('setup-ssh');
  const sshPublicKeyInput = core.getInput('ssh-public-key').trim();
  const useCache = core.getBooleanInput('cache');
  const token = core.getInput('token').trim();

  if (!['offline', 'user', 'none'].includes(wanMode)) {
    throw new Error(`Invalid wan-mode '${wanMode}': expected offline, user, or none`);
  }
  if (!['user', 'none'].includes(lanMode)) {
    throw new Error(`Invalid lan-mode '${lanMode}': expected user or none`);
  }
  if (!Number.isFinite(bootTimeoutSec) || bootTimeoutSec <= 0) {
    throw new Error(`Invalid boot-timeout '${bootTimeoutSec}': expected positive number of seconds`);
  }

  const forwards = lanMode === 'user' ? parseLanForwards(lanForwardsRaw) : [];

  const { emulatorDir, binaryVersion, arch } = await ensureEmulatorInstalled(
    emulatorVersion,
    token,
    useCache,
  );
  const preset = resolvePresetFile(emulatorDir, presetInput);
  core.info(`Using preset '${preset.key}' (${preset.name})`);

  // Keep socket paths under /tmp with a short unique name to stay well below
  // Linux's 108-byte UNIX_PATH_MAX limit regardless of repository path length.
  const runId = crypto.randomBytes(4).toString('hex');
  const runDir = path.join('/tmp', `remu-${runId}`);
  const logDir = path.join(runDir, 'logs');
  fs.mkdirSync(logDir, { recursive: true });

  const consoleSock = path.join(runDir, 'con.sock');
  const monitorSock = path.join(runDir, 'mon.sock');
  const launcherLog = path.join(runDir, 'launcher.log');

  const activeFlashDir = await prepareFlashDir(
    emulatorDir,
    preset,
    openwrtVersion,
    dumpDirInput,
    runDir,
    binaryVersion,
    arch,
    useCache,
  );

  const effectiveLanIp = lanIpOverride || preset.values['lan-ip'] || '192.168.1.1';
  const effectiveLanExtra =
    lanMode === 'user' ? buildLanExtra(forwards, effectiveLanIp, lanExtra) : lanExtra;
  const overrides: string[] = [];
  if (lanIpOverride) overrides.push(`lan-ip=${lanIpOverride}`);
  if (lanMode === 'user' && forwards.length > 0) {
    overrides.push(`lan-forwards=${formatLanForwardsForOverride(forwards)}`);
  }
  if (lanMode === 'user') {
    const fixup = computeLanPortFixup(preset.values, machineOptions);
    if (fixup) overrides.push(fixup);
  }
  if (machineOptions) overrides.push(machineOptions);

  const emuArgs: string[] = [
    path.join(emulatorDir, 'emulator.sh'),
    '-P',
    preset.filePath,
    '-n',
    activeFlashDir,
    '-w',
    wanMode,
    '-l',
    lanMode,
    '-u',
    usbDirInput ? path.resolve(usbDirInput) : 'none',
    '-S',
    consoleSock,
    '-m',
    monitorSock,
    '-L',
    logDir,
  ];
  if (overrides.length > 0) {
    emuArgs.push('-o', overrides.join(','));
  }

  core.info(`Starting emulator: bash ${emuArgs.join(' ')}`);
  const launcherFd = fs.openSync(launcherLog, 'a');
  const child = spawn('bash', emuArgs, {
    cwd: emulatorDir,
    detached: true,
    stdio: ['ignore', launcherFd, launcherFd],
    env: {
      ...process.env,
      ...(wanExtra ? { WAN_EXTRA: wanExtra } : {}),
      ...(effectiveLanExtra ? { LAN_EXTRA: effectiveLanExtra } : {}),
    },
  });
  fs.closeSync(launcherFd);
  child.unref();

  if (!child.pid) {
    throw new Error('Failed to start emulator process (no PID returned)');
  }
  const pid = child.pid;

  // Save cleanup state immediately so post.ts always tears down the emulator on failure.
  core.saveState(STATE.PID, String(pid));
  core.saveState(STATE.MONITOR_SOCK, monitorSock);
  core.saveState(STATE.LAUNCHER_LOG, launcherLog);
  core.saveState(STATE.RUN_DIR, runDir);

  const timeoutMs = bootTimeoutSec * 1000;
  const startedAt = Date.now();
  const remainingMs = () => Math.max(1000, timeoutMs - (Date.now() - startedAt));

  const httpPort = findHostPort(forwards, 80);
  const httpsPort = findHostPort(forwards, 443);
  const sshPort = findHostPort(forwards, 22);
  let generatedKeyPath = '';

  if (waitFor === 'openwrt') {
    core.info('Waiting for OpenWrt console prompt...');
    await waitForConsolePattern(logDir, launcherLog, /Please press Enter/i, remainingMs(), pid);
    core.info(`OpenWrt console reached in ${Math.round((Date.now() - startedAt) / 1000)}s`);

    if (lanMode === 'user' && sshPort) {
      core.info(`Waiting for OpenWrt SSH (dropbear) on 127.0.0.1:${sshPort}...`);
      const banner = await waitForSshBanner(sshPort, remainingMs(), pid, logDir, launcherLog);
      core.info(`SSH ready (${banner}) in ${Math.round((Date.now() - startedAt) / 1000)}s`);
    }

    core.info('Waiting for OpenWrt root overlay to finish mounting...');
    await waitForOpenWrtOverlay(consoleSock, remainingMs());

    if (setupSsh && (lanMode === 'user' || sshPublicKeyInput)) {
      let pubKey = sshPublicKeyInput;
      if (!pubKey) {
        const gen = generateEphemeralSshKey(runDir);
        generatedKeyPath = gen.privateKeyPath;
        pubKey = gen.publicKey;
      }
      core.info('Injecting SSH public key via serial console...');
      await injectSshKey(consoleSock, pubKey);
      core.info('SSH key installed in /etc/dropbear/authorized_keys');
    }
  } else if (waitFor.startsWith('console:')) {
    const rawPattern = waitFor.slice('console:'.length);
    if (!rawPattern) throw new Error("wait-for 'console:' requires a regex pattern");
    core.info(`Waiting for console pattern /${rawPattern}/...`);
    await waitForConsolePattern(logDir, launcherLog, new RegExp(rawPattern), remainingMs(), pid);
    if (setupSsh && sshPublicKeyInput) {
      await injectSshKey(consoleSock, sshPublicKeyInput);
    }
  } else if (waitFor.startsWith('http:')) {
    const urlPath = waitFor.slice('http:'.length) || '/';
    if (!httpPort) {
      throw new Error("wait-for 'http:' requires a port forward to guest port 80 in lan-forwards");
    }
    core.info(`Waiting for HTTP 127.0.0.1:${httpPort}${urlPath}...`);
    const status = await waitForHttp(httpPort, urlPath, remainingMs(), pid, logDir, launcherLog);
    core.info(`HTTP ready (status ${status}) in ${Math.round((Date.now() - startedAt) / 1000)}s`);
  } else if (waitFor.startsWith('tcp:')) {
    const port = Number(waitFor.slice('tcp:'.length));
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid port in wait-for '${waitFor}'`);
    }
    core.info(`Waiting for guest TCP port 127.0.0.1:${port}...`);
    await waitForTcpPort(port, remainingMs(), pid, logDir, launcherLog);
  } else if (waitFor === 'none') {
    await sleep(1500);
    if (!isProcessAlive(pid)) {
      throw new Error('Emulator exited immediately after launch; check launcher log');
    }
  } else {
    throw new Error(
      `Invalid wait-for '${waitFor}': expected openwrt, console:<regex>, http:<path>, tcp:<port>, or none`,
    );
  }

  const consoleLog = findConsoleLog(logDir) ?? '';
  if (consoleLog) {
    core.saveState(STATE.CONSOLE_LOG, consoleLog);
  }

  if (httpPort) core.setOutput('http-port', String(httpPort));
  if (httpsPort) core.setOutput('https-port', String(httpsPort));
  if (sshPort) core.setOutput('ssh-port', String(sshPort));
  if (generatedKeyPath) core.setOutput('ssh-key', generatedKeyPath);
  core.setOutput('lan-ip', effectiveLanIp);
  core.setOutput('console-sock', consoleSock);
  core.setOutput('monitor-sock', monitorSock);
  core.setOutput('console-log', consoleLog);
  core.setOutput('emulator-dir', emulatorDir);
  core.setOutput('pid', String(pid));

  core.info(`Router '${preset.name}' is ready (PID ${pid}, console log: ${consoleLog || 'n/a'}).`);
}

run().catch((err) => {
  core.setFailed(err instanceof Error ? err.message : String(err));
});
