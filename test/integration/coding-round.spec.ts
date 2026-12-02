import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { EmailPort } from '../../src/integrations';
import type { CodingTestEmail } from '../../src/integrations/email';
import { OrganizationAiService } from '../../src/modules/organization-integrations/organization-ai';
import { suggestedHrQuestions } from '../../src/modules/organization-integrations/interview-rounds';
import { encryptSecret } from '../../src/modules/super-admin/secrets';
import {
  CallAssessmentService,
  CallRecordsService,
  CallingClock,
  CodeSandbox,
  CodingService,
  HiringAutomationService,
  type RunResult,
} from '../../src/modules/talent-acquisition';
import { runWithTenant } from '../../src/platform/database/tenant-context';
import { ApplicationStage, ConsentScope } from '../../src/shared/enums';
import { api, useApiFixture } from '../helpers/api-fixtures';

const START = new Date('2026-01-01T10:00:00Z');

const sum = (stdin: string) =>
  `${stdin
    .trim()
    .split(/\s+/)
    .reduce((total, n) => total + Number(n), 0)}\n`;

/**
 * Stand-ins for real programs: the code a "candidate" sends is the name of
 * one of these. The real sandbox is tested in code-sandbox.spec.ts.
 */
const programs: Record<string, (stdin: string) => Partial<RunResult>> = {
  // Right on every test.
  SUM: (i) => ({ stdout: sum(i) }),
  // Right on every test but the last (5 of 6).
  MOSTLY: (i) => ({ stdout: i.startsWith('100') ? '0\n' : sum(i) }),
  // Right on the first three tests (3 of 6).
  HALF: (i) => ({
    stdout: ['1 2', '2 3', '10 20'].includes(i.trim()) ? sum(i) : 'x\n',
  }),
  CRASH: () => ({ status: 'RUNTIME_ERROR', stderr: 'Traceback: boom' }),
};

const problem = {
  title: 'Add two numbers',
  statement:
    'Read two integers from standard input and print their sum on one line.',
  input_format: 'One line: two integers a and b.',
  output_format: 'One line: a + b.',
  constraints: '0 <= a, b <= 1000',
  languages: ['python', 'javascript'],
  starter: { python: 'a, b = map(int, input().split())\n# TODO\n' },
  tests: [
    { id: 't1', input: '1 2\n', expected_output: '3\n', hidden: false },
    { id: 't2', input: '2 3\n', expected_output: '5\n', hidden: false },
    { id: 't3', input: '10 20\n', expected_output: '30\n', hidden: true },
    { id: 't4', input: '0 0\n', expected_output: '0\n', hidden: true },
    { id: 't5', input: '5 5\n', expected_output: '10\n', hidden: true },
    { id: 't6', input: '100 200\n', expected_output: '300\n', hidden: true },
  ],
};

