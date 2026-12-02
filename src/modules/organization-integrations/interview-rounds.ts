import { z } from 'zod';
import {
  callQuestionsSchema,
  type CallQuestion,
} from '../../shared/call-questions';

/** A round is passed at this score unless the organization sets another. */
export const DEFAULT_PASS_SCORE = 70;

/** Round numbers: 1 HR call, 2 technical call, 3 coding round. */
export type RoundNumber = 1 | 2 | 3;
export const roundNames: Record<RoundNumber, string> = {
  1: 'HR round',
  2: 'Technical round',
  3: 'Coding round',
};

const passScore = z.number().int().min(1).max(100);

/**
 * An HR Admin's interview rounds. Round 1 asks `hrQuestions` of every
 * candidate; round 2 asks `questionCount` questions drawn from the job and
 * the candidate's resume.
 */
export const interviewRoundsSchema = z
  .object({
    hr: z.object({ enabled: z.boolean(), passScore }).strict(),
    technical: z
      .object({
        enabled: z.boolean(),
        passScore,
        questionCount: z.number().int().min(3).max(10),
      })
      .strict(),
    // Round 3: a timed coding test, after an AI call that tells the candidate
    // about it. Rounds saved before it existed have it off.
    coding: z
      .object({
        enabled: z.boolean(),
        passScore,
        /** How long the candidate has once they start. */
        minutes: z.number().int().min(10).max(240),
      })
      .strict()
      .default({ enabled: false, passScore: DEFAULT_PASS_SCORE, minutes: 60 }),
    hrQuestions: callQuestionsSchema,
  })
  .strict()
  .refine((c) => !c.hr.enabled || c.hrQuestions.length > 0, {
    message: 'Add at least one HR question to use the HR round',
    path: ['hrQuestions'],
  });
export type InterviewRounds = z.infer<typeof interviewRoundsSchema>;

/**
 * Standard HR questions to start from. They can be scored: yes/no questions
 * check availability and fit, open ones are rated against key points. Notice
 * period and pay are collected on the application form, so they aren't asked
 * again.
 */
export const suggestedHrQuestions: CallQuestion[] = [
  {
    id: 'hr-1',
    text: 'Can you briefly tell me about your current role and what you mainly work on?',
    answer_type: 'text',
    expected_answer: null,
    criterion_id: null,
    key_points: [
      'describes their current role clearly',
      'mentions their main responsibilities',
      'relevant to the kind of work in this job',
    ],
  },
  {
    id: 'hr-2',
    text: 'What are you looking for in your next role, and why are you interested in this one?',
    answer_type: 'text',
    expected_answer: null,
    criterion_id: null,
    key_points: [
      'gives a clear, constructive reason for a change',
      'shows interest in this role or company',
    ],
  },
  {
    id: 'hr-3',
    text: 'Are you comfortable with the location and the way of working for this role?',
    answer_type: 'yes_no',
    expected_answer: 'yes',
    criterion_id: null,
    key_points: [],
  },
  {
    id: 'hr-4',
    text: 'If you are selected, are you able to complete the next interview rounds over the coming week or two?',
    answer_type: 'yes_no',
    expected_answer: 'yes',
    criterion_id: null,
    key_points: [],
  },
  {
    id: 'hr-5',
    text: 'How do you usually handle a tight deadline when several things need your attention at once?',
    answer_type: 'text',
    expected_answer: null,
    criterion_id: null,
    key_points: [
      'prioritises the work',
      'communicates with the team or manager',
      'gives a concrete example or approach',
    ],
  },
];

export const defaultInterviewRounds = (): InterviewRounds => ({
  hr: { enabled: false, passScore: DEFAULT_PASS_SCORE },
  technical: {
    enabled: false,
    passScore: DEFAULT_PASS_SCORE,
    questionCount: 6,
  },
  coding: { enabled: false, passScore: DEFAULT_PASS_SCORE, minutes: 60 },
  hrQuestions: suggestedHrQuestions,
});

/** The rounds in force, in order. */
export function enabledRounds(config: InterviewRounds | null): {
  round: RoundNumber;
  name: string;
  passScore: number;
  /** The coding round: minutes allowed. */
  minutes?: number;
}[] {
  if (!config) return [];
  return [
    config.hr.enabled
      ? {
          round: 1 as const,
          name: roundNames[1],
          passScore: config.hr.passScore,
        }
      : null,
    config.technical.enabled
      ? {
          round: 2 as const,
          name: roundNames[2],
          passScore: config.technical.passScore,
        }
      : null,
    config.coding.enabled
      ? {
          round: 3 as const,
          name: roundNames[3],
          passScore: config.coding.passScore,
          minutes: config.coding.minutes,
        }
      : null,
  ].filter((r): r is NonNullable<typeof r> => r !== null);
}

/**
 * Whether a round's call was passed: at the pass mark or more, with no
 * deal-breaker answer. A call that couldn't be scored doesn't pass.
 */
export const roundPassed = (
  assessment: { score: number | null; deal_breaker: boolean },
  passMark: number,
) =>
  assessment.score !== null &&
  !assessment.deal_breaker &&
  assessment.score >= passMark;
