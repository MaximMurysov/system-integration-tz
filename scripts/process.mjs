import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export function start(command, args, options = {}) {
  return spawn(command, args, { stdio: 'inherit', ...options });
}

async function interruptTree(child) {
  if (process.platform === 'win32') {
    const result = spawnSync(
      'taskkill.exe',
      ['/PID', String(child.pid), '/T', '/F'],
      {
        stdio: 'ignore',
        timeout: 5_000,
        windowsHide: true,
      },
    );
    if (result.status !== 0) child.kill();
    return;
  }
  const signalGroup = (signal) => {
    try {
      return process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      return child.kill(signal);
    }
  };
  signalGroup('SIGTERM');
  // The process group can outlive its leader.
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (!signalGroup(0)) return;
    await delay(50);
  }
  signalGroup('SIGKILL');
}

export function run(
  command,
  args,
  { signal, detached = Boolean(signal), ...options } = {},
) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = start(command, args, {
      ...options,
      detached,
      windowsHide: true,
    });
    let termination;
    let processError;
    const abort = () => {
      if (
        child.pid &&
        (process.platform !== 'win32' ||
          (child.exitCode === null && child.signalCode === null))
      ) {
        termination = interruptTree(child);
      }
    };
    signal?.addEventListener('abort', abort, { once: true });
    child.once('error', (error) => {
      processError = error;
    });
    child.once('close', (code, childSignal) => {
      signal?.removeEventListener('abort', abort);
      Promise.resolve(termination).then(() => {
        if (signal?.aborted) reject(signal.reason);
        else if (processError) reject(processError);
        else if (code === 0) resolve();
        else
          reject(
            new Error(
              `${command} ${args[0] ?? ''} failed (${code ?? childSignal})`,
            ),
          );
      }, reject);
    });
  });
}

export function runNode(args, options) {
  return run(process.execPath, args, options);
}

export async function runComposeProject(work, teardown) {
  const controller = new AbortController();
  function interrupt(signal, code) {
    if (controller.signal.aborted) return;
    process.exitCode = code;
    controller.abort(new Error(`Interrupted by ${signal}`));
  }
  const onInterrupt = () => interrupt('SIGINT', 130);
  const onTerminate = () => interrupt('SIGTERM', 143);
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  try {
    await work(controller.signal);
  } catch (error) {
    if (!controller.signal.aborted || error !== controller.signal.reason)
      throw error;
    console.error(error.message);
  } finally {
    try {
      await teardown();
    } finally {
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onTerminate);
    }
  }
}
