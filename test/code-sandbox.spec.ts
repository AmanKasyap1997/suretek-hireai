import {
  BubblewrapSandbox,
  SandboxUnavailable,
  sandboxCommand,
} from '../src/modules/talent-acquisition';

// The settings the sandbox reads; any valid environment will do.
process.env.DATABASE_URL ??= 'postgresql://app:secret@localhost:5432/hireai';
process.env.JWT_SECRET ??= 'unit-test-secret-minimum-32-characters!';

const base = {
  python: '/usr/bin/python3',
  node: '/opt/node/bin/node',
  workdir: '/tmp/hireai-code-x',
  limits: { timeMs: 2000, memoryMb: 256, outputBytes: 65536 },
};

describe('code sandbox command', () => {
  it('confines the program: no network, private namespaces, a read-only system', () => {
    const argv = sandboxCommand({ ...base, language: 'python' });
    expect(argv.slice(0, 3)).toEqual(['timeout', '--signal=KILL', '4s']);
    expect(argv).toEqual(
      expect.arrayContaining([
        'prlimit',
        '--cpu=2',
        `--data=${256 * 1024 * 1024}`,
        '--nofile=64',
        '--core=0',
        'bwrap',
        '--unshare-all',
        '--die-with-parent',
        '--new-session',
        '--clearenv',
      ]),
    );
    // The system is read-only, the code is a read-only copy, /tmp is private.
    const at = (flag: string, value: string) =>
      argv.some((a, i) => a === flag && argv[i + 1] === value);
    expect(at('--ro-bind', '/usr')).toBe(true);
    expect(at('--ro-bind', base.workdir)).toBe(true);
    expect(at('--tmpfs', '/tmp')).toBe(true);
    expect(at('--size', String(32 * 1024 * 1024))).toBe(true);
    expect(at('--remount-ro', '/')).toBe(true);
    // Nothing of the host's home, config or code is bound in.
    for (const path of ['/home', '/etc', '/srv', '/var', '/root', '/proc/sys'])
      expect(argv).not.toContain(path);
    expect(argv.slice(-4)).toEqual([base.python, '-I', '-B', '/work/main.py']);
    expect(argv).not.toContain('sudo');
    expect(argv).not.toContain('--nproc=64');
  });

  it('runs as a dedicated user when set, and only then caps processes', () => {
    const argv = sandboxCommand({
      ...base,
      user: 'hireai-sandbox',
      language: 'javascript',
    });
    expect(argv.slice(0, 5)).toEqual([
      'sudo',
      '-n',
      '-u',
      'hireai-sandbox',
      '--',
    ]);
    expect(argv).toContain('--nproc=64');
    expect(argv).toContain(`--data=${1024 * 1024 * 1024}`);
    // Node runs from a read-only copy of its binary with a heap limit.
    expect(argv).toEqual(
      expect.arrayContaining(['--ro-bind', base.node, '/runtime/node']),
    );
    expect(argv.slice(-4)).toEqual([
      '/runtime/node',
      '--max-old-space-size=192',
      '--no-warnings',
      '/work/main.js',
    ]);
  });

  it('scales the CPU and wall-clock limits from the time limit', () => {
    const argv = sandboxCommand({
      ...base,
      language: 'python',
      limits: { ...base.limits, timeMs: 5000 },
    });
    expect(argv).toContain('--cpu=5');
    expect(argv.slice(0, 3)).toEqual(['timeout', '--signal=KILL', '7s']);
  });
});

