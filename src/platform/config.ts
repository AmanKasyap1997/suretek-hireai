import { z } from 'zod';

const postgresUrlSchema = z
  .string()
  .url()
  .refine((value) => /^postgres(ql)?:/.test(value));

const schema = z
  .object({
    EMAIL_ADAPTER: z.enum(['disabled', 'log', 'smtp']).default('log'),
    INVITATION_TTL_SECONDS: z.coerce
      .number()
      .int()
      .min(60)
      .max(604800)
      .default(604800),
    EMAIL_DISABLED_ACKNOWLEDGED: z.enum(['true', 'false']).default('false'),
    PUBLIC_WEB_BASE_URL: z.string().url().optional(),
    SMTP_HOST: z.string().min(1).optional(),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
    SMTP_SECURE: z.enum(['true', 'false']).default('false'),
    SMTP_USER: z.string().min(1).optional(),
    SMTP_PASSWORD: z.string().min(1).optional(),
    SMTP_FROM: z.email().optional(),
    SMTP_TIMEOUT_MS: z.coerce.number().int().min(100).max(30000).default(10000),
    /**
     * The API's public HTTPS origin. The phone provider calls HireAI back at
     * this address while placing AI calls (a tunnel URL in development).
     */
    PUBLIC_API_BASE_URL: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().url().optional(),
    ),
    /** How often due AI calls are dialed; 0 turns dialing off. */
    CALL_DISPATCH_INTERVAL_SECONDS: z.coerce
      .number()
      .int()
      .min(0)
      .max(3600)
      .optional(),
    CALL_MAX_SECONDS: z.coerce.number().int().min(60).max(1800).default(600),
    CALL_RING_SECONDS: z.coerce.number().int().min(10).max(120).default(30),
    CALL_RETRY_MINUTES: z.coerce.number().int().min(5).max(10080).default(120),
    CALL_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(3),
    /** Calls an organization may have on the line at once. */
    CALL_MAX_CONCURRENT: z.coerce.number().int().min(1).max(20).default(2),
    GEMINI_LIVE_MODEL: z
      .string()
      .trim()
      .regex(/^[a-z0-9.-]{3,100}$/)
      .default('gemini-2.5-flash-native-audio-preview-12-2025'),
    GEMINI_LIVE_VOICE: z
      .string()
      .trim()
      .regex(/^[A-Za-z-]{2,40}$/)
      .default('Kore'),
    OPENAI_REALTIME_MODEL: z
      .string()
      .trim()
      .regex(/^[a-z0-9.-]{3,100}$/)
      .default('gpt-realtime'),
    OPENAI_REALTIME_VOICE: z
      .string()
      .trim()
      .regex(/^[a-z]{2,40}$/)
      .default('marin'),
    MALWARE_SCANNER: z.enum(['clamav', 'pending']).optional(),
    CLAMAV_HOST: z.string().min(1).default('127.0.0.1'),
    CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
    CLAMAV_TIMEOUT_MS: z.coerce.number().int().min(100).max(8000).default(5000),
    /**
     * Where candidates' coding-test code runs. off: nowhere (the coding round
     * can't run code). bwrap: in a bubblewrap sandbox that must pass its
     * self-test first (deploy/sandbox/README.md).
     */
    CODE_SANDBOX: z.enum(['off', 'bwrap']).default('off'),
    /** An unprivileged OS user the sandbox runs as, via sudo (required in production). */
    CODE_SANDBOX_USER: z
      .string()
      .trim()
      .regex(/^[a-z_][a-z0-9_-]{0,31}$/)
      .optional(),
    CODE_SANDBOX_PYTHON: z.string().min(1).default('/usr/bin/python3'),
    /** The Node.js binary candidates' JavaScript runs on (readable by the sandbox user). */
    CODE_SANDBOX_NODE: z.string().min(1).optional(),
    CODE_SANDBOX_MAX_PARALLEL: z.coerce.number().int().min(1).max(8).default(2),
    /** Screen recordings and coding tests are deleted after this many days. */
    CODING_RECORDING_DAYS: z.coerce.number().int().min(1).max(90).default(15),
    DOCUMENT_SCAN_MAX_ATTEMPTS: z.coerce
      .number()
      .int()
      .min(1)
      .max(10)
      .default(3),
    RESUME_STORAGE_ALLOW_LOCAL_IN_PRODUCTION: z
      .enum(['true', 'false'])
      .default('false'),
    CAPTCHA_PROVIDER: z.enum(['disabled', 'turnstile']).default('disabled'),
    CAPTCHA_DISABLED_ACKNOWLEDGED: z.enum(['true', 'false']).default('false'),
    TURNSTILE_SECRET_KEY: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(1).optional(),
    ),
    /** Public widget key for HireAI's hosted apply page (not a secret). */
    TURNSTILE_SITE_KEY: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(1).max(200).optional(),
    ),
    TURNSTILE_EXPECTED_HOSTNAME: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(1).optional(),
    ),
    TURNSTILE_EXPECTED_ACTION: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(1).optional(),
    ),
    TURNSTILE_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(10000)
      .default(5000),
    CONTACT_VERIFICATION_TTL_SECONDS: z.coerce
      .number()
      .int()
      .min(60)
      .max(86400)
      .default(1800),
    INTAKE_NOTICE_VERSION: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .default('2026-11-v1'),
    INTAKE_IP_LIMIT: z.coerce.number().int().min(1).max(10000).default(20),
    INTAKE_EMAIL_LIMIT: z.coerce.number().int().min(1).max(100).default(5),
    INTAKE_WINDOW_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .max(86400)
      .default(3600),
    CANDIDATE_RETENTION_DAYS: z.coerce
      .number()
      .int()
      .min(1)
      .max(36500)
      .default(365),
    RESUME_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(1)
      .max(10 * 1024 * 1024)
      .default(5 * 1024 * 1024),
    RESUME_STORAGE: z.enum(['local', 's3']).default('local'),
    RESUME_STORAGE_ROOT: z.string().min(1).default('var/private/resumes'),
    S3_ENDPOINT: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().url().optional(),
    ),
    S3_BUCKET: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z
        .string()
        .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)
        .optional(),
    ),
    S3_REGION: z
      .string()
      .regex(/^[a-z0-9-]+$/)
      .default('us-east-1'),
    S3_ACCESS_KEY_ID: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(1).optional(),
    ),
    S3_SECRET_ACCESS_KEY: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(1).optional(),
    ),
    S3_SESSION_TOKEN: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z.string().min(1).optional(),
    ),
    OFFER_MAKER_CHECKER: z.enum(['true', 'false']).optional(),
    NODE_ENV: z
      .enum(['development', 'test', 'production'])
      .default('development'),
    DATABASE_URL: postgresUrlSchema,
    // Migration scripts enforce this in production. The API never needs owner credentials.
    DATABASE_MIGRATION_URL: postgresUrlSchema.optional(),
    JWT_SECRET: z
      .string()
      .min(32)
      .refine(
        (v) => !/change|replace|placeholder/i.test(v),
        'Generate a random JWT_SECRET',
      ),
    JWT_EXPIRES_IN_SECONDS: z.coerce
      .number()
      .int()
      .min(60)
      .max(86400)
      .default(900),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    HOST: z.string().default('0.0.0.0'),
    CORS_ORIGINS: z.string().default('http://localhost:5173'),
    PGSSLMODE: z.enum(['disable', 'require']).default('disable'),
    SWAGGER_ENABLED: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    TRUST_PROXY: z
      .string()
      .regex(
        /^(?:false|0|[1-9]\d*)$/,
        'Use false or an integer number of proxy hops',
      )
      .default('false')
      .transform((value) => (value === 'false' ? false : Number(value)))
      .refine(
        (value) => value === false || Number.isSafeInteger(value),
        'Proxy hops must be a nonnegative safe integer',
      ),
  })
  .transform((config) => ({
    ...config,
    OFFER_MAKER_CHECKER:
      config.OFFER_MAKER_CHECKER === undefined
        ? config.NODE_ENV === 'production'
        : config.OFFER_MAKER_CHECKER === 'true',
    SWAGGER_ENABLED: config.SWAGGER_ENABLED ?? config.NODE_ENV !== 'production',
  }));
