import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  findConsoleLog,
  isProcessAlive,
  probeSshBannerOnce,
  sleep,
  stripAnsi,
} from './runtime.ts';
import type { PortForward } from './types.ts';

export interface KeeneticBoardSpec {
  key: string;
  model: string;
  iniContent: string;
  extraQemuArgs: string[];
  flashMb: number;
  bbtBlocks: number;
  blockSize: number;
  uBootSize: number;
  uConfigSize: number;
  rfEepromSize: number;
  fipOffset?: number;
  fipSize?: number;
  firmwareSize: number;
  uStateOffset?: number;
  ubootBootCommands?: string[];
}

const KN_1910_INI = `[preset]
name=Keenetic Viva (KN-1910)
description=MT7621A, 5x1G MT7530 (WAN + 4 LAN), DDR3 128 MB, parallel NAND 128 MB, KeeneticOS
soc=mt7621
flash-type=parallel-nand
flash-id=c2f18095
ddr=ddr3
ram=128
ports=wan:lan1:lan2:lan3:lan4
usb-port=3
dump-dir=nand-kn1910
`;

const KN_3812_INI = `[preset]
name=Keenetic Sprinter (KN-3812)
description=MT7981B, 1G WAN built-in PHY + 3x1G LAN MT7531, DDR4 512 MB, SPI-NAND 256 MB (NMBM), KeeneticOS
gmac0=mt7531
ports=lan1:lan2:lan3:lan4:-
gmac1=gphy
gmac1-port=wan
flash-type=nand
flash-id=efaa22
ddr=ddr4
ram=512
usb-port=3
dump-dir=nand-kn3812
`;

// Example URLs:
//   keenetic-kn-1910 (MT7621 MIPS):
//     boot-url:     https://raw.githubusercontent.com/keenetic/keenetic-sdk/5.01/target/linux/mt7621/KN-1910/boot.bin
//     firmware-url: https://osvault.keenetic.net/KN-1910/5.02/KN-1910_stable_5.2.2_5.02.C.2.0-1.bin
//     entware:      https://bin.entware.net/mipselsf-k3.4/installer/mipsel-installer.tar.gz
//   keenetic-kn-3812 (MT7981 ARM64):
//     boot-url:     https://downloads.openwrt.org/releases/25.12.5/targets/mediatek/filogic/openwrt-25.12.5-mediatek-filogic-cudy_wr3000p-v1-ubootmod-preloader.bin
//     fip-url:      https://downloads.openwrt.org/releases/25.12.5/targets/mediatek/filogic/openwrt-25.12.5-mediatek-filogic-mediatek_mt7981-rfb-spim-nand-bl31-uboot.fip
//     firmware-url: https://osvault.keenetic.net/KN-3812/5.02/KN-3812_stable_5.2.2_5.02.C.2.0-1.bin
//     entware:      https://bin.entware.net/aarch64-k3.10/installer/aarch64-installer.tar.gz
export const KEENETIC_BOARDS: Record<string, KeeneticBoardSpec> = {
  'keenetic-kn-1910': {
    key: 'keenetic-kn-1910',
    model: 'KN-1910',
    iniContent: KN_1910_INI,
    // Linux 4.9-ndm-6 hangs bringing up VPE 3 (and RCU stalls with 2 VPEs) under QEMU MT ASE.
    extraQemuArgs: ['-smp', '1'],
    flashMb: 128,
    bbtBlocks: 4,
    blockSize: 0x20000,
    uBootSize: 0x080000,
    uConfigSize: 0x080000,
    rfEepromSize: 0x080000,
    firmwareSize: 0x1bc0000,
  },
  'keenetic-kn-3812': {
    key: 'keenetic-kn-3812',
    model: 'KN-3812',
    iniContent: KN_3812_INI,
    extraQemuArgs: [],
    flashMb: 256,
    bbtBlocks: 0,
    blockSize: 0x20000,
    uBootSize: 0x100000,
    uConfigSize: 0,
    rfEepromSize: 0,
    fipOffset: 0x3c0000,
    fipSize: 0x140000,
    firmwareSize: 0x3a00000,
    // DualImage U-State sits at (nmbm_usable_size / 2) = 0x0f000000 / 2.
    uStateOffset: 0x07800000,
    ubootBootCommands: [
      'mtd read spi-nand0 0x46000000 0x500000 0x200000',
      'bootm start 0x46000000',
      'bootm loados',
      'bootm fdt',
      'fdt resize 0x1000',
      'fdt set /chosen dualimage [01]',
      'fdt set /wbsys@18000000 status disabled',
      'fdt set /wed@15010000 status disabled',
      // shortcut: Router-Emulator v4.2 patch 0049 routes Keenetic PDMA_GRP_MSK(2) RX IRQ to pdma_irq[2] (0xbf) because FE_INT_GRP=0x21021030 != mainline; remove if upstream restores fe_irq[2] (0xc6).
      'fdt set /ethernet@15100000 interrupts <0 0xc4 4 0 0xc5 4 0 0xbf 4 0 0xc0 4>',
      'bootm prep',
      'bootm go',
    ],
  },
};

