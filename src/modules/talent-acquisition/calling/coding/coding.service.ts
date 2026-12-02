import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { CallRecordingStorage, EmailPort } from '../../../../integrations';
import { audit } from '../../../../platform/audit/audit';
import { readConfig } from '../../../../platform/config';
import { DbClient, DbService } from '../../../../platform/database/db.service';
import { runWithTenant } from '../../../../platform/database/tenant-context';
import { Actor } from '../../../../shared/actor';
import {
  CODING_INVITE_DAYS,
  CodingProblem,
  JobCodingProblem,
  candidateView,
  codingLanguages,
  codingProblemSchema,
  jobCodingProblemSchema,
  type CodingLanguage,
  type CodingTest,
} from '../../../../shared/coding-problem';
import { OrganizationAiService } from '../../../organization-integrations/organization-ai';
import { aiSettings } from '../../../organization-integrations/organization-ai';
import {
  CodingDraftError,
  codingDraftJsonSchema,
  codingDraftPrompt,
  codingDraftSystemPrompt,
  normalizeCodingDraft,
} from './coding-draft';
import { TestResult, codingScore, gradeTests } from './coding-grader';
import { CodeSandbox, SandboxUnavailable } from './sandbox';

const digest = (token: string) =>
  createHash('sha256').update(token).digest('hex');
const INVITE_DAYS = CODING_INVITE_DAYS;
const MAX_CHUNK_BYTES = 900 * 1024;
const MAX_RECORDING_BYTES = 500 * 1024 * 1024;
const MAX_RUNS = 40;
const MAX_CODE_CHARS = 50_000;
/** A submission just after the deadline still counts (the last request in flight). */
const GRACE_SECONDS = 45;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
/**
 * Leaving the test (another tab or window) is allowed this many times in
 * all: the first time the candidate is warned, the last time the test ends.
 */
export const CODING_LEAVE_LIMIT = 2;
/** Two reports of one departure (the tab hid and the window blurred) count once. */
const LEAVE_DEBOUNCE_MS = 3000;

interface SessionRow {
  id: string;
  application_id: string;
  status: 'INVITED' | 'STARTED' | 'SUBMITTED' | 'EXPIRED';
  problem: unknown;
  minutes: number;
  invite_expires_at: Date;
  started_at: Date | null;
  deadline_at: Date | null;
  submitted_at: Date | null;
  language: CodingLanguage | null;
  code: string | null;
  runs: number;
  results: TestResult[] | null;
  score: number | null;
  recording_consent: boolean;
  email_status: 'PENDING' | 'SENT' | 'FAILED' | null;
  events: { type: string; at: string; detail?: string | number }[];
  recording_purged_at: Date | null;
  created_at: Date;
  over: boolean;
}
const sessionColumns = `id,application_id,status,problem,minutes,invite_expires_at,started_at,deadline_at,submitted_at,
  language,code,runs,results,score,recording_consent,email_status,events,recording_purged_at,created_at,
  (deadline_at IS NOT NULL AND now() > deadline_at + make_interval(secs => ${GRACE_SECONDS})) AS over`;

/** A finished test, for the round to act on. */
export interface CodingFinish {
  applicationId: string;
  /** null: the candidate never took the test. */
  score: number | null;
}

/**
 * Round 3, the coding test: the job's problem (AI-drafted, recruiter-approved),
 * a candidate's timed session (code run against test cases in the sandbox, the
 * screen recorded), and the staff views. Test code only ever runs in the
 * sandbox, and only once it has passed its self-test.
 */
@Injectable()
export class CodingService {
  private readonly logger = new Logger('CodingRound');

  constructor(
    private readonly db: DbService,
    private readonly ai: OrganizationAiService,
    private readonly sandbox: CodeSandbox,
    private readonly email: EmailPort,
    private readonly storage: CallRecordingStorage,
  ) {}

  // ---------------------------------------------------------------- sandbox

  /** The sandbox's last self-test; with `force`, runs it again. */
  async sandboxStatus(force = false) {
    return force
      ? this.sandbox.verify(true)
      : (this.sandbox.status() ?? this.sandbox.verify());
  }

  /** What the settings page shows: the self-test, and how long recordings are kept. */
  async sandboxView(force = false) {
    return {
      ...(await this.sandboxStatus(force)),
      recording_days: readConfig().CODING_RECORDING_DAYS,
    };
  }

  /** Whether code can be run now. */
  async sandboxReady() {
    return this.sandbox.verify();
  }

  // ------------------------------------------------------ the job's problem

  private async savedProblem(
    db: DbClient,
    tenantId: string,
    jobId: string,
  ): Promise<JobCodingProblem | null> {
    const row = await db.one<{ coding_problem: unknown }>(
      'SELECT coding_problem FROM jobs WHERE tenant_id=$1 AND id=$2',
      [tenantId, jobId],
    );
    if (!row) throw new NotFoundException('Job not found.');
    const parsed = jobCodingProblemSchema.safeParse(row.coding_problem);
    return parsed.success ? parsed.data : null;
  }