export type AppConfig = z.infer<typeof schema>;
export function readConfig(): AppConfig {
  const result = schema.safeParse(process.env);
  if (!result.success) {
    throw new Error(
      `Invalid environment: ${result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  const cfg = result.data;
  if (cfg.NODE_ENV === 'production') {
    if (
      cfg.EMAIL_ADAPTER !== 'smtp' &&
      cfg.EMAIL_DISABLED_ACKNOWLEDGED !== 'true'
    )
      throw new Error(
        'Production requires SMTP email or EMAIL_DISABLED_ACKNOWLEDGED=true',
      );
    if (!cfg.MALWARE_SCANNER)
      throw new Error('Production requires explicit MALWARE_SCANNER');
    if (
      cfg.CAPTCHA_PROVIDER === 'disabled' &&
      cfg.CAPTCHA_DISABLED_ACKNOWLEDGED !== 'true'
    )
      throw new Error(
        'Production requires CAPTCHA adapter or CAPTCHA_DISABLED_ACKNOWLEDGED=true',
      );
    if (
      cfg.RESUME_STORAGE !== 's3' &&
      cfg.RESUME_STORAGE_ALLOW_LOCAL_IN_PRODUCTION !== 'true'
    )
      throw new Error(
        'Production resumes require private S3 storage or explicit persistent-local override',
      );
  }
  if (
    cfg.EMAIL_ADAPTER === 'smtp' &&
    (!cfg.SMTP_HOST ||
      !cfg.SMTP_USER ||
      !cfg.SMTP_PASSWORD ||
      !cfg.SMTP_FROM ||
      !cfg.PUBLIC_WEB_BASE_URL)
  )
    throw new Error(
      'SMTP requires host, authentication, sender and PUBLIC_WEB_BASE_URL',
    );
  if (cfg.PUBLIC_WEB_BASE_URL) {
    const url = new URL(cfg.PUBLIC_WEB_BASE_URL);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/' ||
      !['https:', 'http:'].includes(url.protocol) ||
      (cfg.NODE_ENV === 'production' && url.protocol !== 'https:')
    )
      throw new Error(
        'PUBLIC_WEB_BASE_URL must be an HTTPS origin in production',
      );
  }
  if (cfg.PUBLIC_API_BASE_URL) {
    const url = new URL(cfg.PUBLIC_API_BASE_URL);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/' ||
      url.protocol !== 'https:'
    )
      throw new Error('PUBLIC_API_BASE_URL must be an HTTPS origin');
  }
  if (cfg.CAPTCHA_PROVIDER === 'turnstile' && !cfg.TURNSTILE_SECRET_KEY)
    throw new Error('Turnstile requires TURNSTILE_SECRET_KEY');
  if (cfg.RESUME_STORAGE === 's3') {
    if (
      !cfg.S3_ENDPOINT ||
      !cfg.S3_BUCKET ||
      !cfg.S3_ACCESS_KEY_ID ||
      !cfg.S3_SECRET_ACCESS_KEY
    )
      throw new Error('S3 storage requires endpoint, bucket and credentials');
    const endpoint = new URL(cfg.S3_ENDPOINT);
    if (
      !['http:', 'https:'].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash ||
      endpoint.pathname !== '/'
    )
      throw new Error('S3_ENDPOINT must be an HTTP(S) origin');
    if (cfg.NODE_ENV === 'production' && endpoint.protocol !== 'https:')
      throw new Error('Production S3_ENDPOINT must use HTTPS');
  }

  for (const origin of cfg.CORS_ORIGINS.split(',').filter(Boolean)) {
    if (new URL(origin).origin !== origin || origin === '*')
      throw new Error('CORS_ORIGINS must contain exact origins');
  }
  return cfg;
}