// Default test admin password (D0bRCr7ykCIBX9): KeeneticOS Opkg::Manager refuses weak/empty passwords.
export const KEENETIC_DEFAULT_ADMIN_MD5 = 'fcabb21960418659dbf837d1946e95cb';
export const KEENETIC_DEFAULT_ADMIN_NT = '1d1f71bbb92db4c619c538c41438cc4e';
export const ENTWARE_DEFAULT_PASSWORD = 'keenetic';
export const ENTWARE_SSH_GUEST_PORT = 222;
const ZNBG_FOOTER_SIZE = 60;
const DUALIMAGE_USTATE_HEADER = Buffer.from([0x55, 0x53, 0x54, 0x41, 0x01, 0x01, 0x01, 0x00]); // USTA v1 active=1 backup=1 fails=0

export function getKeeneticBoard(presetKey: string): KeeneticBoardSpec | undefined {
  return KEENETIC_BOARDS[presetKey];
}

export function resolveEntwareUrl(entwareInput: string): string | undefined {
  const val = entwareInput.trim();
  if (!val || val.toLowerCase() === 'false') return undefined;
  if (!/^https?:\/\//i.test(val)) {
    throw new Error(
      `Invalid 'entware' value '${val}': expected 'false' or a direct http(s):// installer .tar.gz URL (e.g. https://bin.entware.net/mipselsf-k3.4/installer/mipsel-installer.tar.gz)`,
    );
  }
  return val;
}

export function stripKeeneticFooter(firmware: Buffer): {
  payload: Buffer;
  footerInfo?: string;
} {
  if (
    firmware.length >= ZNBG_FOOTER_SIZE &&
    firmware.subarray(firmware.length - ZNBG_FOOTER_SIZE, firmware.length - ZNBG_FOOTER_SIZE + 4).toString('ascii') ===
      'ZNBG'
  ) {
    const labelBuf = firmware.subarray(
      firmware.length - ZNBG_FOOTER_SIZE + 8,
      firmware.length - 4,
    );
    const nul = labelBuf.indexOf(0);
    const footerInfo = (nul === -1 ? labelBuf : labelBuf.subarray(0, nul))
      .toString('ascii')
      .trim();
    return {
      payload: firmware.subarray(0, firmware.length - ZNBG_FOOTER_SIZE),
      footerInfo: footerInfo || undefined,
    };
  }
  return { payload: firmware };
}