  async problem(actor: Actor, jobId: string) {
    return {
      problem: await this.savedProblem(this.db, actor.tenantId, jobId),
      sandbox: this.sandbox.status(),
    };
  }

  /** The job's approved problem for an application, or null. */
  async approvedProblem(tenantId: string, applicationId: string) {
    const row = await this.db.one<{ job_id: string }>(
      'SELECT job_id FROM applications WHERE tenant_id=$1 AND id=$2',
      [tenantId, applicationId],
    );
    if (!row) return null;
    const saved = await this.savedProblem(this.db, tenantId, row.job_id);
    return saved?.status === 'APPROVED' ? saved : null;
  }

  /** Saves the problem as a draft: any edit needs approving again. */
  async saveProblem(actor: Actor, jobId: string, problem: CodingProblem) {
    return this.db.transaction(async (tx) => {
      const previous = await this.savedProblem(tx, actor.tenantId, jobId);
      const saved: JobCodingProblem = {
        status: 'DRAFT',
        problem,
        ai_drafted: previous?.ai_drafted ?? false,
        approved_by: null,
        approved_at: null,
      };
      await tx.query(
        'UPDATE jobs SET coding_problem=$3 WHERE tenant_id=$1 AND id=$2',
        [actor.tenantId, jobId, JSON.stringify(saved)],
      );
      await audit(tx, actor, 'job.coding_problem_saved', 'job', jobId, {
        tests: problem.tests.length,
      });
      return saved;
    });
  }

  /** A recruiter approves the problem: only then do candidates get it. */
  async approve(actor: Actor, jobId: string) {
    return this.db.transaction(async (tx) => {
      const saved = await this.savedProblem(tx, actor.tenantId, jobId);
      if (!saved) throw new ConflictException('Add a coding problem first.');
      const approved: JobCodingProblem = {
        ...saved,
        status: 'APPROVED',
        approved_by: actor.userId,
        approved_at: new Date().toISOString(),
      };
      await tx.query(
        'UPDATE jobs SET coding_problem=$3 WHERE tenant_id=$1 AND id=$2',
        [actor.tenantId, jobId, JSON.stringify(approved)],
      );
      await audit(tx, actor, 'job.coding_problem_approved', 'job', jobId, {
        tests: saved.problem.tests.length,
      });
      return approved;
    });
  }

  /**
   * The AI drafts a problem from the job; HireAI runs its reference solution
   * on each input to get the expected outputs (so they aren't the AI's
   * guesses), and saves it as a draft for a recruiter to review.
   */
  async draft(actor: Actor, jobId: string, guidance?: string) {
    const job = await this.db.one<{
      title: string;
      department: string | null;
      description: string | null;
      screening_criteria: unknown;
    }>(
      'SELECT title,department,description,screening_criteria FROM jobs WHERE tenant_id=$1 AND id=$2',
      [actor.tenantId, jobId],
    );
    if (!job) throw new NotFoundException('Job not found.');
    const sandbox = await this.sandbox.verify();
    if (!sandbox.ok)
      throw new ConflictException(
        `The code sandbox isn’t ready, so an AI draft can’t be checked: ${sandbox.reason}`,
      );
    const skills = (
      Array.isArray(job.screening_criteria) ? job.screening_criteria : []
    )
      .map((c) => (c as { label?: unknown }).label)
      .filter((l): l is string => typeof l === 'string')
      .slice(0, 20);
    const request = {
      system: codingDraftSystemPrompt,
      prompt: codingDraftPrompt({
        title: job.title,
        department: job.department,
        description: job.description,
        skills,
        guidance,
      }),
      schema: codingDraftJsonSchema,
      schemaName: 'coding_problem',
    };
    let draftError: unknown = null;
    // Job content only, no candidate data: any enabled provider may draft.
    const connections = await this.ai
      .contentConnections(actor.tenantId)
      .catch(() => {
        throw new ConflictException(
          'No AI provider is enabled. An HR Admin can connect one in Integrations.',
        );
      });
    for (const connection of connections) {
      try {
        const reply = await connection.json(request);
        const draft = normalizeCodingDraft(reply.value);
        const tests = await this.expectedOutputs(
          draft.inputs,
          draft.reference_python,
        );
        if (tests.length < 5)
          throw new CodingDraftError(
            `only ${tests.length} inputs ran with the reference solution`,
          );
        const problem = codingProblemSchema.parse({
          title: draft.title,
          statement: draft.statement,
          input_format: draft.input_format,
          output_format: draft.output_format,
          constraints: draft.constraints,
          languages: [...codingLanguages],
          starter: {
            python: draft.starter_python,
            javascript: draft.starter_javascript,
          },
          tests,
        });
        const saved: JobCodingProblem = {
          status: 'DRAFT',
          problem,
          ai_drafted: true,
          approved_by: null,
          approved_at: null,
        };
        await this.db.transaction(async (tx) => {
          await tx.query(
            'UPDATE jobs SET coding_problem=$3 WHERE tenant_id=$1 AND id=$2',
            [actor.tenantId, jobId, JSON.stringify(saved)],
          );
          await audit(tx, actor, 'job.coding_problem_drafted', 'job', jobId, {
            provider: connection.provider,
            tests: problem.tests.length,
          });
        });
        return saved;
      } catch (error) {
        draftError = error;
        if (error instanceof SandboxUnavailable)
          throw new ConflictException(error.message);
        this.logger.warn(
          `A coding problem draft with ${connection.provider} failed${
            error instanceof CodingDraftError ? `: ${error.detail}` : ''
          }`,
        );
      }
    }
    throw new HttpException(
      draftError instanceof CodingDraftError
        ? 'The AI’s draft couldn’t be used. Try again, or write the problem yourself.'
        : 'The AI couldn’t draft a problem right now. Try again, or write it yourself.',
      502,
    );
  }

