import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  Optional,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig } from '../../../../platform/config';
import type { CodingLanguage } from '../../../../shared/coding-problem';

export interface RunLimits {
  /** CPU time; the wall-clock limit adds a margin for waiting. */
  timeMs: number;
  memoryMb: number;
  outputBytes: number;
}
export const defaultLimits: RunLimits = {
  timeMs: 2000,
  memoryMb: 256,
  outputBytes: 64 * 1024,
};

export type RunStatus =
  | 'OK'
  | 'TIME_LIMIT'
  | 'MEMORY_LIMIT'
  | 'RUNTIME_ERROR'
  | 'OUTPUT_LIMIT'
  | 'SANDBOX_ERROR';
export interface RunResult {
  status: RunStatus;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timeMs: number;
}
export interface SandboxCheck {
  name: string;
  ok: boolean;
  detail: string;
}
export interface SandboxStatus {
  ok: boolean;
  checked_at: string | null;
  /** Why code can't be run, when it can't. */
  reason: string | null;
  checks: SandboxCheck[];
}

/** Code isn't run: the sandbox is off, or it didn't pass its self-test. */
export class SandboxUnavailable extends Error {
  constructor(readonly reason: string) {
    super(`The code sandbox is unavailable: ${reason}`);
  }
}

export abstract class CodeSandbox {
  /** The last self-test, or null if none has run. */
  abstract status(): SandboxStatus | null;
  /** Runs the self-test and remembers its result. */
  abstract verify(force?: boolean): Promise<SandboxStatus>;
  /**
   * Runs a program with `stdin` as its input. Refuses (SandboxUnavailable)
   * unless the sandbox passed its self-test: code never runs unconfined.
   */
  abstract run(
    language: CodingLanguage,
    code: string,
    stdin: string,
    limits?: Partial<RunLimits>,
  ): Promise<RunResult>;
}

const WALL_MARGIN_S = 2;
/** A passed self-test stays valid this long, and is redone in the background after the first. */
const VERIFIED_FOR_MS = 6 * 60 * 60_000;
const REFRESH_AFTER_MS = 30 * 60_000;
const MAX_STDERR = 2000;

interface SandboxOptions {
  user?: string;
  python: string;
  node: string;
}

/**
 * The command that runs one program: as an unprivileged user (via sudo, if
 * set), under a wall-clock timeout and resource limits, inside bubblewrap
 * namespaces with no network, a read-only system, a read-only copy of the
 * code and a private writable /tmp, and none of the host's other files.
 */
export function sandboxCommand(
  o: SandboxOptions & {
    language: CodingLanguage;
    workdir: string;
    limits: RunLimits;
  },
): string[] {
  const cpu = Math.max(1, Math.ceil(o.limits.timeMs / 1000));
  const wall = cpu + WALL_MARGIN_S;
  // Node reserves about a gigabyte of address space just to start, so its
  // limit has a floor; its real memory is bounded by --max-old-space-size.
  const data =
    (o.language === 'javascript'
      ? Math.max(1024, o.limits.memoryMb * 4)
      : o.limits.memoryMb) *
    1024 *
    1024;
  const program =
    o.language === 'python'
      ? [o.python, '-I', '-B', '/work/main.py']
      : [
          '/runtime/node',
          `--max-old-space-size=${Math.max(16, Math.floor(o.limits.memoryMb * 0.75))}`,
          '--no-warnings',
          '/work/main.js',
        ];
  const command = [
    'timeout',
    '--signal=KILL',
    `${wall}s`,
    'prlimit',
    `--cpu=${cpu}`,
    `--data=${data}`,
    `--fsize=${1024 * 1024}`,
    '--nofile=64',
    '--core=0',
    // Only for a dedicated user: the limit counts every process of that user.
    ...(o.user ? ['--nproc=64'] : []),
    '--',
    'bwrap',
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/sbin',
    '/sbin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    // A small private /tmp: the only place a program can write.
    '--size',
    String(32 * 1024 * 1024),
    '--tmpfs',
    '/tmp',
    '--ro-bind',
    o.workdir,
    '/work',
    ...(o.language === 'javascript'
      ? ['--ro-bind', o.node, '/runtime/node']
      : []),
    // The sandbox's own root is read-only, too: nothing else can be written.
    '--remount-ro',
    '/',
    '--chdir',
    '/work',
    '--clearenv',
    '--setenv',
    'PATH',
    '/usr/bin:/bin',
    '--setenv',
    'HOME',
    '/tmp',
    '--setenv',
    'LANG',
    'C.UTF-8',
    '--setenv',
    'PYTHONIOENCODING',
    'utf-8',
    '--',
    ...program,
  ];
  return o.user ? ['sudo', '-n', '-u', o.user, '--', ...command] : command;
}

