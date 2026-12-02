import {
  candidateView,
  codingProblemSchema,
  normalizedOutput,
} from '../src/shared/coding-problem';
import {
  CodingDraftError,
  callInstructions,
  callToolsFor,
  codingScore,
  gradeTests,
  normalizeCodingDraft,
  type CallSetup,
  type CodeSandbox,
  type RunResult,
} from '../src/modules/talent-acquisition';

const test = (id: string, hidden: boolean, input = '1\n', out = '1\n') => ({
  id,
  input,
  expected_output: out,
  hidden,
  weight: 1,
});
const problem = codingProblemSchema.parse({
  title: 'Echo',
  statement: 'Print the number you are given, on one line.',
  languages: ['python'],
  tests: [
    test('a', false, '1\n', '1\n'),
    test('b', true, '2\n', '2\n'),
    test('c', true, '3\n', '3\n'),
    test('d', true, '4\n', '4\n'),
  ],
});

function sandbox(run: (stdin: string) => Partial<RunResult>): CodeSandbox {
  return {
    status: () => null,
    verify: () => Promise.reject(new Error('unused')),
    run: (_l, _c, stdin) =>
      Promise.resolve({
        status: 'OK',
        stdout: '',
        stderr: '',
        exitCode: 0,
        timeMs: 1,
        ...run(stdin),
      }),
  } as CodeSandbox;
}

describe('coding problems', () => {
  it('shows a candidate the samples only, never the hidden tests', () => {
    const view = candidateView(problem);
    expect(view.samples).toEqual([
      { id: 'a', input: '1\n', expected_output: '1\n' },
    ]);
    expect(view.hidden_tests).toBe(3);
    expect(JSON.stringify(view)).not.toContain('"b"');
  });

  it('needs sample and hidden tests, and at least three tests', () => {
    const make = (tests: ReturnType<typeof test>[]) =>
      codingProblemSchema.safeParse({ ...problem, tests }).success;
    expect(make([test('a', false), test('b', true), test('c', true)])).toBe(
      true,
    );
    expect(make([test('a', false), test('b', true)])).toBe(false);
    expect(make([test('a', true), test('b', true), test('c', true)])).toBe(
      false,
    );
    expect(make([test('a', false), test('b', false), test('c', false)])).toBe(
      false,
    );
    expect(make([test('a', false), test('a', true), test('c', true)])).toBe(
      false,
    );
  });

  it('compares output without trailing spaces or blank lines', () => {
    expect(normalizedOutput('3  \n\n')).toBe(normalizedOutput('3'));
    expect(normalizedOutput('3\n4')).not.toBe(normalizedOutput('34'));
    expect(normalizedOutput('a \nb\n')).toBe(normalizedOutput('a\nb'));
  });
});