  /** Runs the reference solution on each input; inputs it can't answer are dropped. */
  private async expectedOutputs(
    inputs: string[],
    reference: string,
  ): Promise<CodingTest[]> {
    const tests: CodingTest[] = [];
    const seen = new Set<string>();
    for (const input of inputs) {
      if (seen.has(input)) continue;
      seen.add(input);
      const run = await this.sandbox.run('python', reference, input, {
        timeMs: 2000,
        memoryMb: 256,
      });
      if (run.status !== 'OK' || !run.stdout.trim()) continue;
      tests.push({
        id: `t${tests.length + 1}`,
        input,
        expected_output: run.stdout,
        // The first two are the samples candidates see.
        hidden: tests.length >= 2,
        weight: 1,
      });
    }
    return tests;
  }

  // --------------------------------------------------------------- invite

  /**
   * Gives a candidate their coding test and emails the link. Called once the
   * AI call has told them about the round, or by a recruiter to send a new link.
   */
  async invite(
    tenantId: string,
    applicationId: string,
    callRequestId: string | null,
    actorUserId: string | null,
  ) {
    const token = randomBytes(32).toString('base64url');
    const context = await this.db.one<{
      job_id: string;
      job_title: string;
      candidate_name: string;
      candidate_email: string;
      erased: boolean;
      organization: string;
      slug: string;
    }>(
      `SELECT a.job_id,j.title AS job_title,c.full_name AS candidate_name,c.email AS candidate_email,
         c.erased_at IS NOT NULL AS erased,t.name AS organization,t.slug
       FROM applications a
       JOIN jobs j ON j.tenant_id=a.tenant_id AND j.id=a.job_id
       JOIN candidates c ON c.tenant_id=a.tenant_id AND c.id=a.candidate_id
       JOIN tenants t ON t.id=a.tenant_id
       WHERE a.tenant_id=$1 AND a.id=$2`,
      [tenantId, applicationId],
    );
    if (!context) throw new NotFoundException('Application not found.');
    if (context.erased)
      throw new ConflictException('The candidate’s data was erased.');
    const saved = await this.savedProblem(this.db, tenantId, context.job_id);
    if (saved?.status !== 'APPROVED')
      throw new ConflictException(
        'Approve a coding problem for this job first (Jobs → Coding round).',
      );
    const rounds = (await aiSettings(this.db, tenantId)).interviewRounds;
    const minutes = rounds?.coding.minutes ?? 60;
    const expires = new Date(Date.now() + INVITE_DAYS * 86_400_000);
    const created = await this.db.transaction(async (tx) => {
      // A new link replaces one not used yet; a test in progress is left alone.
      if (
        await tx.one(
          "SELECT id FROM coding_sessions WHERE tenant_id=$1 AND application_id=$2 AND status='STARTED'",
          [tenantId, applicationId],
        )
      )
        throw new ConflictException(
          'The candidate is taking the test now: wait for them to finish.',
        );
      await tx.query(
        "UPDATE coding_sessions SET status='EXPIRED',updated_at=now() WHERE tenant_id=$1 AND application_id=$2 AND status='INVITED'",
        [tenantId, applicationId],
      );
      const row = await tx.one<{ id: string }>(
        `INSERT INTO coding_sessions(tenant_id,application_id,call_request_id,token_hash,problem,minutes,invite_expires_at,email_status)
         VALUES($1,$2,$3,$4,$5,$6,$7,'PENDING') RETURNING id`,
        [
          tenantId,
          applicationId,
          callRequestId,
          digest(token),
          JSON.stringify(saved.problem),
          minutes,
          expires,
        ],
      );
      // The round now waits for the test (a recruiter's new link reopens one
      // that ended below the pass mark; a passed round is never reopened).
      if (rounds?.coding.enabled)
        await tx.query(
          `INSERT INTO application_rounds(tenant_id,application_id,round,status,pass_score,call_request_id)
           VALUES($1,$2,3,'INVITED',$3,$4)
           ON CONFLICT (tenant_id,application_id,round) DO UPDATE SET status='INVITED',score=NULL,
             deal_breaker=false,pass_score=EXCLUDED.pass_score,
             call_request_id=coalesce(EXCLUDED.call_request_id,application_rounds.call_request_id),
             overridden_by=NULL,decided_at=NULL,updated_at=now()
           WHERE application_rounds.status<>'PASSED'`,
          [tenantId, applicationId, rounds.coding.passScore, callRequestId],
        );
      await audit(
        tx,
        { tenantId, userId: actorUserId },
        'coding.invited',
        'application',
        applicationId,
        { sessionId: row!.id, minutes },
      );
      return row!;
    });
    let sent = false;
    try {
      sent = await this.email.sendCodingTest({
        to: context.candidate_email,
        candidateName: context.candidate_name,
        organizationName: context.organization,
        organizationSlug: context.slug,
        jobTitle: context.job_title,
        minutes,
        recordingDays: readConfig().CODING_RECORDING_DAYS,
        token,
        expiresAt: expires,
      });
    } catch {
      /* Never expose SMTP errors or the link. */
    }
    const emailStatus = sent ? 'SENT' : 'FAILED';
    await this.db.query(
      'UPDATE coding_sessions SET email_status=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2',
      [tenantId, created.id, emailStatus],
    );
    return { id: created.id, emailStatus };
  }