export function buildKeeneticNandDir(
  board: KeeneticBoardSpec,
  bootBin: Buffer,
  firmwareBin: Buffer,
  outDir: string,
  fipBin?: Buffer,
): { footerInfo?: string } {
  const { payload: firmwarePayload, footerInfo } = stripKeeneticFooter(firmwareBin);

  if (bootBin.length > board.uBootSize) {
    throw new Error(
      `Bootloader (${bootBin.length} bytes) exceeds U-Boot partition size (${board.uBootSize} bytes)`,
    );
  }
  if (board.fipSize) {
    if (!fipBin || fipBin.length === 0) {
      throw new Error(`Board '${board.key}' requires a FIP binary`);
    }
    if (fipBin.length > board.fipSize) {
      throw new Error(
        `FIP image (${fipBin.length} bytes) exceeds FIP partition size (${board.fipSize} bytes)`,
      );
    }
  }
  if (firmwarePayload.length > board.firmwareSize) {
    throw new Error(
      `Firmware payload (${firmwarePayload.length} bytes) exceeds Firmware_1 partition size (${board.firmwareSize} bytes)`,
    );
  }

  // Leave the last bbtBlocks uncovered when needed so QEMU places a clean factory BBT.
  const totalUsable = board.flashMb * 1024 * 1024 - board.bbtBlocks * board.blockSize;

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const prefix = board.model.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const writePart = (name: string, size: number, data?: Buffer, dataOffset = 0) => {
    const buf = Buffer.alloc(size, 0xff);
    if (data && data.length > 0) {
      data.copy(buf, dataOffset);
    }
    fs.writeFileSync(path.join(outDir, name), buf);
  };

  if (board.fipSize && board.fipOffset !== undefined) {
    const gapSize = board.fipOffset - board.uBootSize;
    const fwOffset = board.fipOffset + board.fipSize;
    const restOffset = fwOffset + board.firmwareSize;
    const restSize = totalUsable - restOffset;
    if (gapSize < 0 || restSize <= 0) {
      throw new Error(`Invalid NAND layout for ${board.key}: usable size too small`);
    }

    writePart(`${prefix}.mtd0.bl2.bin`, board.uBootSize, bootBin);
    writePart(`${prefix}.mtd1.gap.bin`, gapSize);
    writePart(`${prefix}.mtd2.fip.bin`, board.fipSize, fipBin);
    writePart(`${prefix}.mtd3.firmware_1.bin`, board.firmwareSize, firmwarePayload);

    if (board.uStateOffset !== undefined) {
      const rel = board.uStateOffset - restOffset;
      if (rel < 0 || rel + DUALIMAGE_USTATE_HEADER.length > restSize) {
        throw new Error(`Invalid uStateOffset 0x${board.uStateOffset.toString(16)} for ${board.key}`);
      }
      writePart(`${prefix}.mtd4.rest.bin`, restSize, DUALIMAGE_USTATE_HEADER, rel);
    } else {
      writePart(`${prefix}.mtd4.rest.bin`, restSize);
    }
    return { footerInfo };
  }

  const fixedSum = board.uBootSize + board.uConfigSize + board.rfEepromSize + board.firmwareSize;
  const restSize = totalUsable - fixedSum;
  if (restSize <= 0) {
    throw new Error(`Invalid NAND layout for ${board.key}: usable size too small`);
  }

  writePart(`${prefix}.mtd0.u-boot.bin`, board.uBootSize, bootBin);
  writePart(`${prefix}.mtd1.u-config.bin`, board.uConfigSize);
  writePart(`${prefix}.mtd2.rf-eeprom.bin`, board.rfEepromSize);
  writePart(`${prefix}.mtd3.firmware_1.bin`, board.firmwareSize, firmwarePayload);
  writePart(`${prefix}.mtd4.rest.bin`, restSize);

  return { footerInfo };
}

