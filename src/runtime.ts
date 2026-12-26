import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '');
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function tailFile(filePath: string, maxBytes = 4096): string {
  if (!filePath || !fs.existsSync(filePath)) return '';
  const stat = fs.statSync(filePath);
  const start = Math.max(0, stat.size - maxBytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return stripAnsi(buf.toString('latin1'));
  } finally {
    fs.closeSync(fd);
  }
}

export function findConsoleLog(logDir: string): string | undefined {
  if (!fs.existsSync(logDir)) return undefined;
  const match = fs
    .readdirSync(logDir)
    .filter((f) => f.startsWith('console_') && f.endsWith('.log'))
    .sort()
    .at(-1);
  return match ? path.join(logDir, match) : undefined;
}

function buildCrashMessage(prefix: string, logDir: string, launcherLog: string): string {
  const consoleLog = findConsoleLog(logDir);
  const parts = [prefix];
  const launcherTail = tailFile(launcherLog, 2048).trim();
  if (launcherTail) parts.push(`--- launcher log ---\n${launcherTail}`);
  const consoleTail = consoleLog ? tailFile(consoleLog, 2048).trim() : '';
  if (consoleTail) parts.push(`--- console log ---\n${consoleTail}`);
  return parts.join('\n');
}

export async function waitForConsolePattern(
  logDir: string,
  launcherLog: string,
  pattern: RegExp,
  timeoutMs: number,
  pid: number,
): Promise<{ logFile: string; match: RegExpExecArray }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const logFile = findConsoleLog(logDir);
    if (logFile && fs.existsSync(logFile)) {
      const content = stripAnsi(fs.readFileSync(logFile, 'latin1'));
      const match = pattern.exec(content);
      if (match) {
        return { logFile, match };
      }
    }
    if (!isProcessAlive(pid)) {
      throw new Error(
        buildCrashMessage(
          `Emulator exited before matching console pattern /${pattern.source}/`,
          logDir,
          launcherLog,
        ),
      );
    }
    await sleep(500);
  }
  throw new Error(
    buildCrashMessage(
      `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for console pattern /${pattern.source}/`,
      logDir,
      launcherLog,
    ),
  );
}

export function probeSshBannerOnce(
  port: number,
  attemptTimeoutMs: number,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let data = '';
    let settled = false;
    const done = (val: string | undefined) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(val);
    };
    sock.setTimeout(attemptTimeoutMs, () => done(undefined));
    sock.on('data', (chunk) => {
      data += chunk.toString('latin1');
      if (data.includes('\n') || data.length > 128) {
        const line = data.split(/\r?\n/, 1)[0]?.trim() ?? '';
        done(line.startsWith('SSH-') ? line : undefined);
      }
    });
    sock.on('error', () => done(undefined));
    sock.on('close', () => {
      const line = data.split(/\r?\n/, 1)[0]?.trim() ?? '';
      done(line.startsWith('SSH-') ? line : undefined);
    });
  });
}

export async function waitForSshBanner(
  port: number,
  timeoutMs: number,
  pid: number,
  logDir: string,
  launcherLog: string,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      throw new Error(
        buildCrashMessage(`Emulator exited while waiting for SSH on port ${port}`, logDir, launcherLog),
      );
    }
    const banner = await probeSshBannerOnce(port, 3000);
    if (banner) return banner;
    await sleep(1000);
  }
  throw new Error(
    buildCrashMessage(
      `Timed out waiting for SSH banner on 127.0.0.1:${port}`,
      logDir,
      launcherLog,
    ),
  );
}

export function isHttpReadyStatus(status: number): boolean {
  // Accept 2xx/3xx plus 401/403 (LuCI returns 403 on its login page); reject 404/5xx.
  return (status >= 200 && status < 400) || status === 401 || status === 403;
}

export async function waitForHttp(
  port: number,
  urlPath: string,
  timeoutMs: number,
  pid: number,
  logDir: string,
  launcherLog: string,
): Promise<number> {
  const normalizedPath = urlPath.startsWith('/') ? urlPath : `/${urlPath}`;
  const url = `http://127.0.0.1:${port}${normalizedPath}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      throw new Error(
        buildCrashMessage(`Emulator exited while waiting for HTTP ${url}`, logDir, launcherLog),
      );
    }
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (isHttpReadyStatus(resp.status)) {
        return resp.status;
      }
    } catch {
      // Guest not listening yet (libslirp resets connection)
    }
    await sleep(1500);
  }
  throw new Error(buildCrashMessage(`Timed out waiting for HTTP ${url}`, logDir, launcherLog));
}

function probeGuestTcpOnce(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    let holdTimer: NodeJS.Timeout | undefined;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (holdTimer) clearTimeout(holdTimer);
      sock.destroy();
      resolve(ok);
    };
    sock.on('connect', () => {
      // Under QEMU libslirp hostfwd, the host socket accepts immediately and
      // sends FIN/RST if the guest refuses the connection; staying open 400ms
      // confirms the guest service accepted it.
      holdTimer = setTimeout(() => done(true), 400);
    });
    sock.on('data', () => done(true));
    sock.on('error', () => done(false));
    sock.on('close', () => done(false));
  });
}

export async function waitForTcpPort(
  port: number,
  timeoutMs: number,
  pid: number,
  logDir: string,
  launcherLog: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      throw new Error(
        buildCrashMessage(`Emulator exited while waiting for TCP port ${port}`, logDir, launcherLog),
      );
    }
    if (await probeGuestTcpOnce(port)) return;
    await sleep(1000);
  }
  throw new Error(
    buildCrashMessage(`Timed out waiting for TCP port 127.0.0.1:${port}`, logDir, launcherLog),
  );
}

export function runSerialConsoleCommand(
  consoleSock: string,
  command: string,
  marker: string,
  timeoutMs = 30000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(consoleSock);
    let buf = '';
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(
      () => finish(new Error(`Timed out waiting for serial console marker '${marker}'`)),
      timeoutMs,
    );

    sock.on('connect', () => {
      // Activate OpenWrt console prompt ("Please press Enter..."), then run command.
      sock.write('\r');
      setTimeout(() => {
        if (!settled) {
          sock.write(`${command} && echo ${marker}\r`);
        }
      }, 400);
    });
    sock.on('data', (chunk) => {
      buf += stripAnsi(chunk.toString('latin1'));
      // Require marker on its own line so the echoed command text does not match prematurely.
      if (new RegExp(`(^|\\n)${marker}(\\n|$)`).test(buf)) {
        finish();
      }
    });
    sock.on('error', (err) => finish(err));
  });
}

export function sendMonitorQuit(monitorSock: string, timeoutMs = 5000): Promise<boolean> {
  if (!monitorSock || !fs.existsSync(monitorSock)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const sock = net.createConnection(monitorSock);
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    sock.on('connect', () => {
      sock.write('quit\n', () => {
        setTimeout(() => done(true), 200);
      });
    });
    sock.on('error', () => done(false));
  });
}