  /** A recruiter sends the candidate a new link (no new call). */
  async resend(actor: Actor, applicationId: string) {
    if (
      !(await aiSettings(this.db, actor.tenantId)).interviewRounds?.coding
        .enabled
    )
      throw new ConflictException(
        'The coding round is off: an HR Admin can turn it on in Integrations → AI hiring tools.',
      );
    return this.invite(actor.tenantId, applicationId, null, actor.userId);
  }

  // ------------------------------------------------- the candidate's page

  private async tenant(slug: string) {
    const resolved = await this.db.one<{ id: string | null }>(
      'SELECT resolve_public_tenant($1) AS id',
      [slug],
    );
    const invalid = new NotFoundException(
      'This link is invalid or has expired.',
    );
    if (!resolved?.id || typeof slug !== 'string') throw invalid;
    return resolved.id;
  }

  /** Runs `work` for the session a candidate's link opens. */
  private async within<T>(
    slug: string,
    token: string,
    work: (tenantId: string, session: SessionRow) => Promise<T>,
  ): Promise<T> {
    if (!TOKEN.test(token))
      throw new NotFoundException('This link is invalid or has expired.');
    const tenantId = await this.tenant(slug);
    return runWithTenant(tenantId, async () => {
      const session = await this.db.one<SessionRow>(
        `SELECT ${sessionColumns} FROM coding_sessions WHERE tenant_id=$1 AND token_hash=$2`,
        [tenantId, digest(token)],
      );
      // Without a valid link, nothing is said about the organization.
      if (!session)
        throw new NotFoundException('This link is invalid or has expired.');
      const tenant = await this.db.one<{
        status: string;
        deleted_at: Date | null;
      }>('SELECT status,deleted_at FROM tenants WHERE id=$1', [tenantId]);
      if (!tenant || tenant.status === 'suspended' || tenant.deleted_at)
        throw new ForbiddenException('This organization is not available.');
      return work(tenantId, session);
    });
  }

  private problemOf(session: SessionRow): CodingProblem {
    return codingProblemSchema.parse(session.problem);
  }

