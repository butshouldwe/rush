import type * as ChildProcessModule from 'node:child_process';
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';

/** How long a run stopped at its deadline has, after SIGTERM, before what is left of it gets
 * SIGKILL. */
export const TERM_GRACE_MS = 2_000;

/** How long past its deadline and grace period the caller waits for the supervisor's report
 * before it gives up on the run. Only a broken supervisor gets this far. */
const REPORT_BACKSTOP_MS = 10_000;

export interface TreeRunRequest {
  bin: string;
  args: string[];
  cwd: string;
  /** The complete environment of the child. */
  env: Record<string, string | undefined>;
  timeoutMs: number;
  graceMs: number;
  /** Most bytes kept from stdout, and from stderr, before the run is stopped (ENOBUFS). */
  maxBuffer: number;
  /** Write stdout and stderr to this open file descriptor instead of capturing them. File
   * descriptors belong to the process, so the worker's child can use the caller's. */
  outputFd?: number;
}

export interface TreeRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Present when the run did not finish on its own: `ETIMEDOUT`, `ENOBUFS`, or the code of the
   * error that kept the binary from starting. */
  errorCode?: string;
  errorMessage?: string;
}

/**
 * Run one process and, at its deadline, stop it together with every process it started.
 *
 * `spawnSync`'s `timeout` sends its signal to the child alone. git does not always pass it on: a
 * `git fetch` killed that way can leave its remote helper (`git remote-https`, or a stand-in) or
 * `ssh` running, reparented to PID 1, after the caller has reported the timeout. Here the deadline
 * is handled while the child is still the root of its tree:
 *
 * 1. SIGSTOP the child, so it starts nothing new while the process table is read.
 * 2. List its descendants from `ps -A -o pid= -o ppid=`, parents before children.
 * 3. SIGTERM the child and each descendant, then SIGCONT the child. SIGTERM comes first so git can
 *    remove its lock files and temporary packs.
 * 4. When `graceMs` has passed, SIGKILL whatever of them is still running.
 *
 * The child stays in this process's group, so a Ctrl-C at the terminal still reaches the whole
 * tree. A process that leaves the tree between the listing and its signal is skipped. When `ps`
 * cannot be read, only the child is signalled, as `spawnSync` would.
 *
 * The function runs inside a worker thread from its own source text, so it may use only its
 * parameters and Node's globals: no imports and no other function of this module.
 */
