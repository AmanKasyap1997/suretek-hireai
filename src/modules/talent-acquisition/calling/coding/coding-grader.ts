import {
  normalizedOutput,
  type CodingLanguage,
  type CodingTest,
} from '../../../../shared/coding-problem';
import type { CodeSandbox, RunStatus } from './sandbox';

export interface TestResult {
  id: string;
  hidden: boolean;
  status: 'PASSED' | 'FAILED' | Exclude<RunStatus, 'OK'>;
  time_ms: number;
  /** Sample tests only: what the candidate may see. */
  input?: string;
  expected_output?: string;
  actual_output?: string;
  error?: string;
}

/** Output shown back to a candidate is shortened. */
const SHOWN = 1000;
const cut = (text: string) =>
  text.length > SHOWN ? `${text.slice(0, SHOWN)}…` : text;

/**
 * Runs a program against tests, one after another. Hidden tests report only
 * pass or fail, so the candidate can't read the answers out of the results.
 * A sandbox failure stops the run: the rest couldn't have been checked.
 */
export async function gradeTests(
  sandbox: CodeSandbox,
  language: CodingLanguage,
  code: string,
  tests: CodingTest[],
  limits: { timeMs: number; memoryMb: number },
): Promise<TestResult[]> {
  const results: TestResult[] = [];
  for (const test of tests) {
    const run = await sandbox.run(language, code, test.input, limits);
    if (run.status === 'SANDBOX_ERROR')
      throw new Error(`The sandbox failed: ${run.stderr.slice(0, 120)}`);
    const passed =
      run.status === 'OK' &&
      normalizedOutput(run.stdout) === normalizedOutput(test.expected_output);
    results.push({
      id: test.id,
      hidden: test.hidden,
      status: passed ? 'PASSED' : run.status === 'OK' ? 'FAILED' : run.status,
      time_ms: run.timeMs,
      ...(test.hidden
        ? {}
        : {
            input: cut(test.input),
            expected_output: cut(test.expected_output),
            actual_output: cut(run.stdout),
            ...(run.status === 'RUNTIME_ERROR' && run.stderr
              ? { error: cut(run.stderr) }
              : {}),
          }),
    });
  }
  return results;
}

/** 0-100: the share of the tests' weight that passed. */
export function codingScore(tests: CodingTest[], results: TestResult[]) {
  const total = tests.reduce((sum, t) => sum + t.weight, 0);
  const earned = tests.reduce(
    (sum, t) =>
      sum +
      (results.find((r) => r.id === t.id)?.status === 'PASSED' ? t.weight : 0),
    0,
  );
  return total ? Math.round((100 * earned) / total) : 0;
}