describe('grading', () => {
  const limits = { timeMs: 2000, memoryMb: 256 };

  it('scores the share of tests passed, and reports hidden tests as pass or fail only', async () => {
    const results = await gradeTests(
      sandbox((stdin) => ({ stdout: stdin === '3\n' ? 'wrong\n' : stdin })),
      'python',
      'code',
      problem.tests,
      limits,
    );
    expect(results.map((r) => [r.id, r.status])).toEqual([
      ['a', 'PASSED'],
      ['b', 'PASSED'],
      ['c', 'FAILED'],
      ['d', 'PASSED'],
    ]);
    expect(codingScore(problem.tests, results)).toBe(75);
    // The sample shows its input and answers; hidden tests don't.
    expect(results[0]).toMatchObject({ input: '1\n', expected_output: '1\n' });
    expect(JSON.stringify(results.slice(1))).not.toMatch(
      /expected_output|actual_output|"input"/,
    );
  });

  it('weights tests', () => {
    const tests = [
      { ...test('a', false), weight: 1 },
      { ...test('b', true), weight: 3 },
    ];
    expect(
      codingScore(tests, [
        { id: 'a', hidden: false, status: 'FAILED', time_ms: 1 },
        { id: 'b', hidden: true, status: 'PASSED', time_ms: 1 },
      ]),
    ).toBe(75);
    expect(codingScore(tests, [])).toBe(0);
  });

  it('shows the error of a crashing sample, and counts time and memory limits as failures', async () => {
    const crashed = await gradeTests(
      sandbox(() => ({ status: 'RUNTIME_ERROR', stderr: 'Traceback boom' })),
      'python',
      'code',
      problem.tests,
      limits,
    );
    expect(crashed[0]).toMatchObject({
      status: 'RUNTIME_ERROR',
      error: 'Traceback boom',
    });
    expect(crashed[1].status).toBe('RUNTIME_ERROR');
    expect(crashed[1]).not.toHaveProperty('error');
    const slow = await gradeTests(
      sandbox(() => ({ status: 'TIME_LIMIT', stdout: '1\n' })),
      'python',
      'code',
      problem.tests,
      limits,
    );
    // Output printed before the limit doesn't count.
    expect(codingScore(problem.tests, slow)).toBe(0);
  });

  it('stops and reports when the sandbox itself fails, rather than scoring tests it could not run', async () => {
    await expect(
      gradeTests(
        sandbox(() => ({ status: 'SANDBOX_ERROR', stderr: 'bwrap: failed' })),
        'python',
        'code',
        problem.tests,
        limits,
      ),
    ).rejects.toThrow(/sandbox failed/);
  });
});

describe('AI-drafted problems', () => {
  const draft = {
    title: 'Sum of numbers',
    statement: 'Read some numbers and print their sum on one line.',
    reference_python: 'print(sum(map(int, input().split())))',
    inputs: ['1 2', '3 4\n', '5 6', '7 8'],
  };

  it('accepts a usable draft, with each input ending in a newline', () => {
    const normalized = normalizeCodingDraft(draft);
    expect(normalized.inputs).toEqual(['1 2\n', '3 4\n', '5 6\n', '7 8\n']);
    expect(normalized.starter_python).toBe('');
  });

  it('refuses a draft without a reference solution or enough inputs', () => {
    expect(() =>
      normalizeCodingDraft({ ...draft, reference_python: '' }),
    ).toThrow(CodingDraftError);
    expect(() =>
      normalizeCodingDraft({ ...draft, inputs: ['1', '2'] }),
    ).toThrow(CodingDraftError);
    expect(() => normalizeCodingDraft('nonsense')).toThrow(CodingDraftError);
  });
});

describe('the call that tells a candidate about the coding round', () => {
  const setup: CallSetup = {
    organization: 'Acme Hiring',
    assistantName: 'Asha',
    job: {
      title: 'Backend Developer',
      department: null,
      location: null,
      description: null,
    },
    candidateFirstName: 'Priya',
    language: 'EN',
    questions: [],
    recording: false,
    transcription: false,
    maxSeconds: 300,
    test: false,
    round: { number: 3, name: 'Coding round' },
    coding: { minutes: 45, recordingDays: 15, inviteDays: 7 },
    callingHours: null,
  };

  it('explains the test and asks for agreement to the screen recording, with no questions', () => {
    const text = callInstructions(setup);
    expect(text).toMatch(/coding test/);
    expect(text).toMatch(/45 minutes/);
    expect(text).toMatch(/screen is recorded/);
    expect(text).toMatch(/15 days/);
    expect(text).toMatch(/7 days/);
    expect(text).toMatch(/outcome DECLINED/);
    expect(text).toMatch(/There are no questions on this call/);
    expect(text).not.toMatch(/record_answer/);
  });

  it('can only end the call', () => {
    expect(callToolsFor(setup).map((t) => t.name)).toEqual(['end_call']);
  });

  it('never tells the candidate how they did', () => {
    expect(callInstructions(setup)).toMatch(/Never tell them how they did/);
  });
});
