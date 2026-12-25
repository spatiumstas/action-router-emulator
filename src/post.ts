import * as core from '@actions/core';
import fs from 'node:fs';
import path from 'node:path';
import { findConsoleLog, isProcessAlive, sendMonitorQuit, sleep, tailFile } from './runtime.ts';
import { STATE } from './types.ts';

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(250);
  }
  return !isProcessAlive(pid);
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already exited
    }
  }
}

async function run(): Promise<void> {
  const pidRaw = core.getState(STATE.PID);
  if (!pidRaw) return;

  const pid = Number(pidRaw);
  const monitorSock = core.getState(STATE.MONITOR_SOCK);
  const runDir = core.getState(STATE.RUN_DIR);
  const launcherLog = core.getState(STATE.LAUNCHER_LOG);
  let consoleLog = core.getState(STATE.CONSOLE_LOG);

  if (Number.isInteger(pid) && pid > 0 && isProcessAlive(pid)) {
    core.info(`Stopping router emulator (PID ${pid})...`);
    const sent = await sendMonitorQuit(monitorSock);
    let stopped = sent ? await waitForExit(pid, 10000) : false;

    if (!stopped) {
      core.info('Sending SIGTERM to emulator process group...');
      killGroup(pid, 'SIGTERM');
      stopped = await waitForExit(pid, 5000);
    }
    if (!stopped) {
      core.warning('Emulator did not exit after SIGTERM; sending SIGKILL');
      killGroup(pid, 'SIGKILL');
      await waitForExit(pid, 2000);
    }
    core.info('Router emulator stopped.');
  }

  if (!consoleLog && runDir) {
    consoleLog = findConsoleLog(path.join(runDir, 'logs')) ?? '';
  }

  const consoleTail = consoleLog ? tailFile(consoleLog, 4096).trim() : '';
  if (consoleTail) {
    core.startGroup(`Router console tail (${consoleLog})`);
    core.info(consoleTail);
    core.endGroup();
  }

  const launcherTail = launcherLog ? tailFile(launcherLog, 2048).trim() : '';
  if (launcherTail) {
    core.startGroup(`Emulator launcher log (${launcherLog})`);
    core.info(launcherTail);
    core.endGroup();
  }

  if (runDir) {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  core.warning(`Cleanup warning: ${err instanceof Error ? err.message : String(err)}`);
});