export function superviseTree(
  request: TreeRunRequest,
  childProcess: Pick<typeof ChildProcessModule, 'spawn' | 'spawnSync'>,
): Promise<TreeRunResult> {
  // eslint-disable-next-line unicorn/consistent-function-scoping -- the worker runs only this function's source text.
  const signal = (pid: number, sig: NodeJS.Signals): void => {
    try {
      process.kill(pid, sig);
    } catch {
      // Gone since the listing, or no longer ours: nothing to stop.
    }
  };
  // eslint-disable-next-line unicorn/consistent-function-scoping -- the worker runs only this function's source text.
  const running = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const descendantsOf = (root: number): number[] => {
    const listed = childProcess.spawnSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], {
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (listed.error || listed.status !== 0) return [];
    const children = new Map<number, number[]>();
    for (const line of listed.stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const siblings = children.get(ppid);
      if (siblings) siblings.push(pid);
      else children.set(ppid, [pid]);
    }
    const found: number[] = [];
    const seen = new Set([root]);
    let generation = [root];
    while (generation.length > 0) {
      const next = generation
        .flatMap((parent) => children.get(parent) ?? [])
        .filter((pid) => !seen.has(pid));
      for (const pid of next) seen.add(pid);
      found.push(...next);
      generation = next;
    }
    return found;
  };

  return new Promise((resolve) => {
    let child: ChildProcessModule.ChildProcess;
    try {
      child = childProcess.spawn(request.bin, request.args, {
        cwd: request.cwd,
        env: request.env,
        stdio:
          request.outputFd === undefined
            ? ['ignore', 'pipe', 'pipe']
            : ['ignore', request.outputFd, request.outputFd],
      });
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      resolve({
        status: null,
        stdout: '',
        stderr: '',
        errorCode: err.code ?? 'ESPAWN',
        errorMessage: err.message,
      });
      return;
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const bytes = { stdout: 0, stderr: 0 };
    let stopped: 'ETIMEDOUT' | 'ENOBUFS' | undefined;
    let spawnError: NodeJS.ErrnoException | undefined;
    let exited = false;
    let closed = false;
    let status: number | null = null;
    let tree: number[] = [];
    let killAt = 0;
    let killed = false;
    let sweepTimer: NodeJS.Timeout | undefined;
    let settled = false;

    const settle = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(sweepTimer);
      const errorCode = stopped ?? spawnError?.code;
      resolve({
        status,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        ...(errorCode === undefined
          ? {}
          : {
              errorCode,
              errorMessage:
                stopped === undefined
                  ? (spawnError?.message ?? errorCode)
                  : `spawnSync ${request.bin} ${stopped}`,
            }),
      });
    };

    // Poll until the child has closed and every listed descendant is gone. When the grace period
    // ends first, SIGKILL the rest once, and wait only for the child's close.
    const sweep = (): void => {
      tree = tree.filter(running);
      if (!killed && Date.now() >= killAt) {
        killed = true;
        // The child's pid is ours only until it has been reaped.
        if (!exited && child.pid !== undefined) signal(child.pid, 'SIGKILL');
        for (const pid of tree) signal(pid, 'SIGKILL');
        tree = [];
        // A process that inherited the child's output could keep it open: stop reading, so the
        // close follows the child's exit.
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      if (closed && tree.length === 0) {
        settle();
        return;
      }
      sweepTimer = setTimeout(sweep, 25);
    };

    const stop = (reason: 'ETIMEDOUT' | 'ENOBUFS'): void => {
      if (stopped !== undefined || settled) return;
      stopped = reason;
      const pid = child.pid;
      if (exited || pid === undefined) {
        // It has exited, and a descendant still holds its output open. Its descendants cannot be
        // found any more: stop reading, as spawnSync does.
        child.stdout?.destroy();
        child.stderr?.destroy();
        return;
      }
      signal(pid, 'SIGSTOP');
      tree = descendantsOf(pid);
      signal(pid, 'SIGTERM');
      for (const descendant of tree) signal(descendant, 'SIGTERM');
      signal(pid, 'SIGCONT');
      killAt = Date.now() + request.graceMs;
      sweep();
    };

    const deadline = setTimeout(() => stop('ETIMEDOUT'), request.timeoutMs);
    const collect = (stream: 'stdout' | 'stderr', into: Buffer[]) => (chunk: Buffer) => {
      bytes[stream] += chunk.length;
      if (bytes[stream] > request.maxBuffer) stop('ENOBUFS');
      else into.push(chunk);
    };
    child.stdout?.on('data', collect('stdout', stdout));
    child.stderr?.on('data', collect('stderr', stderr));
    child.on('error', (error: NodeJS.ErrnoException) => {
      spawnError = error;
      // A binary that could not start emits no 'close' of its own on every Node version.
      if (child.pid === undefined) {
        closed = true;
        settle();
      }
    });
    child.on('exit', () => {
      exited = true;
    });
    child.on('close', (code) => {
      closed = true;
      status = code;
      // A run stopped with descendants listed settles from its sweep, once they are gone.
      if (tree.length === 0) settle();
    });
  });
}

/** The worker's script: run {@link superviseTree} from its source text and post the result. */
const WORKER_SOURCE = `'use strict';
const { workerData } = require('node:worker_threads');
const { request, port, flag } = workerData;
const report = (message) => {
  port.postMessage(message);
  port.close();
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
};
const crashed = (error) => report({ crashed: String((error && error.stack) || error) });
try {
  (${superviseTree.toString()})(request, require('node:child_process')).then(
    (result) => report({ result }),
    crashed,
  );
} catch (error) {
  crashed(error);
}
`;

/**
 * {@link superviseTree}, synchronously: a worker thread runs it while this thread waits, the way
 * `spawnSync` blocks. Returns undefined, having started nothing, when no worker can be created.
 */
export function runTreeBounded(request: TreeRunRequest): TreeRunResult | undefined {
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  let worker: Worker;
  try {
    worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { request, port: port2, flag },
      transferList: [port2],
    });
  } catch {
    port1.close();
    port2.close();
    return undefined;
  }
  worker.unref();
  Atomics.wait(flag, 0, 0, request.timeoutMs + request.graceMs + REPORT_BACKSTOP_MS);
  const received = receiveMessageOnPort(port1)?.message as
    | { result: TreeRunResult }
    | { crashed: string }
    | undefined;
  port1.close();
  if (received !== undefined && 'result' in received) return received.result;
  void worker.terminate();
  const why =
    received === undefined
      ? `no report within ${request.timeoutMs + request.graceMs + REPORT_BACKSTOP_MS} ms`
      : received.crashed.split('\n')[0];
  return {
    status: null,
    stdout: '',
    stderr: '',
    errorCode: 'ESUPERVISE',
    errorMessage: `could not run ${request.bin} under its deadline: ${why}`,
  };
}