  /** What the candidate's page shows: the test, and the problem once started. */
  async open(slug: string, token: string) {
    return this.within(slug, token, async (tenantId, session) => {
      const info = await this.db.one<{
        organization: string;
        job_title: string;
      }>(
        `SELECT t.name AS organization,j.title AS job_title FROM applications a
         JOIN jobs j ON j.tenant_id=a.tenant_id AND j.id=a.job_id JOIN tenants t ON t.id=a.tenant_id
         WHERE a.tenant_id=$1 AND a.id=$2`,
        [tenantId, session.application_id],
      );
      const expired =
        session.status === 'EXPIRED' ||
        (session.status === 'INVITED' &&
          session.invite_expires_at < new Date());
      const problem = this.problemOf(session);
      // Where the screen recording continues, if the page was reloaded mid-test.
      const parts = await this.db.one<{ next: number }>(
        'SELECT coalesce(max(seq)+1,0)::int AS next FROM coding_recording_chunks WHERE tenant_id=$1 AND session_id=$2',
        [tenantId, session.id],
      );
      return {
        status: expired ? 'EXPIRED' : session.status,
        organization: info?.organization ?? '',
        job_title: info?.job_title ?? '',
        minutes: session.minutes,
        languages: problem.languages,
        invite_expires_at: session.invite_expires_at,
        started_at: session.started_at,
        deadline_at: session.deadline_at,
        // The page's clock is set from the server's, never the candidate's.
        server_now: new Date().toISOString(),
        recording_days: readConfig().CODING_RECORDING_DAYS,
        next_part: parts?.next ?? 0,
        // The problem is shown only after Start, while the timer runs.
        problem:
          session.status === 'STARTED' && !session.over
            ? candidateView(problem)
            : null,
        code: session.status === 'STARTED' ? session.code : null,
        language: session.language,
        recording_consent: session.recording_consent,
        score: session.status === 'SUBMITTED' ? session.score : null,
      };
    });
  }

  /** The candidate clicks Start: the timer and the recording begin. */
  async start(
    slug: string,
    token: string,
    input: { language: CodingLanguage },
  ) {
    return this.within(slug, token, async (tenantId, session) => {
      const problem = this.problemOf(session);
      if (!problem.languages.includes(input.language))
        throw new BadRequestException('Choose one of the offered languages.');
      if (session.status === 'STARTED') return this.open(slug, token);
      if (
        session.status !== 'INVITED' ||
        session.invite_expires_at < new Date()
      )
        throw new ConflictException('This test can no longer be started.');
      // Never start a timer the candidate can't use: the runner must work.
      const sandbox = await this.sandbox.verify();
      if (!sandbox.ok)
        throw new ServiceUnavailableException(
          'The coding test isn’t available right now. Please try again later or contact the recruiter.',
        );
      const started = await this.db.one(
        `UPDATE coding_sessions SET status='STARTED',started_at=now(),deadline_at=now()+make_interval(mins => minutes),
           language=$3,recording_consent=true,updated_at=now()
         WHERE tenant_id=$1 AND id=$2 AND status='INVITED' RETURNING id`,
        [tenantId, session.id, input.language],
      );
      if (!started)
        throw new ConflictException('This test can no longer be started.');
      await audit(
        this.db,
        { tenantId, userId: null },
        'coding.started',
        'application',
        session.application_id,
        { sessionId: session.id },
      );
      return this.open(slug, token);
    });
  }

  private live(session: SessionRow) {
    if (session.status !== 'STARTED' || session.over)
      throw new ConflictException(
        session.status === 'SUBMITTED'
          ? 'The test was already submitted.'
          : 'The time for this test is over.',
      );
  }

  private checkCode(
    session: SessionRow,
    language: CodingLanguage,
    code: string,
  ) {
    if (!this.problemOf(session).languages.includes(language))
      throw new BadRequestException('Choose one of the offered languages.');
    if (code.length > MAX_CODE_CHARS)
      throw new BadRequestException('Your code is too long.');
  }

  /** Keeps the candidate's work, so a closed tab doesn't lose it. */
  async save(
    slug: string,
    token: string,
    input: { language: CodingLanguage; code: string },
  ) {
    return this.within(slug, token, async (tenantId, session) => {
      this.live(session);
      this.checkCode(session, input.language, input.code);
      await this.db.query(
        'UPDATE coding_sessions SET language=$3,code=$4,updated_at=now() WHERE tenant_id=$1 AND id=$2',
        [tenantId, session.id, input.language, input.code],
      );
      return { saved: true };
    });
  }

  /** Runs the code against the sample tests (the ones the candidate can see). */
  async run(
    slug: string,
    token: string,
    input: { language: CodingLanguage; code: string },
  ) {
    return this.within(slug, token, async (tenantId, session) => {
      this.live(session);
      this.checkCode(session, input.language, input.code);
      if (session.runs >= MAX_RUNS)
        throw new ConflictException(
          'You have used all your test runs. Submit when ready.',
        );
      const problem = this.problemOf(session);
      await this.db.query(
        'UPDATE coding_sessions SET language=$3,code=$4,runs=runs+1,updated_at=now() WHERE tenant_id=$1 AND id=$2',
        [tenantId, session.id, input.language, input.code],
      );
      try {
        const results = await gradeTests(
          this.sandbox,
          input.language,
          input.code,
          problem.tests.filter((t) => !t.hidden),
          { timeMs: problem.time_limit_ms, memoryMb: problem.memory_mb },
        );
        return { results, runs_left: MAX_RUNS - session.runs - 1 };
      } catch (error) {
        throw new ServiceUnavailableException(
          error instanceof SandboxUnavailable
            ? 'The code runner is busy or unavailable. Try again in a moment.'
            : 'The code runner failed. Try again in a moment.',
        );
      }
    });
  }

