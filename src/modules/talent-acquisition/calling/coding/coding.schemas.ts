import { z } from 'zod';
import { codingLanguages } from '../../../../shared/coding-problem';

/** An organization's slug, as in its public links. */
export const codingSlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);

/** The secret in a candidate's link. */
export const codingTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const language = z.enum(codingLanguages);

export const codingOpenSchema = z.object({ token: codingTokenSchema }).strict();

export const codingStartSchema = z
  .object({ token: codingTokenSchema, language })
  .strict();

export const codingCodeSchema = z
  .object({
    token: codingTokenSchema,
    language,
    code: z.string().max(50_000),
  })
  .strict();

/** What the page reports about the test: facts for the recruiter, never a verdict. */
export const codingEventTypes = [
  'tab_hidden',
  'tab_visible',
  'window_blur',
  'window_focus',
  'paste',
  'copy',
  'screen_share_started',
  'screen_share_stopped',
  'fullscreen_exit',
  // Counted: the first is a warning, the second ends the test.
  'left_test',
] as const;

export const codingEventSchema = z
  .object({
    token: codingTokenSchema,
    type: z.enum(codingEventTypes),
    detail: z.union([z.string().max(200), z.number()]).optional(),
  })
  .strict();

export const codingDraftRequestSchema = z
  .object({ guidance: z.string().trim().max(1000).optional() })
  .strict();
