import { z } from 'zod';

/** The emailed test link works this many days. */
export const CODING_INVITE_DAYS = 7;

/** The languages candidates can write in (HireAI runs them in a sandbox). */
export const codingLanguages = ['python', 'javascript'] as const;
export type CodingLanguage = (typeof codingLanguages)[number];
export const codingLanguageLabels: Record<CodingLanguage, string> = {
  python: 'Python 3',
  javascript: 'JavaScript (Node.js)',
};

const text = (max: number) => z.string().max(max);

/** One test: the program reads `input` on standard input and must print `expected_output`. */
export const codingTestSchema = z
  .object({
    id: z.string().trim().min(1).max(40),
    input: text(10_000),
    expected_output: text(10_000),
    /** Hidden tests count toward the score but are never shown to the candidate. */
    hidden: z.boolean(),
    weight: z.number().int().min(1).max(10).default(1),
  })
  .strict();
export type CodingTest = z.infer<typeof codingTestSchema>;

/**
 * A coding problem, LeetCode style: a statement, starter code, and tests the
 * candidate's program is run against.
 */
export const codingProblemSchema = z
  .object({
    title: z.string().trim().min(3).max(120),
    statement: z.string().trim().min(20).max(8000),
    input_format: z.string().trim().max(1500).default(''),
    output_format: z.string().trim().max(1500).default(''),
    constraints: z.string().trim().max(1500).default(''),
    languages: z
      .array(z.enum(codingLanguages))
      .min(1)
      .max(codingLanguages.length),
    /** What the editor starts with, per language. */
    starter: z.partialRecord(z.enum(codingLanguages), text(5000)).default({}),
    tests: z.array(codingTestSchema).min(3).max(30),
    time_limit_ms: z.number().int().min(500).max(10_000).default(2000),
    memory_mb: z.number().int().min(32).max(512).default(256),
  })
  .strict()
  .refine((p) => new Set(p.tests.map((t) => t.id)).size === p.tests.length, {
    message: 'Duplicate test ids',
    path: ['tests'],
  })
  .refine((p) => p.tests.some((t) => !t.hidden), {
    message: 'Show at least one sample test to candidates',
    path: ['tests'],
  })
  .refine((p) => p.tests.some((t) => t.hidden), {
    message: 'Keep at least one test hidden',
    path: ['tests'],
  });
export type CodingProblem = z.infer<typeof codingProblemSchema>;

/** What's saved on a job: the problem and whether a recruiter approved it. */
export const jobCodingProblemSchema = z
  .object({
    status: z.enum(['DRAFT', 'APPROVED']),
    problem: codingProblemSchema,
    ai_drafted: z.boolean().default(false),
    approved_by: z.string().uuid().nullable().default(null),
    approved_at: z.string().nullable().default(null),
  })
  .strict();
export type JobCodingProblem = z.infer<typeof jobCodingProblemSchema>;

/** The problem as the candidate sees it: sample tests only, never the hidden ones. */
export function candidateView(problem: CodingProblem) {
  return {
    title: problem.title,
    statement: problem.statement,
    input_format: problem.input_format,
    output_format: problem.output_format,
    constraints: problem.constraints,
    languages: problem.languages,
    starter: problem.starter,
    samples: problem.tests
      .filter((t) => !t.hidden)
      .map((t) => ({
        id: t.id,
        input: t.input,
        expected_output: t.expected_output,
      })),
    hidden_tests: problem.tests.filter((t) => t.hidden).length,
    time_limit_ms: problem.time_limit_ms,
  };
}

/** Output as compared: trailing spaces and blank lines at the end don't matter. */
export function normalizedOutput(value: string) {
  return value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n+$/, '');
}