export async function driveKeeneticUboot(
  consoleSock: string,
  commands: string[],
  timeoutMs: number,
  pid: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(consoleSock)) {
    if (!isProcessAlive(pid)) {
      throw new Error('Emulator exited before creating serial console socket for U-Boot');
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for serial console socket '${consoleSock}'`);
    }
    await sleep(100);
  }

  const sock = net.createConnection(consoleSock);
  let buf = '';
  let closed = false;
  let lastDataAt = Date.now();

  const waitConnected = new Promise<void>((resolve, reject) => {
    sock.once('connect', () => resolve());
    sock.once('error', reject);
  });
  sock.on('data', (chunk) => {
    buf += stripAnsi(chunk.toString('latin1'));
    lastDataAt = Date.now();
  });
  sock.on('close', () => {
    closed = true;
  });

  await waitConnected;

  const promptRx = /(?:^|\n)(?:MT7981>|=>)\s*$/;
  const waitForUbootPrompt = async (sinceLen: number, maxWaitMs: number, allowInterrupt: boolean) => {
    const stepDeadline = Math.min(deadline, Date.now() + maxWaitMs);
    let lastInterruptAt = 0;
    let nudged = false;
    while (Date.now() < stepDeadline) {
      if (!isProcessAlive(pid)) {
        throw new Error('Emulator exited while interacting with U-Boot');
      }
      if (closed) {
        throw new Error('Serial console socket closed unexpectedly during U-Boot boot');
      }
      const tail = buf.slice(sinceLen);
      if (promptRx.test(tail)) return;
      if (allowInterrupt && /Hit any key|autoboot/i.test(tail) && Date.now() - lastInterruptAt > 1000) {
        lastInterruptAt = Date.now();
        sock.write('\x03');
      } else if (allowInterrupt && !nudged && Date.now() - lastDataAt > 3000) {
        nudged = true;
        sock.write('\r');
      }
      await sleep(150);
    }
    throw new Error(
      `Timed out waiting for U-Boot prompt. Recent output:\n${buf.slice(-500).trim()}`,
    );
  };

  try {
    await waitForUbootPrompt(0, 45000, true);
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i]!;
      const before = buf.length;
      sock.write(`${cmd}\r`);
      if (i === commands.length - 1) {
        const goDeadline = Math.min(deadline, Date.now() + 15000);
        while (Date.now() < goDeadline && !closed) {
          if (/Starting kernel|Booting Linux/i.test(buf.slice(before))) break;
          await sleep(150);
        }
      } else {
        await waitForUbootPrompt(before, 20000, false);
      }
    }
  } finally {
    sock.destroy();
  }
}

export function ensureEntwarePortForward(forwards: PortForward[]): PortForward[] {
  if (forwards.some((f) => f.guestPort === ENTWARE_SSH_GUEST_PORT && f.protocol === 'tcp')) {
    return forwards;
  }
  const usedHostPorts = new Set(forwards.map((f) => f.hostPort));
  let hostPort = 8222;
  while (usedHostPorts.has(hostPort) && hostPort < 65535) {
    hostPort += 1;
  }
  return [...forwards, { hostPort, guestPort: ENTWARE_SSH_GUEST_PORT, protocol: 'tcp' }];
}

export function allocateFreeTcpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to allocate ephemeral TCP port'));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export async function runKeeneticCliCommands(
  consoleSock: string,
  commands: string[],
  timeoutMs = 60000,
): Promise<string> {
  const sock = net.createConnection(consoleSock);
  let buf = '';
  let closed = false;

  const waitConnected = new Promise<void>((resolve, reject) => {
    sock.once('connect', () => resolve());
    sock.once('error', reject);
  });
  sock.on('data', (chunk) => {
    buf += stripAnsi(chunk.toString('latin1'));
  });
  sock.on('close', () => {
    closed = true;
  });

  await waitConnected;
  const deadline = Date.now() + timeoutMs;

  const waitForPrompt = async (sinceLen: number, maxWaitMs: number): Promise<void> => {
    const stepDeadline = Math.min(deadline, Date.now() + maxWaitMs);
    while (Date.now() < stepDeadline) {
      if (closed) throw new Error('Serial console socket closed unexpectedly');
      const tail = buf.slice(sinceLen);
      // Match a fresh NDM CLI prompt without getting tripped up by wrapped long-line echoes ("(config)> ... ")
      // or asynchronous ndm log lines printed right after the prompt.
      if (/(?:^|\n)\(config[^)]*\)>(?: (?!\.\.\.)|$)/.test(tail)) return;
      await sleep(150);
    }
    throw new Error(
      `Timed out waiting for Keenetic CLI prompt. Recent output:\n${buf.slice(-500).trim()}`,
    );
  };

  try {
    // Wake the local-shell NDM CLI session on /dev/ttyS0.
    const startLen = buf.length;
    sock.write('\r');
    await waitForPrompt(startLen, 10000);

    for (const cmd of commands) {
      const before = buf.length;
      sock.write(`${cmd}\r`);
      await waitForPrompt(before, 20000);
    }
    return buf;
  } finally {
    sock.destroy();
  }
}

export async function waitForKeeneticWanIp(
  httpPort: number,
  timeoutMs: number,
  pid: number,
): Promise<string> {
  const url = `http://127.0.0.1:${httpPort}/rci/show/interface`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      throw new Error('KeeneticOS emulator exited while waiting for WAN DHCP lease');
    }
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (resp.ok) {
        const data = (await resp.json()) as Record<
          string,
          { address?: string; defaultgw?: boolean; link?: string }
        >;
        for (const iface of Object.values(data)) {
          if (iface && iface.defaultgw === true && iface.address) {
            return iface.address;
          }
        }
      }
    } catch {
      // Retry until WAN DHCP completes
    }
    await sleep(1000);
  }
  throw new Error('Timed out waiting for KeeneticOS WAN interface to obtain a DHCP address');
}