  /** Grades the code against every test and finishes the session. */
  async submit(
    slug: string,
    token: string,
    input: { language: CodingLanguage; code: string },
  ): Promise<{
    tenantId: string;
    applicationId: string;
    score: number;
    view: unknown;
  }> {
    return this.within(slug, token, async (tenantId, session) => {
      if (session.status === 'SUBMITTED')
        return {
          tenantId,
          applicationId: session.application_id,
          score: session.score ?? 0,
          view: { status: 'SUBMITTED', score: session.score },
          already: true,
        };
      this.live(session);
      this.checkCode(session, input.language, input.code);
      const problem = this.problemOf(session);
      let results: TestResult[];
      try {
        results = await gradeTests(
          this.sandbox,
          input.language,
          input.code,
          problem.tests,
          { timeMs: problem.time_limit_ms, memoryMb: problem.memory_mb },
        );
      } catch {
        throw new ServiceUnavailableException(
          'The code runner failed while grading. Submit again in a moment.',
        );
      }
      const score = codingScore(problem.tests, results);
      const done = await this.db.one(
        `UPDATE coding_sessions SET status='SUBMITTED',language=$3,code=$4,results=$5,score=$6,
           submitted_at=now(),updated_at=now()
         WHERE tenant_id=$1 AND id=$2 AND status='STARTED' RETURNING id`,
        [
          tenantId,
          session.id,
          input.language,
          input.code,
          JSON.stringify(results),
          score,
        ],
      );
      if (!done) throw new ConflictException('The test was already submitted.');
      await audit(
        this.db,
        { tenantId, userId: null },
        'coding.submitted',
        'application',
        session.application_id,
        { sessionId: session.id, score },
      );
      return {
        tenantId,
        applicationId: session.application_id,
        score,
        // What the candidate sees: that it was received, not how they did.
        view: { status: 'SUBMITTED' },
      };
    });
  }

  /** Facts about how the test went (tab switches, pastes, screen sharing): recorded, never judged. */
  async event(
    slug: string,
    token: string,
    input: { type: string; detail?: string | number },
  ) {
    return this.within(slug, token, async (tenantId, session) => {
      if (session.status !== 'STARTED' || session.over) return { saved: false };
      if (input.type === 'left_test') return this.left(tenantId, session);
      await this.db.query(
        `UPDATE coding_sessions SET events=events || $3::jsonb,updated_at=now()
         WHERE tenant_id=$1 AND id=$2 AND jsonb_array_length(events) < 500`,
        [
          tenantId,
          session.id,
          JSON.stringify([
            {
              type: input.type,
              at: new Date().toISOString(),
              detail: input.detail,
            },
          ]),
        ],
      );
      return { saved: true };
    });
  }

  /**
   * The candidate left the test window or tab. The first time they are warned;
   * at CODING_LEAVE_LIMIT the test ends and the code they last saved is graded.
   */
  private async left(
    tenantId: string,
    session: SessionRow,
  ): Promise<{
    saved: boolean;
    ended: boolean;
    warnings_left: number;
    finish?: CodingFinish & { tenantId: string };
  }> {
    const leaves = session.events.filter((e) => e.type === 'left_test');
    const last = leaves.at(-1);
    if (last && Date.now() - Date.parse(last.at) < LEAVE_DEBOUNCE_MS)
      return {
        saved: false,
        ended: false,
        warnings_left: Math.max(0, CODING_LEAVE_LIMIT - leaves.length),
      };
    const count = leaves.length + 1;
    const ending = count >= CODING_LEAVE_LIMIT;
    // Ending: the time is over at once, so nothing more is accepted from the page.
    const updated = await this.db.one(
      `UPDATE coding_sessions SET events=events || $3::jsonb,
         deadline_at=CASE WHEN $4 THEN least(deadline_at, now() - make_interval(secs => ${GRACE_SECONDS + 1})) ELSE deadline_at END,
         updated_at=now()
       WHERE tenant_id=$1 AND id=$2 AND status='STARTED' RETURNING id`,
      [
        tenantId,
        session.id,
        JSON.stringify([
          { type: 'left_test', at: new Date().toISOString(), detail: count },
        ]),
        ending,
      ],
    );
    if (!updated || !ending)
      return {
        saved: !!updated,
        ended: false,
        warnings_left: CODING_LEAVE_LIMIT - count,
      };
    await audit(
      this.db,
      { tenantId, userId: null },
      'coding.ended_for_leaving',
      'application',
      session.application_id,
      { sessionId: session.id, leaves: count },
    );
    // Graded now if the runner can; otherwise the next housekeeping run does it.
    const finish = await this.gradeSaved(
      tenantId,
      session,
      'ended_for_leaving',
    );
    return {
      saved: true,
      ended: true,
      warnings_left: 0,
      ...(finish ? { finish: { ...finish, tenantId } } : {}),
    };
  }

