import { z } from 'zod';

// The questions an AI call asks: a job's own, and an organization's standard
// HR questions. Shared so both can use the one definition.

export const answerTypes = ['yes_no', 'number', 'text'] as const;

/** One question the AI asks on a candidate call. */
export const callQuestionSchema = z
  .object({
    id: z.string().trim().min(1).max(100),
    text: z.string().trim().min(5).max(300),
    answer_type: z.enum(answerTypes),
    /** For a yes/no deal-breaker: a different answer is flagged. */
    expected_answer: z.enum(['yes', 'no']).nullable().default(null),
    /** The screening criterion the question checks, if any. */
    criterion_id: z.string().trim().min(1).max(100).nullable().default(null),
    /**
     * Open questions: what a good answer covers. Used to assess the answer
     * after the call; never read to the candidate.
     */
    key_points: z.array(z.string().trim().min(2).max(200)).max(5).default([]),
  })
  .strict()
  .refine((q) => q.answer_type === 'yes_no' || q.expected_answer === null, {
    message: 'Only a yes/no question can have an expected answer',
    path: ['expected_answer'],
  })
  .refine((q) => q.answer_type === 'text' || q.key_points.length === 0, {
    message: 'Only an open question can have key points',
    path: ['key_points'],
  });
export type CallQuestion = z.infer<typeof callQuestionSchema>;

export const callQuestionsSchema = z
  .array(callQuestionSchema)
  .max(10)
  .refine((v) => new Set(v.map((q) => q.id)).size === v.length, {
    message: 'Duplicate question ids',
  });