export async function waitForEntwareInstall(
  entwarePort: number,
  logDir: string,
  timeoutMs: number,
  pid: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      throw new Error('KeeneticOS emulator exited during Entware installation');
    }
    const logFile = findConsoleLog(logDir);
    if (logFile && fs.existsSync(logFile)) {
      const content = stripAnsi(fs.readFileSync(logFile, 'latin1'));
      const errMatch = content.match(/installer:\s*Critical error:[^\n]*/i);
      if (errMatch) {
        throw new Error(`Entware installer failed: ${errMatch[0]}`);
      }
      if (/Opkg::Manager:.*unable to download a file/i.test(content)) {
        throw new Error('Entware download failed (check WAN internet access and installer URL)');
      }
    }
    const banner = await probeSshBannerOnce(entwarePort, 2000);
    if (banner) return banner;
    await sleep(2000);
  }
  throw new Error(
    `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for Entware Dropbear SSH on 127.0.0.1:${entwarePort}`,
  );
}

export function runEntwarePasswordSshCommand(
  port: number,
  remoteCmd: string,
  password = ENTWARE_DEFAULT_PASSWORD,
): string {
  // Uses Python stdlib pty so no sshpass/expect host package is required.
  const py = [
    'import os, pty, select, sys, time',
    'port, pw, cmd = sys.argv[1], sys.argv[2], sys.argv[3]',
    'pid, fd = pty.fork()',
    'if pid == 0:',
    '  os.execvp("ssh", ["ssh", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "PreferredAuthentications=password", "-o", "PubkeyAuthentication=no", "-o", "ConnectTimeout=15", "-p", port, "root@127.0.0.1", cmd])',
    'buf, sent = b"", False',
    'deadline = time.time() + 90',
    'status = None',
    'while time.time() < deadline:',
    '  r, _, _ = select.select([fd], [], [], 0.5)',
    '  if r:',
    '    try:',
    '      chunk = os.read(fd, 4096)',
    '    except OSError:',
    '      break',
    '    if not chunk:',
    '      break',
    '    buf += chunk',
    '    if not sent and b"password:" in buf.lower():',
    '      os.write(fd, (pw + "\\n").encode())',
    '      sent = True',
    '  else:',
    '    wpid, st = os.waitpid(pid, os.WNOHANG)',
    '    if wpid != 0:',
    '      status = st',
    '      break',
    'os.close(fd)',
    'if status is None:',
    '  try:',
    '    _, status = os.waitpid(pid, 0)',
    '  except ChildProcessError:',
    '    status = 0',
    'text = buf.decode("latin1", "replace")',
    'sys.stdout.write(text)',
    'code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)',
    'sys.exit(code)',
  ].join('\n');

  return execFileSync('python3', ['-c', py, String(port), password, remoteCmd], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function injectEntwareSshKey(port: number, publicKey: string): void {
  const escaped = publicKey.replace(/'/g, `'\\''`);
  const cmd =
    `mkdir -p /opt/root/.ssh /opt/etc/dropbear && ` +
    `chmod 700 /opt/root/.ssh /opt/etc/dropbear && ` +
    `printf '%s\\n' '${escaped}' >> /opt/root/.ssh/authorized_keys && ` +
    `printf '%s\\n' '${escaped}' >> /opt/etc/dropbear/authorized_keys && ` +
    `chmod 600 /opt/root/.ssh/authorized_keys /opt/etc/dropbear/authorized_keys && ` +
    `sync`;
  runEntwarePasswordSshCommand(port, cmd);
}