  /**
   * Grades the code a candidate last saved and closes the test. null if the
   * runner failed (the test stays open for the next housekeeping run).
   */
  private async gradeSaved(
    tenantId: string,
    session: SessionRow,
    reason: 'auto_submitted' | 'ended_for_leaving',
  ): Promise<CodingFinish | null> {
    const problem = this.problemOf(session);
    let results: TestResult[] = [];
    let score = 0;
    if (session.code && session.language) {
      try {
        results = await gradeTests(
          this.sandbox,
          session.language,
          session.code,
          problem.tests,
          { timeMs: problem.time_limit_ms, memoryMb: problem.memory_mb },
        );
        score = codingScore(problem.tests, results);
      } catch {
        return null;
      }
    }
    const done = await this.db.one(
      `UPDATE coding_sessions SET status='SUBMITTED',results=$3,score=$4,submitted_at=now(),
         events=events || $5::jsonb,updated_at=now()
       WHERE tenant_id=$1 AND id=$2 AND status='STARTED' RETURNING id`,
      [
        tenantId,
        session.id,
        JSON.stringify(results),
        score,
        JSON.stringify([{ type: reason, at: new Date().toISOString() }]),
      ],
    );
    return done ? { applicationId: session.application_id, score } : null;
  }

  /** One part of the screen recording, in order. Sending a part again changes nothing. */
  async chunk(slug: string, token: string, seq: number, bytes: Buffer) {
    return this.within(slug, token, async (tenantId, session) => {
      if (session.status !== 'STARTED' || !session.recording_consent)
        throw new ConflictException('Recording isn’t on for this test.');
      if (!bytes.length || bytes.length > MAX_CHUNK_BYTES)
        throw new BadRequestException('That recording part is too large.');
      if (
        await this.db.one(
          'SELECT 1 FROM coding_recording_chunks WHERE tenant_id=$1 AND session_id=$2 AND seq=$3',
          [tenantId, session.id, seq],
        )
      )
        return { saved: true };
      const total = await this.db.one<{ bytes: string }>(
        'SELECT coalesce(sum(bytes),0)::text AS bytes FROM coding_recording_chunks WHERE tenant_id=$1 AND session_id=$2',
        [tenantId, session.id],
      );
      if (Number(total!.bytes) + bytes.length > MAX_RECORDING_BYTES)
        throw new ConflictException('The recording is too large.');
      const key = `${tenantId}/${randomUUID()}`;
      const version = await this.storage.put(key, bytes, 'video/webm');
      try {
        await this.db.query(
          `INSERT INTO coding_recording_chunks(tenant_id,session_id,seq,object_key,version_id,bytes)
           VALUES($1,$2,$3,$4,$5,$6)`,
          [tenantId, session.id, seq, key, version ?? null, bytes.length],
        );
      } catch (error) {
        await this.storage
          .delete(key, version ?? undefined)
          .catch(() => undefined);
        // A part sent twice at once: the first one stays.
        if ((error as { code?: string }).code === '23505')
          return { saved: true };
        throw error;
      }
      return { saved: true };
    });
  }

  // ------------------------------------------------------------ staff views

  /** The application's latest coding test, for the recruiter. */
  async forApplication(actor: Actor, applicationId: string) {
    const session = await this.db.one<SessionRow & { job_title: string }>(
      `SELECT ${sessionColumns},
         (SELECT j.title FROM applications a JOIN jobs j ON j.tenant_id=a.tenant_id AND j.id=a.job_id
           WHERE a.tenant_id=s.tenant_id AND a.id=s.application_id) AS job_title
       FROM coding_sessions s WHERE s.tenant_id=$1 AND s.application_id=$2
       ORDER BY s.created_at DESC LIMIT 1`,
      [actor.tenantId, applicationId],
    );
    // Whether round 3 is on, so the page knows to offer a first test link.
    const coding_round =
      (await aiSettings(this.db, actor.tenantId)).interviewRounds?.coding
        .enabled === true;
    if (!session) return { session: null, coding_round };
    const chunks = await this.db.one<{ chunks: number; bytes: string }>(
      'SELECT count(*)::int AS chunks,coalesce(sum(bytes),0)::text AS bytes FROM coding_recording_chunks WHERE tenant_id=$1 AND session_id=$2',
      [actor.tenantId, session.id],
    );
    const problem = this.problemOf(session);
    const kept = new Date(
      new Date(
        session.submitted_at ?? session.deadline_at ?? session.created_at,
      ).getTime() +
        readConfig().CODING_RECORDING_DAYS * 86_400_000,
    );
    return {
      coding_round,
      session: {
        id: session.id,
        status: session.status,
        email_status: session.email_status,
        title: problem.title,
        minutes: session.minutes,
        invite_expires_at: session.invite_expires_at,
        started_at: session.started_at,
        deadline_at: session.deadline_at,
        submitted_at: session.submitted_at,
        language: session.language,
        code: session.code,
        runs: session.runs,
        score: session.score,
        results: session.results,
        tests: problem.tests.length,
        events: session.events,
        recording: {
          consent: session.recording_consent,
          chunks: chunks!.chunks,
          bytes: Number(chunks!.bytes),
          purged: !!session.recording_purged_at,
          delete_after: kept.toISOString(),
        },
      },
    };
  }