/** Whether the process ran out of memory, from what it printed. */
const outOfMemory =
  /MemoryError|heap out of memory|Cannot allocate memory|std::bad_alloc|JavaScript heap/i;

/** Runs candidates' code in bubblewrap (see sandboxCommand). */
@Injectable()
export class BubblewrapSandbox
  extends CodeSandbox
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger('CodeSandbox');
  private last: SandboxStatus | null = null;
  private lastAt = 0;
  private verifying: Promise<SandboxStatus> | null = null;
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(@Optional() private readonly host?: HttpAdapterHost) {
    super();
  }

  private options(): SandboxOptions {
    const c = readConfig();
    return {
      user: c.CODE_SANDBOX_USER,
      python: c.CODE_SANDBOX_PYTHON,
      node: c.CODE_SANDBOX_NODE ?? process.execPath,
    };
  }

  status() {
    return this.last;
  }

  async verify(force = false): Promise<SandboxStatus> {
    const age = Date.now() - this.lastAt;
    if (!force && this.last?.ok && age < VERIFIED_FOR_MS) {
      // Still good: look again in the background, without making anyone wait.
      if (age > REFRESH_AFTER_MS) void this.recheck();
      return this.last;
    }
    return this.recheck();
  }

  private recheck(): Promise<SandboxStatus> {
    this.verifying ??= this.selfTest().finally(() => {
      this.verifying = null;
    });
    return this.verifying;
  }

  /** Runs the self-test once the server is up, so the first request needn't wait. */
  onApplicationBootstrap() {
    // Not in the maintenance scripts: they check only if they have code to run.
    if (this.host?.httpAdapter && readConfig().CODE_SANDBOX === 'bwrap')
      void this.recheck().catch(() => undefined);
  }
  async run(
    language: CodingLanguage,
    code: string,
    stdin: string,
    limits: Partial<RunLimits> = {},
  ): Promise<RunResult> {
    const status = await this.verify();
    if (!status.ok)
      throw new SandboxUnavailable(status.reason ?? 'it failed its self-test');
    return this.execute(language, code, stdin, { ...defaultLimits, ...limits });
  }

  /** Waits for a free slot: only a few programs run at once. */
  private async slot<T>(work: () => Promise<T>): Promise<T> {
    const max = readConfig().CODE_SANDBOX_MAX_PARALLEL;
    if (this.running >= max) {
      if (this.waiting.length >= 50)
        throw new SandboxUnavailable('too many runs are waiting');
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.running++;
    try {
      return await work();
    } finally {
      this.running--;
      this.waiting.shift()?.();
    }
  }

  /** Runs one program, whatever the self-test said (it is used by the self-test too). */
  private execute(
    language: CodingLanguage,
    code: string,
    stdin: string,
    limits: RunLimits,
  ): Promise<RunResult> {
    return this.slot(async () => {
      const options = this.options();
      const workdir = await mkdtemp(join(tmpdir(), 'hireai-code-'));
      try {
        // Readable by the sandbox user; the program can't change it.
        await chmod(workdir, 0o755);
        const file = join(
          workdir,
          language === 'python' ? 'main.py' : 'main.js',
        );
        await writeFile(file, code, { mode: 0o644 });
        const [command, ...args] = sandboxCommand({
          ...options,
          language,
          workdir,
          limits,
        });
        return await this.spawn(command, args, stdin, limits);
      } finally {
        await rm(workdir, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    });
  }

  private spawn(
    command: string,
    args: string[],
    stdin: string,
    limits: RunLimits,
  ): Promise<RunResult> {
    return new Promise((resolve) => {
      const began = Date.now();
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outBytes = 0;
      let capped = false;
      let finished = false;
      const child = spawn(command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        // Its own process group, so a runaway program can be killed whole.
        detached: true,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });
      const stop = () => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      };
      const done = (result: Omit<RunResult, 'timeMs'>) => {
        if (finished) return;
        finished = true;
        clearTimeout(guard);
        resolve({ ...result, timeMs: Date.now() - began });
      };
      // The sandbox has its own timeout; this one also covers it hanging.
      const guard = setTimeout(
        () => {
          stop();
          done({
            status: 'TIME_LIMIT',
            stdout: Buffer.concat(out).toString('utf8'),
            stderr: '',
            exitCode: null,
          });
        },
        Math.ceil(limits.timeMs / 1000) * 1000 + (WALL_MARGIN_S + 2) * 1000,
      );
      child.stdout.on('data', (chunk: Buffer) => {
        outBytes += chunk.length;
        if (outBytes > limits.outputBytes) {
          capped = true;
          stop();
          return;
        }
        out.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (Buffer.concat(err).length < MAX_STDERR * 4) err.push(chunk);
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(stdin);
      child.on('error', (error) =>
        done({
          status: 'SANDBOX_ERROR',
          stdout: '',
          stderr: error.message.slice(0, 200),
          exitCode: null,
        }),
      );
      child.on('close', (code, signal) => {
        const stdout = Buffer.concat(out).toString('utf8');
        const stderr = Buffer.concat(err).toString('utf8').slice(0, MAX_STDERR);
        const elapsed = Date.now() - began;
        let status: RunStatus;
        if (capped) status = 'OUTPUT_LIMIT';
        else if (code === 0) status = 'OK';
        else if (outOfMemory.test(stderr)) status = 'MEMORY_LIMIT';
        // Killed by the timeout (137) or the CPU limit (SIGXCPU, 152).
        else if (
          signal === 'SIGKILL' ||
          signal === 'SIGXCPU' ||
          code === 137 ||
          code === 152 ||
          (code === 124 && elapsed >= limits.timeMs)
        )
          status = 'TIME_LIMIT';
        else if (/sudo:|bwrap:|prlimit:|timeout:/.test(stderr))
          status = 'SANDBOX_ERROR';
        else status = 'RUNTIME_ERROR';
        done({ status, stdout, stderr, exitCode: code });
      });
    });
  }

  /**
   * Proves the sandbox isolates before any candidate code runs: it must run
   * both languages, and a program must be unable to reach the network, read
   * the host's files, write outside its own /tmp, use unlimited memory or
   * time, fork without end, or print without end.
   */
  private async selfTest(): Promise<SandboxStatus> {
    const c = readConfig();
    const checks: SandboxCheck[] = [];
    const add = (name: string, ok: boolean, detail = '') =>
      checks.push({ name, ok, detail: detail.slice(0, 300) });
    const finish = (reason: string | null): SandboxStatus => {
      const result: SandboxStatus = {
        ok: !reason && checks.every((x) => x.ok),
        checked_at: new Date().toISOString(),
        reason:
          reason ??
          (checks.find((x) => !x.ok)
            ? `${checks.find((x) => !x.ok)!.name}: ${checks.find((x) => !x.ok)!.detail}`
            : null),
        checks,
      };
      this.last = result;
      this.lastAt = Date.now();
      if (!result.ok)
        this.logger.warn(`Code sandbox failed its self-test: ${result.reason}`);
      return result;
    };
    if (c.CODE_SANDBOX !== 'bwrap')
      return finish('CODE_SANDBOX is off on this server');
    if (c.NODE_ENV === 'production' && !c.CODE_SANDBOX_USER)
      return finish(
        'production needs CODE_SANDBOX_USER: candidates’ code must not run as the API’s own user',
      );
    for (const tool of ['bwrap', 'timeout', 'prlimit'])
      if (!(await exists(tool)))
        return finish(`${tool} isn’t installed (see deploy/sandbox/README.md)`);
    if (c.CODE_SANDBOX_USER && !(await exists('sudo')))
      return finish('sudo isn’t installed');
    const test = (
      language: CodingLanguage,
      code: string,
      limits: Partial<RunLimits> = {},
      stdin = '',
    ) =>
      this.execute(language, code, stdin, {
        ...defaultLimits,
        ...limits,
        timeMs: limits.timeMs ?? 1000,
      });
    const run = async (
      name: string,
      language: CodingLanguage,
      code: string,
      expect: (r: RunResult) => string | null,
      limits: Partial<RunLimits> = {},
      stdin = '',
    ) => {
      try {
        const result = await test(language, code, limits, stdin);
        const problem = expect(result);
        add(
          name,
          !problem,
          problem ?? `${result.status} in ${result.timeMs} ms`,
        );
      } catch (error) {
        add(name, false, error instanceof Error ? error.message : 'error');
      }
    };
    const isOk = (want: string) => (r: RunResult) =>
      r.status === 'OK' && r.stdout.trim() === want
        ? null
        : `expected "${want}", got ${r.status} "${r.stdout.trim().slice(0, 100)}" ${r.stderr.slice(0, 150)}`;
    const status = (want: RunStatus[]) => (r: RunResult) =>
      want.includes(r.status)
        ? null
        : `expected ${want.join(' or ')}, got ${r.status} ${r.stderr.slice(0, 150)}`;

    await run(
      'runs Python',
      'python',
      'import sys\nprint(sys.stdin.read().strip()[::-1])',
      isOk('cba'),
      {},
      'abc\n',
    );
    await run(
      'runs JavaScript',
      'javascript',
      "process.stdin.on('data',d=>console.log(String(d).trim().toUpperCase()))",
      isOk('ABC'),
      {},
      'abc\n',
    );
    await run(
      'has no network',
      'python',
      `import socket
res=[]
for host,port in [('127.0.0.1',22),('127.0.0.1',5432),('127.0.0.1',3000),('1.1.1.1',53),('8.8.8.8',53)]:
    try:
        socket.create_connection((host,port),timeout=1).close(); res.append(host+':'+str(port))
    except Exception:
        pass
print('open:'+','.join(res)+' ifs:'+','.join(n for _,n in socket.if_nameindex()))`,
      (r) =>
        r.status === 'OK' && r.stdout.trim() === 'open: ifs:lo'
          ? null
          : `got ${r.status} "${r.stdout.trim().slice(0, 120)}" ${r.stderr.slice(0, 100)}`,
    );
    await run(
      'sees none of the host’s files and writes only /tmp',
      'python',
      `import os
bad=[p for p in ['/etc/passwd','/etc/shadow','/home','/root','/srv','/var','/opt','/mnt','/media'] if os.path.exists(p)]
for p in ['/work/x','/usr/x','/x']:
    try:
        open(p,'w').write('x'); bad.append('wrote '+p)
    except Exception:
        pass
try:
    open('/tmp/x','w').write('ok')
except Exception:
    bad.append('no /tmp')
print('|'.join(bad) or 'clean')`,
      isOk('clean'),
    );
    await run(
      'limits memory',
      'python',
      'x = bytearray(1024*1024*1024)\nprint(len(x))',
      status(['MEMORY_LIMIT']),
      { memoryMb: 128 },
    );
    await run(
      'limits memory (JavaScript)',
      'javascript',
      'const a=[];for(;;)a.push(new Array(1e6).fill(1));',
      status(['MEMORY_LIMIT', 'RUNTIME_ERROR', 'TIME_LIMIT']),
      { memoryMb: 128, timeMs: 3000 },
    );
    await run(
      'stops an endless loop',
      'python',
      'while True:\n    pass',
      status(['TIME_LIMIT']),
      { timeMs: 1000 },
    );
    await run(
      'contains a fork bomb',
      'python',
      'import os\nwhile True:\n    try:\n        os.fork()\n    except Exception:\n        pass',
      status(['TIME_LIMIT', 'RUNTIME_ERROR']),
      { timeMs: 1000 },
    );
    await run(
      'caps output',
      'python',
      "print('x'*5000000)",
      status(['OUTPUT_LIMIT']),
      { outputBytes: 4096 },
    );
    if (c.CODE_SANDBOX_USER) {
      await run(
        'runs as another user',
        'python',
        'import os\nprint(os.getuid())',
        (r) =>
          r.status === 'OK' &&
          Number(r.stdout.trim()) !== process.getuid?.() &&
          Number(r.stdout.trim()) !== 0
            ? null
            : `uid ${r.stdout.trim()}, API uid ${process.getuid?.()}`,
      );
    }
    return finish(null);
  }
}

async function exists(tool: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', `command -v ${tool}`], {
      stdio: 'ignore',
    });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}