describe('code sandbox when it is off', () => {
  it('never runs code, and says why', async () => {
    delete process.env.CODE_SANDBOX;
    const sandbox = new BubblewrapSandbox();
    const status = await sandbox.verify(true);
    expect(status.ok).toBe(false);
    expect(status.reason).toMatch(/off on this server/);
    await expect(sandbox.run('python', 'print(1)', '')).rejects.toBeInstanceOf(
      SandboxUnavailable,
    );
  });

  it('refuses production without a dedicated sandbox user', async () => {
    process.env.CODE_SANDBOX = 'bwrap';
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    // A valid production configuration, apart from the sandbox user.
    const saved = { ...process.env };
    try {
      Object.assign(process.env, {
        EMAIL_DISABLED_ACKNOWLEDGED: 'true',
        MALWARE_SCANNER: 'clamav',
        CAPTCHA_DISABLED_ACKNOWLEDGED: 'true',
        RESUME_STORAGE_ALLOW_LOCAL_IN_PRODUCTION: 'true',
      });
      delete process.env.CODE_SANDBOX_USER;
      const status = await new BubblewrapSandbox().verify(true);
      expect(status.ok).toBe(false);
      expect(status.reason).toMatch(/CODE_SANDBOX_USER/);
    } finally {
      process.env = saved;
      process.env.NODE_ENV = previous;
      delete process.env.CODE_SANDBOX;
    }
  });
});

// Real isolation, on Linux with bubblewrap installed:
//   CODE_SANDBOX_TEST=1 npx jest test/code-sandbox.spec.ts
const real = process.env.CODE_SANDBOX_TEST ? describe : describe.skip;
real('code sandbox on this machine', () => {
  let sandbox: BubblewrapSandbox;
  beforeAll(() => {
    process.env.CODE_SANDBOX = 'bwrap';
    if (process.env.CODE_SANDBOX_TEST_USER)
      process.env.CODE_SANDBOX_USER = process.env.CODE_SANDBOX_TEST_USER;
    sandbox = new BubblewrapSandbox();
  });
  afterAll(() => {
    delete process.env.CODE_SANDBOX;
    delete process.env.CODE_SANDBOX_USER;
  });

  it('passes its own self-test', async () => {
    const status = await sandbox.verify(true);
    const failed = status.checks.filter((c) => !c.ok);
    expect(failed).toEqual([]);
    expect(status.ok).toBe(true);
    expect(status.checks.length).toBeGreaterThanOrEqual(9);
  }, 120_000);

  it('runs Python and JavaScript with standard input', async () => {
    await sandbox.verify();
    const py = await sandbox.run(
      'python',
      'n=int(input())\nprint(sum(range(1,n+1)))',
      '10\n',
    );
    expect(py).toMatchObject({ status: 'OK', stdout: '55\n' });
    const js = await sandbox.run(
      'javascript',
      "const n=Number(require('fs').readFileSync(0,'utf8'));console.log(n*2)",
      '21\n',
    );
    expect(js).toMatchObject({ status: 'OK', stdout: '42\n' });
  }, 60_000);

  it('reports errors, time and memory limits and endless output as statuses', async () => {
    await sandbox.verify();
    expect((await sandbox.run('python', 'print(1/0)', '')).status).toBe(
      'RUNTIME_ERROR',
    );
    expect(
      (await sandbox.run('python', 'while True: pass', '', { timeMs: 1000 }))
        .status,
    ).toBe('TIME_LIMIT');
    expect(
      (
        await sandbox.run('python', 'x=bytearray(900*1024*1024)', '', {
          memoryMb: 100,
        })
      ).status,
    ).toBe('MEMORY_LIMIT');
    expect(
      (
        await sandbox.run('python', "print('x'*3000000)", '', {
          outputBytes: 1024,
        })
      ).status,
    ).toBe('OUTPUT_LIMIT');
  }, 60_000);

  it('cannot read the host’s files or environment', async () => {
    await sandbox.verify();
    process.env.HIREAI_SECRET_FOR_TEST = 'leak';
    const result = await sandbox.run(
      'python',
      "import os\nprint(os.environ.get('HIREAI_SECRET_FOR_TEST'), os.path.exists('/etc/passwd'), os.path.exists(os.getcwd()+'/../home'))",
      '',
    );
    delete process.env.HIREAI_SECRET_FOR_TEST;
    expect(result.stdout.trim()).toBe('None False False');
  }, 60_000);

  it('runs a few programs at once without losing any', async () => {
    await sandbox.verify();
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => sandbox.run('python', `print(${n}*${n})`, '')),
    );
    expect(results.map((r) => r.stdout.trim())).toEqual([
      '1',
      '4',
      '9',
      '16',
      '25',
    ]);
  }, 60_000);
});