  /** The recording's parts in order, to stream to a recruiter. */
  async recordingParts(actor: Actor, sessionId: string) {
    const parts = await this.db.query<{
      object_key: string;
      version_id: string | null;
      bytes: number;
    }>(
      `SELECT object_key,version_id,bytes FROM coding_recording_chunks
       WHERE tenant_id=$1 AND session_id=$2 ORDER BY seq`,
      [actor.tenantId, sessionId],
    );
    if (!parts.length)
      throw new NotFoundException('There is no recording for this test.');
    await audit(
      this.db,
      actor,
      'coding.recording_viewed',
      'coding_session',
      sessionId,
    );
    return parts;
  }

  async readPart(part: { object_key: string; version_id: string | null }) {
    return this.storage.get(part.object_key, part.version_id ?? undefined);
  }

  // ------------------------------------------------------------ maintenance

  /**
   * Finishes tests whose time ran out (grading the code last saved) and
   * expires links never used, for one organization. Returns what the round
   * needs to hear about.
   */
  async sweep(tenantId: string): Promise<CodingFinish[]> {
    const finished: CodingFinish[] = [];
    const due = await this.db.query<SessionRow>(
      `SELECT ${sessionColumns} FROM coding_sessions
       WHERE tenant_id=$1 AND status='STARTED'
         AND now() > deadline_at + make_interval(secs => ${GRACE_SECONDS}) LIMIT 20`,
      [tenantId],
    );
    for (const session of due) {
      const leaves = session.events.filter((e) => e.type === 'left_test');
      // A runner failure leaves it for the next sweep.
      const done = await this.gradeSaved(
        tenantId,
        session,
        leaves.length >= CODING_LEAVE_LIMIT
          ? 'ended_for_leaving'
          : 'auto_submitted',
      );
      if (done) finished.push(done);
    }
    const expired = await this.db.query<{ application_id: string }>(
      `UPDATE coding_sessions SET status='EXPIRED',updated_at=now()
       WHERE tenant_id=$1 AND status='INVITED' AND invite_expires_at < now() RETURNING application_id`,
      [tenantId],
    );
    for (const row of expired)
      finished.push({ applicationId: row.application_id, score: null });
    return finished;
  }

  /** Deletes screen recordings kept past the retention period. */
  async purge(tenantId: string): Promise<number> {
    const days = readConfig().CODING_RECORDING_DAYS;
    const old = await this.db.query<{ id: string }>(
      `SELECT id FROM coding_sessions
       WHERE tenant_id=$1 AND recording_purged_at IS NULL
         AND coalesce(submitted_at,deadline_at,created_at) < now() - make_interval(days => $2)
         AND EXISTS(SELECT 1 FROM coding_recording_chunks c WHERE c.tenant_id=coding_sessions.tenant_id AND c.session_id=coding_sessions.id)
       LIMIT 50`,
      [tenantId, days],
    );
    for (const session of old) await this.deleteRecording(tenantId, session.id);
    return old.length;
  }

  /** Removes a test's recording from storage and the database. */
  async deleteRecording(tenantId: string, sessionId: string) {
    const parts = await this.db.query<{
      object_key: string;
      version_id: string | null;
    }>(
      'SELECT object_key,version_id FROM coding_recording_chunks WHERE tenant_id=$1 AND session_id=$2',
      [tenantId, sessionId],
    );
    for (const part of parts)
      await this.storage
        .delete(part.object_key, part.version_id ?? undefined)
        .catch(() =>
          this.logger.warn(
            'A recording part couldn’t be deleted; reconcile private storage',
          ),
        );
    await this.db.transaction(async (tx) => {
      await tx.query(
        'DELETE FROM coding_recording_chunks WHERE tenant_id=$1 AND session_id=$2',
        [tenantId, sessionId],
      );
      await tx.query(
        'UPDATE coding_sessions SET recording_purged_at=now(),updated_at=now() WHERE tenant_id=$1 AND id=$2',
        [tenantId, sessionId],
      );
    });
  }
}