describe('Coding round (round 3)', () => {
  const f = useApiFixture();
  let slug: string;
  let sent: CodingTestEmail[];
  const ready = {
    ok: true,
    checked_at: START.toISOString(),
    reason: null,
    checks: [],
  };

  beforeAll(async () => {
    process.env.INTEGRATION_ENCRYPTION_KEY ??= 'ab'.repeat(32);
    process.env.PUBLIC_API_BASE_URL = 'https://hireai.example.test';
    slug = (
      await f.pool.query('SELECT slug FROM tenants WHERE id=$1', [f.tenantA])
    ).rows[0].slug;
    // A phone connection, so a call attempt can be recorded for the hook test.
    const { rows } = await f.pool.query(
      `INSERT INTO integration_providers(provider,tenant_id,enabled,updated_by) VALUES('plivo',$1,true,$2)
       ON CONFLICT(provider) DO UPDATE SET enabled=true,tenant_id=EXCLUDED.tenant_id,updated_by=EXCLUDED.updated_by
       RETURNING revision`,
      [f.tenantA, f.adminA.id],
    );
    // The AI voice provider calling needs (the Integrations page checks it).
    const google = await f.pool.query(
      `INSERT INTO integration_providers(provider,tenant_id,enabled,updated_by) VALUES('google_ai',$1,true,$2)
       ON CONFLICT(provider) DO UPDATE SET enabled=true,tenant_id=EXCLUDED.tenant_id,updated_by=EXCLUDED.updated_by
       RETURNING revision`,
      [f.tenantA, f.adminA.id],
    );
    await f.pool.query(
      `INSERT INTO integration_configs(tenant_id,organization_id,scope,provider,environment,method,status,encrypted_credentials,credential_hint,provider_revision,updated_by)
       VALUES($1,$1,'organization','google_ai','sandbox','api_key','enabled',$2,'****test',$3,$4)`,
      [
        f.tenantA,
        encryptSecret(
          JSON.stringify({ apiKey: 'fake-google-key' }),
          `organization:${f.tenantA}:google_ai:sandbox`,
        ),
        google.rows[0].revision,
        f.adminA.id,
      ],
    );
    await f.pool.query(
      `INSERT INTO integration_configs(tenant_id,organization_id,scope,provider,environment,method,status,encrypted_credentials,credential_hint,provider_revision,updated_by)
       VALUES($1,$1,'organization','plivo','sandbox','account_token','enabled',$2,'****test',$3,$4)`,
      [
        f.tenantA,
        encryptSecret(
          JSON.stringify({
            authId: 'MAINTEGRATIONTEST000',
            authToken: 'a'.repeat(32),
            phoneNumber: '+918045671234',
          }),
          `organization:${f.tenantA}:plivo:sandbox`,
        ),
        rows[0].revision,
        f.adminA.id,
      ],
    );
  });

  afterAll(() => {
    delete process.env.PUBLIC_API_BASE_URL;
  });

  const roundsBody = (over: Record<string, unknown> = {}) => ({
    hr: { enabled: false, passScore: 70 },
    technical: { enabled: false, passScore: 70, questionCount: 4 },
    coding: { enabled: true, passScore: 70, minutes: 30 },
    hrQuestions: suggestedHrQuestions,
    ...over,
  });
  const put = (path: string, body: unknown, token = f.tokenA) =>
    request(f.app!.getHttpServer())
      .put(`${api}${path}`)
      .auth(token, { type: 'bearer' })
      .send(body as object);
  const setRounds = (over: Record<string, unknown> = {}) =>
    put('/organization/ai-settings/rounds', roundsBody(over)).expect(200);

  beforeEach(async () => {
    sent = [];
    await f.pool.query(
      'UPDATE organization_ai_settings SET interview_rounds=NULL WHERE tenant_id=$1',
      [f.tenantA],
    );
    jest.spyOn(f.app!.get(CallingClock), 'now').mockReturnValue(START);
    jest
      .spyOn(f.app!.get(CallAssessmentService), 'queue')
      .mockImplementation(() => undefined);
    jest
      .spyOn(f.app!.get(EmailPort), 'sendCodingTest')
      .mockImplementation((m) => {
        sent.push(m);
        return Promise.resolve(true);
      });
    const sandbox = f.app!.get(CodeSandbox);
    jest.spyOn(sandbox, 'status').mockReturnValue(ready);
    jest.spyOn(sandbox, 'verify').mockResolvedValue(ready);
    jest.spyOn(sandbox, 'run').mockImplementation((_language, code, stdin) => {
      const program = programs[code.split(/\s/)[0]];
      return Promise.resolve({
        status: 'OK',
        stdout: '',
        stderr: '',
        exitCode: 0,
        timeMs: 5,
        ...(program ? program(stdin) : { stdout: 'unknown program\n' }),
      } as RunResult);
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const row = async (sql: string, params: unknown[]) =>
    (await f.pool.query(sql, params)).rows[0];
  const roundRow = (applicationId: string) =>
    row(
      'SELECT * FROM application_rounds WHERE tenant_id=$1 AND application_id=$2 AND round=3',
      [f.tenantA, applicationId],
    );
  const session = (applicationId: string) =>
    row(
      'SELECT * FROM coding_sessions WHERE tenant_id=$1 AND application_id=$2 ORDER BY created_at DESC LIMIT 1',
      [f.tenantA, applicationId],
    );
  const stage = async (applicationId: string) =>
    (
      await row('SELECT stage FROM applications WHERE tenant_id=$1 AND id=$2', [
        f.tenantA,
        applicationId,
      ])
    ).stage;

  /** A shortlisted candidate who agreed to be called, for a job with an approved problem. */
  async function callable(approved = true) {
    const ids = await f.scenario();
    await f.pool.query(
      'UPDATE candidates SET phone=$3 WHERE tenant_id=$1 AND id=$2',
      [f.tenantA, ids.candidateId, '+919876543210'],
    );
    await f
      .authorized('post', `/candidates/${ids.candidateId}/consents`)
      .send({ scope: ConsentScope.CALL, granted: true, source: 'Opt-in' })
      .expect(201);
    if (approved) {
      await put(`/jobs/${ids.jobId}/coding-problem`, problem).expect(200);
      await f
        .authorized('post', `/jobs/${ids.jobId}/coding-problem/approve`)
        .expect(200);
    }
    return ids;
  }
  const ask = (applicationId: string) =>
    f
      .authorized('post', '/call-requests')
      .send({ applicationId, language: 'EN', idempotencyKey: randomUUID() });

  /** The AI call about the test ended with this outcome (as the end of a call does). */
  async function introEnded(requestId: string, outcome: string) {
    await runWithTenant(f.tenantA, () =>
      f
        .app!.get(HiringAutomationService)
        .codingIntroEnded(f.tenantA, requestId, outcome),
    );
  }
  /** A candidate with a test link. */
  async function invited() {
    await setRounds();
    const ids = await callable();
    const call = await ask(ids.applicationId).expect(201);
    await introEnded(call.body.id, 'COMPLETED');
    return { ...ids, callId: call.body.id as string, token: token() };
  }
  const token = () => sent[sent.length - 1].token;

  const pub = (path: string, body: object, slugOf = slug) =>
    request(f.app!.getHttpServer())
      .post(`${api}/public/${slugOf}/coding/${path}`)
      .send(body);
  const open = (t: string) => pub('open', { token: t });
  const start = (t: string, language = 'python') =>
    pub('start', { token: t, language });
  const codeOf = (t: string, code: string, language = 'python') => ({
    token: t,
    language,
    code,
  });
  const finish = async (code: string, language = 'python') => {
    const ids = await invited();
    const t = ids.token;
    await start(t).expect(200);
    await pub('submit', codeOf(t, code, language)).expect(200);
    return { ...ids, token: t };
  };
  const binary = (
    res: request.Response,
    done: (e: Error | null, b: Buffer) => void,
  ) => {
    const parts: Buffer[] = [];
    res.on('data', (c: Buffer) => parts.push(c));
    res.on('end', () => done(null, Buffer.concat(parts)));
  };

  it('is set up by an HR Admin: on or off, a pass mark, and how long candidates get', async () => {
    const saved = await setRounds();
    expect(saved.body.rounds.config.coding).toEqual({
      enabled: true,
      passScore: 70,
      minutes: 30,
    });
    await put(
      '/organization/ai-settings/rounds',
      roundsBody({ coding: { enabled: true, passScore: 70, minutes: 5 } }),
    ).expect(400);
    await put(
      '/organization/ai-settings/rounds',
      roundsBody({ coding: { enabled: true, passScore: 0, minutes: 30 } }),
    ).expect(400);
    // Rounds saved before the coding round existed have it off.
    await f.pool.query(
      `UPDATE organization_ai_settings SET interview_rounds=jsonb_build_object('hr',jsonb_build_object('enabled',true,'passScore',70),
         'technical',jsonb_build_object('enabled',false,'passScore',70,'questionCount',5),'hrQuestions',$2::jsonb) WHERE tenant_id=$1`,
      [f.tenantA, JSON.stringify(suggestedHrQuestions)],
    );
    const old = await f
      .authorized('get', '/organization/ai-settings')
      .expect(200);
    expect(old.body.rounds.config.coding.enabled).toBe(false);
  });

  it('lets recruiters write a problem, and only an approved one reaches candidates', async () => {
    const { jobId } = await f.scenario();
    const empty = await f
      .authorized('get', `/jobs/${jobId}/coding-problem`)
      .expect(200);
    expect(empty.body.problem).toBeNull();
    // Needs sample and hidden tests, and at least three tests.
    await put(`/jobs/${jobId}/coding-problem`, {
      ...problem,
      tests: problem.tests.slice(0, 2),
    }).expect(400);
    await put(`/jobs/${jobId}/coding-problem`, {
      ...problem,
      tests: problem.tests.map((t) => ({ ...t, hidden: true })),
    }).expect(400);
    await put(`/jobs/${jobId}/coding-problem`, problem, f.employeeToken).expect(
      403,
    );
    const saved = await put(`/jobs/${jobId}/coding-problem`, problem).expect(
      200,
    );
    expect(saved.body).toMatchObject({ status: 'DRAFT', approved_by: null });
    await f
      .authorized('post', `/jobs/${jobId}/coding-problem/approve`, f.tokenB)
      .expect(404);
    const approved = await f
      .authorized('post', `/jobs/${jobId}/coding-problem/approve`)
      .expect(200);
    expect(approved.body).toMatchObject({
      status: 'APPROVED',
      approved_by: f.adminA.id,
    });
    // Another organization can't read it.
    await f
      .authorized('get', `/jobs/${jobId}/coding-problem`, f.tokenB)
      .expect(404);
    // Changing it needs a new approval.
    const edited = await put(`/jobs/${jobId}/coding-problem`, {
      ...problem,
      title: 'Add two numbers (v2)',
    }).expect(200);
    expect(edited.body).toMatchObject({ status: 'DRAFT', approved_by: null });
  });

  it('drafts a problem with the AI, with expected outputs from a reference solution run in the sandbox', async () => {
    const { jobId } = await f.scenario();
    const json = jest.fn().mockResolvedValue({
      value: {
        title: 'Sum of two numbers',
        statement: 'Read two integers and print their sum on one line.',
        input_format: 'a b',
        output_format: 'a + b',
        constraints: '0 <= a,b <= 1000',
        starter_python: 'print(1)',
        starter_javascript: '',
        reference_python: 'SUM # the reference solution',
        inputs: ['1 2', '2 3', '10 20', '0 0', '5 5', '100 200', '1 2'],
      },
    });
    // The instance the coding service itself uses (the calling module has its own).
    const ai = (
      f.app!.get(CodingService) as unknown as { ai: OrganizationAiService }
    ).ai;
    jest
      .spyOn(ai, 'contentConnections')
      .mockResolvedValue([{ provider: 'google_ai', json }] as never);
    const drafted = await f
      .authorized('post', `/jobs/${jobId}/coding-problem/draft`)
      .send({ guidance: 'Keep it easy' })
      .expect(200);
    expect(drafted.body).toMatchObject({
      status: 'DRAFT',
      ai_drafted: true,
      problem: { title: 'Sum of two numbers' },
    });
    // A repeated input is dropped; the first two tests are the samples.
    const tests = drafted.body.problem.tests;
    expect(tests).toHaveLength(6);
    expect(tests.map((t: { hidden: boolean }) => t.hidden)).toEqual([
      false,
      false,
      true,
      true,
      true,
      true,
    ]);
    expect(tests[2]).toMatchObject({
      input: '10 20\n',
      expected_output: '30\n',
    });
    // The job's text went to the AI, with the recruiter's guidance.
    expect(JSON.stringify(json.mock.calls[0][0])).toContain('Keep it easy');
    // With the sandbox down, a draft can't be checked, so it isn't made.
    jest.spyOn(f.app!.get(CodeSandbox), 'verify').mockResolvedValue({
      ...ready,
      ok: false,
      reason: 'bubblewrap is not installed',
    });
    await f
      .authorized('post', `/jobs/${jobId}/coding-problem/draft`)
      .send({})
      .expect(409);
  });

  it('waits to call for the coding round until there is an approved problem and a working sandbox', async () => {
    await setRounds();
    const noProblem = await callable(false);
    const blocked = await ask(noProblem.applicationId).expect(409);
    expect(JSON.stringify(blocked.body)).toMatch(/Approve a coding problem/);
    const panel = await f
      .authorized('get', `/applications/${noProblem.applicationId}/calls`)
      .expect(200);
    expect(panel.body).toMatchObject({
      can_call: false,
      due_round: { round: 3, name: 'Coding round' },
    });
    expect(panel.body.blocked).toMatch(/Approve a coding problem/);

    const ok = await callable();
    jest.spyOn(f.app!.get(CodeSandbox), 'verify').mockResolvedValue({
      ...ready,
      ok: false,
      reason: 'self-test failed',
    });
    const noSandbox = await ask(ok.applicationId).expect(409);
    expect(JSON.stringify(noSandbox.body)).toMatch(/can’t be run safely/);
  });

  it('places the coding round’s call by itself after a shortlisting, or says why it didn’t', async () => {
    await setRounds();
    await put('/organization/ai-settings/automation', {
      shortlistScore: 70,
      callShortlisted: true,
      interviewScore: null,
    }).expect(200);
    const applicant = async (approved: boolean) => {
      const ids = await callable(approved);
      await f.pool.query(
        "UPDATE applications SET stage='APPLIED' WHERE tenant_id=$1 AND id=$2",
        [f.tenantA, ids.applicationId],
      );
      await runWithTenant(f.tenantA, () =>
        f
          .app!.get(HiringAutomationService)
          .screened(f.tenantA, ids.applicationId, {
            id: randomUUID(),
            score: 90,
            missingMustHave: false,
          }),
      );
      return ids.applicationId;
    };
    const requests = (applicationId: string) =>
      f.pool
        .query(
          'SELECT purpose,round FROM call_requests WHERE tenant_id=$1 AND application_id=$2',
          [f.tenantA, applicationId],
        )
        .then((r) => r.rows);

    expect(await requests(await applicant(true))).toEqual([
      { purpose: 'CODING_INTRO', round: 3 },
    ]);
    // No approved problem: the candidate is shortlisted, nobody is called, and the audit log says why.
    const noProblem = await applicant(false);
    expect(await stage(noProblem)).toBe(ApplicationStage.SHORTLISTED);
    expect(await requests(noProblem)).toEqual([]);
    expect(
      (
        await row(
          "SELECT metadata FROM audit_events WHERE tenant_id=$1 AND action='call.auto_not_planned' AND entity_id=$2",
          [f.tenantA, noProblem],
        )
      ).metadata,
    ).toMatchObject({
      purpose: 'CODING_INTRO',
      reason: expect.stringMatching(/Approve a coding problem/),
    });
  });

  it('tells the candidate about the round by phone, then emails the test', async () => {
    await setRounds();
    const { applicationId } = await callable();
    const call = await ask(applicationId).expect(201);
    expect(
      await row(
        'SELECT purpose,round,questions FROM call_requests WHERE tenant_id=$1 AND id=$2',
        [f.tenantA, call.body.id],
      ),
    ).toEqual({ purpose: 'CODING_INTRO', round: 3, questions: [] });
    expect(await roundRow(applicationId)).toMatchObject({
      status: 'CALLING',
      pass_score: 70,
    });
    // Nothing is emailed before the call is done.
    expect(sent).toHaveLength(0);

    // The call ends, as the end of a real one does: the hook sends the test.
    await f.pool.query(
      "UPDATE call_requests SET status='IN_PROGRESS',attempts=1 WHERE tenant_id=$1 AND id=$2",
      [f.tenantA, call.body.id],
    );
    const attempt = await row(
      `INSERT INTO call_attempts(tenant_id,call_request_id,number,status,connection_id)
       SELECT $1,$2,1,'IN_PROGRESS',id FROM integration_configs WHERE tenant_id=$1 AND provider='plivo' LIMIT 1 RETURNING id`,
      [f.tenantA, call.body.id],
    );
    await f.app!.get(CallRecordsService).finishAttempt(f.tenantA, attempt.id, {
      status: 'COMPLETED',
      outcome: 'COMPLETED',
      summary: 'Heard about the coding round and agreed.',
    });
    await eventually(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      to: expect.stringContaining('@example.test'),
      jobTitle: 'Backend Developer',
      organizationSlug: slug,
      minutes: 30,
      recordingDays: 15,
    });
    expect(sent[0].token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await roundRow(applicationId)).toMatchObject({ status: 'INVITED' });
    // The link's secret is kept only as a hash.
    const stored = await session(applicationId);
    expect(stored).toMatchObject({
      status: 'INVITED',
      minutes: 30,
      email_status: 'SENT',
    });
    expect(JSON.stringify(stored)).not.toContain(sent[0].token);
    expect(stored.call_request_id).toBe(call.body.id);
  });

  it('keeps a candidate who didn’t want the round for a recruiter, who can still send the test', async () => {
    await setRounds();
    const { applicationId } = await callable();
    const call = await ask(applicationId).expect(201);
    await introEnded(call.body.id, 'DECLINED');
    expect(sent).toHaveLength(0);
    expect(await roundRow(applicationId)).toMatchObject({
      status: 'BELOW_PASS_MARK',
      score: null,
    });
    expect(await stage(applicationId)).toBe(ApplicationStage.SHORTLISTED);
    await f
      .authorized(
        'post',
        `/applications/${applicationId}/coding/resend`,
        f.employeeToken,
      )
      .expect(403);
    const resent = await f
      .authorized('post', `/applications/${applicationId}/coding/resend`)
      .expect(200);
    expect(resent.body.emailStatus).toBe('SENT');
    expect(sent).toHaveLength(1);
    expect(await roundRow(applicationId)).toMatchObject({ status: 'INVITED' });
  });

  it('runs the candidate’s test: the problem appears at Start, samples can be run, and passing moves them on', async () => {
    const { applicationId, token: t } = await invited();
    const opened = await open(t).expect(200);
    expect(opened.body).toMatchObject({
      status: 'INVITED',
      organization: expect.any(String),
      job_title: 'Backend Developer',
      minutes: 30,
      languages: ['python', 'javascript'],
      problem: null,
      recording_days: 15,
    });
    await start(t, 'ruby').expect(400);
    const started = await start(t).expect(200);
    expect(started.body.status).toBe('STARTED');
    expect(started.body.problem).toMatchObject({
      title: 'Add two numbers',
      hidden_tests: 4,
    });
    expect(started.body.problem.samples).toHaveLength(2);
    // The hidden tests' inputs and answers never reach the candidate.
    for (const secret of ['300', '"t3"', '100 200'])
      expect(JSON.stringify(started.body)).not.toContain(secret);
    const deadline = new Date(started.body.deadline_at).getTime();
    expect(deadline - new Date(started.body.started_at).getTime()).toBe(
      30 * 60_000,
    );

    await pub('save', codeOf(t, 'MOSTLY')).expect(200);
    expect((await open(t)).body.code).toBe('MOSTLY');
    const ran = await pub('run', codeOf(t, 'MOSTLY')).expect(200);
    expect(ran.body.results).toHaveLength(2);
    expect(ran.body.results[0]).toMatchObject({
      id: 't1',
      status: 'PASSED',
      input: '1 2\n',
      expected_output: '3\n',
      actual_output: '3\n',
    });
    expect(ran.body.runs_left).toBe(39);
    const crashed = await pub('run', codeOf(t, 'CRASH')).expect(200);
    expect(crashed.body.results[0]).toMatchObject({
      status: 'RUNTIME_ERROR',
      error: 'Traceback: boom',
    });

    const submitted = await pub('submit', codeOf(t, 'MOSTLY')).expect(200);
    // The candidate learns it was received, not the score.
    expect(submitted.body).toEqual({ status: 'SUBMITTED' });
    expect(await session(applicationId)).toMatchObject({
      status: 'SUBMITTED',
      score: 83,
      language: 'python',
      code: 'MOSTLY',
    });
    expect(await roundRow(applicationId)).toMatchObject({
      status: 'PASSED',
      score: 83,
    });
    // Last round passed: on to interviews.
    expect(await stage(applicationId)).toBe(ApplicationStage.INTERVIEW);
    const audit = await row(
      "SELECT metadata FROM audit_events WHERE tenant_id=$1 AND action='application.round_assessed' AND entity_id=$2",
      [f.tenantA, applicationId],
    );
    expect(audit.metadata).toMatchObject({ round: 3, score: 83, passed: true });

    // One attempt: nothing more can be done with the link.
    await pub('save', codeOf(t, 'SUM')).expect(409);
    await pub('run', codeOf(t, 'SUM')).expect(409);
    await pub('submit', codeOf(t, 'SUM')).expect(200);
    await start(t).expect(409);
    expect((await session(applicationId)).score).toBe(83);
    expect(await open(t).then((r) => r.body.problem)).toBeNull();

    // The recruiter sees everything, with hidden tests as pass or fail only.
    const view = await f
      .authorized('get', `/applications/${applicationId}/coding`)
      .expect(200);
    expect(view.body.session).toMatchObject({
      status: 'SUBMITTED',
      score: 83,
      code: 'MOSTLY',
      tests: 6,
    });
    const hidden = view.body.session.results.filter(
      (r: { hidden: boolean }) => r.hidden,
    );
    expect(hidden).toHaveLength(4);
    expect(hidden.map((r: { status: string }) => r.status).sort()).toEqual([
      'FAILED',
      'PASSED',
      'PASSED',
      'PASSED',
    ]);
    expect(JSON.stringify(hidden)).not.toMatch(/expected_output|"input"/);
    // Another organization sees nothing.
    const other = await f
      .authorized('get', `/applications/${applicationId}/coding`, f.tokenB)
      .expect(200);
    expect(other.body.session).toBeNull();
  });

  it('keeps a candidate below the pass mark in the round until a recruiter lets them continue', async () => {
    const { applicationId } = await finish('HALF');
    expect(await session(applicationId)).toMatchObject({ score: 50 });
    expect(await roundRow(applicationId)).toMatchObject({
      status: 'BELOW_PASS_MARK',
      score: 50,
    });
    expect(await stage(applicationId)).toBe(ApplicationStage.SHORTLISTED);
    await f
      .authorized('post', `/applications/${applicationId}/rounds/3/continue`)
      .expect(201);
    expect(await roundRow(applicationId)).toMatchObject({
      status: 'PASSED',
      overridden_by: f.adminA.id,
    });
    expect(await stage(applicationId)).toBe(ApplicationStage.INTERVIEW);
  });

  it('refuses links that are wrong, for another organization, or malformed', async () => {
    const { token: t } = await invited();
    const wrong = randomBytes(32).toString('base64url');
    await open(wrong).expect(404);
    await open(t).expect(200);
    await pub('open', { token: t }, 'no-such-organization').expect(404);
    await pub('open', { token: 'short' }).expect(400);
    await pub('open', { token: t, extra: 1 }).expect(400);
    await start(wrong).expect(404);
    await pub('submit', codeOf(wrong, 'SUM')).expect(404);
    // A link works only in its own organization.
    const other = (
      await f.pool.query('SELECT slug FROM tenants WHERE id=$1', [f.tenantB])
    ).rows[0].slug;
    await pub('open', { token: t }, other).expect(404);
    // Code has a size limit.
    await start(t).expect(200);
    await pub('save', codeOf(t, 'x'.repeat(50_001))).expect(400);
  });

  it('counts time on the server: once the deadline passes, nothing more is accepted and the saved code is graded', async () => {
    const { applicationId, token: t } = await invited();
    await start(t).expect(200);
    await pub('save', codeOf(t, 'SUM')).expect(200);
    await f.pool.query(
      "UPDATE coding_sessions SET deadline_at=now()-interval '10 minutes' WHERE tenant_id=$1 AND application_id=$2",
      [f.tenantA, applicationId],
    );
    await pub('save', codeOf(t, 'MOSTLY')).expect(409);
    await pub('run', codeOf(t, 'MOSTLY')).expect(409);
    await pub('submit', codeOf(t, 'MOSTLY')).expect(409);
    expect((await open(t)).body.problem).toBeNull();
    // The housekeeping run finishes it, with the code last saved.
    const done = await runWithTenant(f.tenantA, () =>
      f.app!.get(HiringAutomationService).codingMaintenance(f.tenantA),
    );
    expect(done.codingFinished).toBeGreaterThanOrEqual(1);
    expect(await session(applicationId)).toMatchObject({
      status: 'SUBMITTED',
      score: 100,
      code: 'SUM',
    });
    expect((await session(applicationId)).events).toContainEqual(
      expect.objectContaining({ type: 'auto_submitted' }),
    );
    expect(await roundRow(applicationId)).toMatchObject({
      status: 'PASSED',
      score: 100,
    });
    expect(await stage(applicationId)).toBe(ApplicationStage.INTERVIEW);
  });

  it('scores a test never worked on as 0, and a link never used as not taken', async () => {
    const a = await invited();
    await start(a.token).expect(200);
    await f.pool.query(
      "UPDATE coding_sessions SET deadline_at=now()-interval '10 minutes' WHERE tenant_id=$1 AND application_id=$2",
      [f.tenantA, a.applicationId],
    );
    const b = await invited();
    await f.pool.query(
      "UPDATE coding_sessions SET invite_expires_at=now()-interval '1 minute' WHERE tenant_id=$1 AND application_id=$2",
      [f.tenantA, b.applicationId],
    );
    expect((await open(b.token)).body.status).toBe('EXPIRED');
    await start(b.token).expect(409);
    await runWithTenant(f.tenantA, () =>
      f.app!.get(HiringAutomationService).codingMaintenance(f.tenantA),
    );
    expect(await roundRow(a.applicationId)).toMatchObject({
      status: 'BELOW_PASS_MARK',
      score: 0,
    });
    expect(await session(b.applicationId)).toMatchObject({ status: 'EXPIRED' });
    expect(await roundRow(b.applicationId)).toMatchObject({
      status: 'BELOW_PASS_MARK',
      score: null,
    });
  });

  it('lets a recruiter send a new link, replacing one not used yet but never one in use', async () => {
    const { applicationId, token: first } = await invited();
    const again = await f
      .authorized('post', `/applications/${applicationId}/coding/resend`)
      .expect(200);
    expect(again.body.emailStatus).toBe('SENT');
    expect(sent).toHaveLength(2);
    const second = token();
    expect(second).not.toBe(first);
    expect((await open(first)).body.status).toBe('EXPIRED');
    await start(first).expect(409);
    expect((await open(second)).body.status).toBe('INVITED');
    await start(second).expect(200);
    await f
      .authorized('post', `/applications/${applicationId}/coding/resend`)
      .expect(409);
    // Not for an organization with the round off.
    await f.pool.query(
      "UPDATE organization_ai_settings SET interview_rounds=jsonb_set(interview_rounds,'{coding,enabled}','false') WHERE tenant_id=$1",
      [f.tenantA],
    );
    await f
      .authorized('post', `/applications/${applicationId}/coding/resend`)
      .expect(409);
  });

  it('records the screen in parts, plays it back to recruiters and deletes it after 15 days', async () => {
    const { applicationId, token: t } = await invited();
    const chunk = (seq: number, bytes: Buffer, tokenOf = t) =>
      request(f.app!.getHttpServer())
        .post(`${api}/public/${slug}/coding/recording/${seq}`)
        .set('Content-Type', 'application/octet-stream')
        .set('X-Coding-Token', tokenOf)
        .send(bytes);
    // Not before the test starts.
    await chunk(0, Buffer.from('early')).expect(409);
    await start(t).expect(200);
    const parts = [
      Buffer.from('EBML-first-'),
      Buffer.from('second-'),
      Buffer.from('third'),
    ];
    await chunk(0, parts[0]).expect(200);
    await chunk(1, parts[1]).expect(200);
    // A part sent again changes nothing.
    await chunk(1, Buffer.from('different')).expect(200);
    await chunk(2, parts[2]).expect(200);
    expect((await open(t)).body.next_part).toBe(3);
    await chunk(3, Buffer.alloc(0)).expect(400);
    await chunk(3, Buffer.alloc(900 * 1024 + 1, 1)).expect(400);
    await chunk(0, parts[0], randomBytes(32).toString('base64url')).expect(404);
    await request(f.app!.getHttpServer())
      .post(`${api}/public/${slug}/coding/recording/0`)
      .set('X-Coding-Token', t)
      .send({ not: 'bytes' })
      .expect(400);
    expect(
      (
        await f.pool.query(
          'SELECT count(*)::int AS n FROM coding_recording_chunks WHERE tenant_id=$1',
          [f.tenantA],
        )
      ).rows[0].n,
    ).toBeGreaterThanOrEqual(3);
    await pub('submit', codeOf(t, 'SUM')).expect(200);

    const view = await f
      .authorized('get', `/applications/${applicationId}/coding`)
      .expect(200);
    expect(view.body.session.recording).toMatchObject({
      consent: true,
      chunks: 3,
      bytes: parts.reduce((n, p) => n + p.length, 0),
      purged: false,
    });
    const sessionId = view.body.session.id;
    const played = await f
      .authorized('get', `/coding-sessions/${sessionId}/recording`)
      .buffer(true)
      .parse(binary)
      .expect(200);
    expect(played.headers['content-type']).toMatch(/video\/webm/);
    expect(Buffer.compare(played.body, Buffer.concat(parts))).toBe(0);
    await f
      .authorized('get', `/coding-sessions/${sessionId}/recording`, f.tokenB)
      .expect(404);
    await f
      .authorized(
        'get',
        `/coding-sessions/${sessionId}/recording`,
        f.employeeToken,
      )
      .expect(403);
    expect(
      await row(
        "SELECT 1 AS yes FROM audit_events WHERE tenant_id=$1 AND action='coding.recording_viewed' AND entity_id=$2",
        [f.tenantA, sessionId],
      ),
    ).toBeTruthy();

    // Kept 15 days from the test, then deleted from storage and the database.
    await f.pool.query(
      "UPDATE coding_sessions SET submitted_at=now()-interval '14 days' WHERE id=$1",
      [sessionId],
    );
    await runWithTenant(f.tenantA, () =>
      f.app!.get(HiringAutomationService).codingMaintenance(f.tenantA),
    );
    expect(
      (
        await f.pool.query(
          'SELECT count(*)::int AS n FROM coding_recording_chunks WHERE session_id=$1',
          [sessionId],
        )
      ).rows[0].n,
    ).toBe(3);
    await f.pool.query(
      "UPDATE coding_sessions SET submitted_at=now()-interval '16 days' WHERE id=$1",
      [sessionId],
    );
    const purged = await runWithTenant(f.tenantA, () =>
      f.app!.get(HiringAutomationService).codingMaintenance(f.tenantA),
    );
    expect(purged.codingRecordingsPurged).toBeGreaterThanOrEqual(1);
    expect(
      (
        await f.pool.query(
          'SELECT count(*)::int AS n FROM coding_recording_chunks WHERE session_id=$1',
          [sessionId],
        )
      ).rows[0].n,
    ).toBe(0);
    expect((await session(applicationId)).recording_purged_at).not.toBeNull();
    await f
      .authorized('get', `/coding-sessions/${sessionId}/recording`)
      .expect(404);
    // The score and code stay; only the recording goes.
    expect(await session(applicationId)).toMatchObject({ score: 100 });
  });

  it('records what happened during the test (tab switches, pastes) for the recruiter, without judging it', async () => {
    const { applicationId, token: t } = await invited();
    await pub('event', { token: t, type: 'paste' }).expect(200);
    expect((await session(applicationId)).events).toEqual([]);
    await start(t).expect(200);
    await pub('event', { token: t, type: 'tab_hidden' }).expect(200);
    await pub('event', { token: t, type: 'paste', detail: 120 }).expect(200);
    await pub('event', { token: t, type: 'hack' }).expect(400);
    await pub('submit', codeOf(t, 'SUM')).expect(200);
    const view = await f
      .authorized('get', `/applications/${applicationId}/coding`)
      .expect(200);
    expect(
      view.body.session.events.map((e: { type: string }) => e.type),
    ).toEqual(['tab_hidden', 'paste']);
    // No score is taken away for any of it.
    expect(view.body.session.score).toBe(100);
  });

  /** Makes the candidate's earlier departures older than the 3-second debounce. */
  const ageLeaves = (applicationId: string) =>
    f.pool.query(
      `UPDATE coding_sessions SET events=(
         SELECT jsonb_agg(CASE WHEN e->>'type'='left_test'
           THEN jsonb_set(e,'{at}',to_jsonb(to_char((now() AT TIME ZONE 'UTC') - interval '1 minute','YYYY-MM-DD"T"HH24:MI:SS"Z"')))
           ELSE e END) FROM jsonb_array_elements(events) e)
       WHERE tenant_id=$1 AND application_id=$2`,
      [f.tenantA, applicationId],
    );

  it('warns once when the candidate leaves the test, and ends it the second time with the saved code', async () => {
    const { applicationId, token: t } = await invited();
    await start(t).expect(200);
    await pub('save', codeOf(t, 'SUM')).expect(200);
    const first = await pub('event', { token: t, type: 'left_test' }).expect(
      200,
    );
    expect(first.body).toEqual({ saved: true, ended: false, warnings_left: 1 });
    // One departure reported twice (the window blurred, the tab hid) counts once.
    const same = await pub('event', { token: t, type: 'left_test' }).expect(
      200,
    );
    expect(same.body).toMatchObject({ saved: false, ended: false });
    expect((await session(applicationId)).status).toBe('STARTED');

    await ageLeaves(applicationId);
    const second = await pub('event', { token: t, type: 'left_test' }).expect(
      200,
    );
    expect(second.body).toEqual({ saved: true, ended: true, warnings_left: 0 });
    const ended = await session(applicationId);
    expect(ended).toMatchObject({
      status: 'SUBMITTED',
      score: 100,
      code: 'SUM',
    });
    expect(ended.events.map((e: { type: string }) => e.type)).toEqual([
      'left_test',
      'left_test',
      'ended_for_leaving',
    ]);
    // The round moves on as after any test.
    expect(await roundRow(applicationId)).toMatchObject({
      status: 'PASSED',
      score: 100,
    });
    expect(await stage(applicationId)).toBe(ApplicationStage.INTERVIEW);
    // Nothing more is accepted from the page.
    await pub('save', codeOf(t, 'MOSTLY')).expect(409);
    await pub('submit', codeOf(t, 'MOSTLY')).expect(200);
    expect((await session(applicationId)).code).toBe('SUM');
    expect(
      await row(
        "SELECT metadata FROM audit_events WHERE tenant_id=$1 AND action='coding.ended_for_leaving' AND entity_id=$2",
        [f.tenantA, applicationId],
      ),
    ).toMatchObject({ metadata: { leaves: 2 } });
  });

  it('still ends the test for leaving when the runner is down, and grades it later', async () => {
    const { applicationId, token: t } = await invited();
    await start(t).expect(200);
    await pub('save', codeOf(t, 'SUM')).expect(200);
    await pub('event', { token: t, type: 'left_test' }).expect(200);
    await ageLeaves(applicationId);
    const run = jest.spyOn(f.app!.get(CodeSandbox), 'run').mockResolvedValue({
      status: 'SANDBOX_ERROR',
      stdout: '',
      stderr: 'down',
      exitCode: null,
      timeMs: 0,
    });
    const second = await pub('event', { token: t, type: 'left_test' }).expect(
      200,
    );
    expect(second.body).toMatchObject({ ended: true });
    // Closed to the candidate at once, graded once the runner is back.
    await pub('save', codeOf(t, 'MOSTLY')).expect(409);
    expect((await session(applicationId)).status).toBe('STARTED');
    run.mockRestore();
    jest
      .spyOn(f.app!.get(CodeSandbox), 'run')
      .mockImplementation((_language, code, stdin) =>
        Promise.resolve({
          status: 'OK',
          stderr: '',
          exitCode: 0,
          timeMs: 5,
          stdout: '',
          ...programs[code.split(/\s/)[0]](stdin),
        } as RunResult),
      );
    await runWithTenant(f.tenantA, () =>
      f.app!.get(HiringAutomationService).codingMaintenance(f.tenantA),
    );
    const graded = await session(applicationId);
    expect(graded).toMatchObject({ status: 'SUBMITTED', score: 100 });
    expect(graded.events.at(-1).type).toBe('ended_for_leaving');
  });

  it('erases the code, results and screen recording with the candidate', async () => {
    const { applicationId, candidateId, token: t } = await invited();
    await start(t).expect(200);
    await request(f.app!.getHttpServer())
      .post(`${api}/public/${slug}/coding/recording/0`)
      .set('Content-Type', 'application/octet-stream')
      .set('X-Coding-Token', t)
      .send(Buffer.from('some video'))
      .expect(200);
    await pub('submit', codeOf(t, 'SUM')).expect(200);
    expect(await session(applicationId)).toBeTruthy();
    await f.authorized('post', `/candidates/${candidateId}/erase`).expect(200);
    expect(await session(applicationId)).toBeUndefined();
    expect(
      (
        await f.pool.query(
          `SELECT count(*)::int AS n FROM coding_recording_chunks k
           WHERE k.tenant_id=$1 AND NOT EXISTS (SELECT 1 FROM coding_sessions s WHERE s.id=k.session_id)`,
          [f.tenantA],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(await roundRow(applicationId)).toBeUndefined();
    await open(t).expect(404);
  });

  it('suspended organizations’ links stop working', async () => {
    const { token: t } = await invited();
    await f.pool.query("UPDATE tenants SET status='suspended' WHERE id=$1", [
      f.tenantA,
    ]);
    try {
      await open(t).expect(403);
    } finally {
      await f.pool.query("UPDATE tenants SET status='active' WHERE id=$1", [
        f.tenantA,
      ]);
    }
    await open(t).expect(200);
  });

  it('shows who can see the sandbox’s state, and runs its self-test on demand', async () => {
    const status = await f
      .authorized('get', '/organization/ai-settings/coding-sandbox')
      .expect(200);
    expect(status.body.ok).toBe(true);
    await f
      .authorized(
        'get',
        '/organization/ai-settings/coding-sandbox',
        f.employeeToken,
      )
      .expect(403);
    const verify = jest.spyOn(f.app!.get(CodeSandbox), 'verify');
    await f
      .authorized('post', '/organization/ai-settings/coding-sandbox/check')
      .expect(200);
    expect(verify).toHaveBeenCalledWith(true);
    // Keeps the service reachable for other suites.
    expect(f.app!.get(CodingService)).toBeDefined();
  });
});

async function eventually(check: () => void, tries = 50) {
  for (let i = 0; ; i++) {
    try {
      check();
      return;
    } catch (error) {
      if (i >= tries) throw error;
      await new Promise((r) => setTimeout(r, 40));
    }
  }
}
