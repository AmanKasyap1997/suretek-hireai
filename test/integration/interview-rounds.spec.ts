import { randomUUID } from 'node:crypto';
import request from 'supertest';
import {
  CallAssessmentService,
  CallingClock,
  HiringAutomationService,
  InterviewRoundsService,
} from '../../src/modules/talent-acquisition';
import { suggestedHrQuestions } from '../../src/modules/organization-integrations/interview-rounds';
import { runWithTenant } from '../../src/platform/database/tenant-context';
import { ApplicationStage, ConsentScope } from '../../src/shared/enums';
import { api, useApiFixture } from '../helpers/api-fixtures';

const START = new Date('2026-01-01T10:00:00Z');

describe('Interview rounds', () => {
  const f = useApiFixture();

  const rounds = (over: Record<string, unknown> = {}) => ({
    hr: { enabled: true, passScore: 70 },
    technical: { enabled: true, passScore: 70, questionCount: 4 },
    hrQuestions: suggestedHrQuestions,
    ...over,
  });
  const put = (body: unknown, token = f.tokenA) =>
    request(f.app!.getHttpServer())
      .put(`${api}/organization/ai-settings/rounds`)
      .auth(token, { type: 'bearer' })
      .send(body as object);
  const save = (body: unknown) => put(body);
  const turnOn = (over: Record<string, unknown> = {}) =>
    save(rounds(over)).expect(200);

  beforeEach(async () => {
    await f.pool.query(
      'UPDATE organization_ai_settings SET interview_rounds=NULL WHERE tenant_id=$1',
      [f.tenantA],
    );
    jest.spyOn(f.app!.get(CallingClock), 'now').mockReturnValue(START);
    // Assessments are fed in by hand where a test needs one.
    jest
      .spyOn(f.app!.get(CallAssessmentService), 'queue')
      .mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  /** A shortlisted candidate who agreed to be called. */
  async function callable() {
    const ids = await f.scenario();
    await f.pool.query(
      'UPDATE candidates SET phone=$3 WHERE tenant_id=$1 AND id=$2',
      [f.tenantA, ids.candidateId, '+919876543210'],
    );
    await f
      .authorized('post', `/candidates/${ids.candidateId}/consents`)
      .send({ scope: ConsentScope.CALL, granted: true, source: 'Opt-in' })
      .expect(201);
    return ids;
  }
  const ask = (applicationId: string) =>
    f
      .authorized('post', '/call-requests')
      .send({ applicationId, language: 'EN', idempotencyKey: randomUUID() })
      .expect(201);
  const row = async (sql: string, params: unknown[]) =>
    (await f.pool.query(sql, params)).rows[0];
  const roundRow = (applicationId: string, round: number) =>
    row(
      'SELECT * FROM application_rounds WHERE tenant_id=$1 AND application_id=$2 AND round=$3',
      [f.tenantA, applicationId, round],
    );
  /** The call ended and its answers were assessed with this result. */
  async function assessed(
    requestId: string,
    score: number | null,
    deal_breaker = false,
  ) {
    await f.pool.query(
      "UPDATE call_requests SET status='COMPLETED',outcome='COMPLETED',completed_at=now() WHERE tenant_id=$1 AND id=$2",
      [f.tenantA, requestId],
    );
    // As the assessment does: inside the organization's data context.
    await runWithTenant(f.tenantA, () =>
      f
        .app!.get(HiringAutomationService)
        .callAssessed(f.tenantA, requestId, { score, deal_breaker }),
    );
  }
  const requestsOf = (applicationId: string) =>
    f.pool
      .query(
        'SELECT id,round,questions,status FROM call_requests WHERE tenant_id=$1 AND application_id=$2 ORDER BY created_at',
        [f.tenantA, applicationId],
      )
      .then((r) => r.rows);
  const technical = (questions: string[]) =>
    jest
      .spyOn(
        f.app!.get(InterviewRoundsService) as unknown as {
          technical: () => Promise<unknown[]>;
        },
        'technical',
      )
      .mockResolvedValue(
        questions.map((text, i) => ({
          id: `q${i + 1}`,
          text,
          answer_type: 'text',
          expected_answer: null,
          key_points: ['covers the main idea'],
          source: 'resume',
        })),
      );

  it('saves the rounds for HR Admins, with suggested HR questions to start from', async () => {
    const before = await f
      .authorized('get', '/organization/ai-settings')
      .expect(200);
    expect(before.body.rounds).toMatchObject({
      saved: false,
      config: {
        hr: { enabled: false, passScore: 70 },
        technical: { enabled: false, passScore: 70 },
      },
    });
    expect(before.body.rounds.suggested_hr_questions.length).toBeGreaterThan(2);
    const after = await save(
      rounds({ technical: { enabled: true, passScore: 65, questionCount: 5 } }),
    ).expect(200);
    expect(after.body.rounds).toMatchObject({
      saved: true,
      config: { technical: { passScore: 65, questionCount: 5 } },
    });
    // Invalid setups and other roles are refused.
    await save(rounds({ hrQuestions: [] })).expect(400);
    await save(rounds({ hr: { enabled: true, passScore: 0 } })).expect(400);
    await save(
      rounds({ technical: { enabled: true, passScore: 70, questionCount: 2 } }),
    ).expect(400);
    await save({ ...rounds(), extra: true }).expect(400);
    await put(rounds(), f.employeeToken).expect(403);
    const audit = await row(
      "SELECT metadata FROM audit_events WHERE tenant_id=$1 AND action='organization.interview_rounds_updated' ORDER BY created_at DESC LIMIT 1",
      [f.tenantA],
    );
    expect(audit.metadata).toMatchObject({
      hrQuestions: suggestedHrQuestions.length,
    });
  });

  it('calls the HR round first with the standard HR questions, not the job’s', async () => {
    await turnOn();
    const { applicationId, jobId } = await callable();
    // The job's own call questions aren't needed for a round call.
    await f.pool.query(
      "UPDATE jobs SET call_questions='[]' WHERE tenant_id=$1 AND id=$2",
      [f.tenantA, jobId],
    );
    const panel = await f
      .authorized('get', `/applications/${applicationId}/calls`)
      .expect(200);
    expect(panel.body.blocked ?? '').not.toMatch(/call questions/);
    expect(panel.body).toMatchObject({
      due_round: { round: 1, name: 'HR round' },
      rounds: { enabled: true },
    });
    const call = await ask(applicationId);
    expect(call.body.id).toBeTruthy();
    const [request] = await requestsOf(applicationId);
    expect(request.round).toBe(1);
    expect(request.questions.map((q: { text: string }) => q.text)).toEqual(
      suggestedHrQuestions.map((q) => q.text),
    );
    expect(
      request.questions.every((q: { source: string }) => q.source === 'hr'),
    ).toBe(true);
    expect(await roundRow(applicationId, 1)).toMatchObject({
      status: 'CALLING',
      pass_score: 70,
      score: null,
    });
    const listed = await f
      .authorized('get', `/applications/${applicationId}/calls`)
      .expect(200);
    expect(listed.body.calls[0]).toMatchObject({ round: 1 });
    expect(
      listed.body.rounds.rounds.map((r: { name: string; status: string }) => [
        r.name,
        r.status,
      ]),
    ).toEqual([
      ['HR round', 'CALLING'],
      ['Technical round', 'WAITING'],
    ]);
  });

  it('passing the HR round at 70 starts the technical round with questions from the job and resume', async () => {
    await turnOn();
    technical([
      'How would you design the caching layer?',
      'On your last project, how did you handle migrations?',
    ]);
    const { applicationId } = await callable();
    const first = await ask(applicationId);
    await assessed(first.body.id, 70);
    expect(await roundRow(applicationId, 1)).toMatchObject({
      status: 'PASSED',
      score: 70,
      deal_breaker: false,
    });
    const [, second] = await requestsOf(applicationId);
    expect(second).toMatchObject({ round: 2, status: 'PLANNED' });
    expect(second.questions).toHaveLength(2);
    expect(second.questions[0]).toMatchObject({
      source: 'resume',
      text: 'How would you design the caching layer?',
    });
    expect(await roundRow(applicationId, 2)).toMatchObject({
      status: 'CALLING',
      pass_score: 70,
    });
    // The candidate stays shortlisted until every round is passed.
    expect(
      (
        await row(
          'SELECT stage FROM applications WHERE tenant_id=$1 AND id=$2',
          [f.tenantA, applicationId],
        )
      ).stage,
    ).toBe(ApplicationStage.SHORTLISTED);
    const audit = await row(
      "SELECT metadata FROM audit_events WHERE tenant_id=$1 AND action='application.round_assessed' AND entity_id=$2",
      [f.tenantA, applicationId],
    );
    expect(audit.metadata).toMatchObject({
      round: 1,
      score: 70,
      passScore: 70,
      passed: true,
    });
  });

  it('falls back to the job’s own questions when the AI can’t draft the technical ones', async () => {
    await turnOn();
    technical([]);
    const { applicationId } = await callable();
    await assessed((await ask(applicationId)).body.id, 90);
    const [, second] = await requestsOf(applicationId);
    expect(second.round).toBe(2);
    expect(second.questions.map((q: { id: string }) => q.id)).toContain(
      'q-relocate',
    );
  });

  it('keeps a candidate below the pass mark in the round until a recruiter lets them continue', async () => {
    await turnOn();
    technical(['Explain how database indexes help queries.']);
    const { applicationId } = await callable();
    await assessed((await ask(applicationId)).body.id, 69);
    expect(await roundRow(applicationId, 1)).toMatchObject({
      status: 'BELOW_PASS_MARK',
      score: 69,
    });
    // Nobody is rejected, and no next call is started on its own.
    expect(await requestsOf(applicationId)).toHaveLength(1);
    expect(
      (
        await row(
          'SELECT stage FROM applications WHERE tenant_id=$1 AND id=$2',
          [f.tenantA, applicationId],
        )
      ).stage,
    ).toBe(ApplicationStage.SHORTLISTED);

    // Other organizations and roles can't let them continue.
    await f
      .authorized(
        'post',
        `/applications/${applicationId}/rounds/1/continue`,
        f.tokenB,
      )
      .expect(409);
    await f
      .authorized(
        'post',
        `/applications/${applicationId}/rounds/1/continue`,
        f.employeeToken,
      )
      .expect(403);
    const go = await f
      .authorized('post', `/applications/${applicationId}/rounds/1/continue`)
      .expect(201);
    expect(go.body).toEqual({ round: 1, status: 'PASSED' });
    expect(await roundRow(applicationId, 1)).toMatchObject({
      status: 'PASSED',
      overridden_by: f.adminA.id,
    });
    expect((await requestsOf(applicationId))[1].round).toBe(2);
    // A round passed isn't "continued" twice.
    await f
      .authorized('post', `/applications/${applicationId}/rounds/1/continue`)
      .expect(409);
    const audit = await row(
      "SELECT 1 FROM audit_events WHERE tenant_id=$1 AND action='application.round_continued' AND entity_id=$2",
      [f.tenantA, applicationId],
    );
    expect(audit).toBeTruthy();
  });

  it('never passes a deal-breaker answer, whatever the score, or a call that couldn’t be scored', async () => {
    await turnOn();
    const a = await callable();
    await assessed((await ask(a.applicationId)).body.id, 95, true);
    expect(await roundRow(a.applicationId, 1)).toMatchObject({
      status: 'BELOW_PASS_MARK',
      score: 95,
      deal_breaker: true,
    });
    const b = await callable();
    await assessed((await ask(b.applicationId)).body.id, null);
    expect(await roundRow(b.applicationId, 1)).toMatchObject({
      status: 'BELOW_PASS_MARK',
      score: null,
    });
  });

  it('uses each round’s own pass mark', async () => {
    await turnOn({ hr: { enabled: true, passScore: 85 } });
    technical(['Q one is long enough?']);
    const { applicationId } = await callable();
    await assessed((await ask(applicationId)).body.id, 84);
    expect((await roundRow(applicationId, 1)).status).toBe('BELOW_PASS_MARK');
  });

  it('moves to interviews after the last round, and a booking call needs the job’s interview setup', async () => {
    await turnOn({
      technical: { enabled: false, passScore: 70, questionCount: 4 },
    });
    const { applicationId } = await callable();
    await assessed((await ask(applicationId)).body.id, 88);
    expect(
      (
        await row(
          'SELECT stage FROM applications WHERE tenant_id=$1 AND id=$2',
          [f.tenantA, applicationId],
        )
      ).stage,
    ).toBe(ApplicationStage.INTERVIEW);
    // The job has no interview setup, so no booking call and the reason is recorded.
    expect(
      (await requestsOf(applicationId)).filter((r) => r.round === null),
    ).toHaveLength(0);
    const skipped = await row(
      "SELECT metadata FROM audit_events WHERE tenant_id=$1 AND action='call.auto_not_planned' AND entity_id=$2",
      [f.tenantA, applicationId],
    );
    expect(skipped.metadata).toMatchObject({ purpose: 'SCHEDULING' });
    const history = await row(
      'SELECT note FROM application_stage_events WHERE tenant_id=$1 AND application_id=$2 ORDER BY created_at DESC LIMIT 1',
      [f.tenantA, applicationId],
    );
    expect(history.note).toMatch(/passed every interview round/);
  });

  it('starts at the technical round when only that round is on', async () => {
    await turnOn({ hr: { enabled: false, passScore: 70 } });
    technical(['Walk me through a bug you fixed recently.']);
    const { applicationId } = await callable();
    await ask(applicationId);
    expect((await requestsOf(applicationId))[0].round).toBe(2);
  });

  it('leaves the single screening call alone when rounds are off, or the candidate isn’t shortlisted', async () => {
    const off = await callable();
    await ask(off.applicationId);
    expect((await requestsOf(off.applicationId))[0].round).toBeNull();
    expect(await roundRow(off.applicationId, 1)).toBeUndefined();
    await turnOn();
    const interviewing = await callable();
    await f.pool.query(
      'UPDATE applications SET stage=$3 WHERE tenant_id=$1 AND id=$2',
      [f.tenantA, interviewing.applicationId, ApplicationStage.INTERVIEW],
    );
    await ask(interviewing.applicationId);
    expect((await requestsOf(interviewing.applicationId))[0].round).toBeNull();
  });

  it('erases round results with the candidate, and keeps organizations apart', async () => {
    await turnOn();
    const { applicationId, candidateId } = await callable();
    await assessed((await ask(applicationId)).body.id, 80);
    expect(await roundRow(applicationId, 1)).toBeTruthy();
    await f.authorized('post', `/candidates/${candidateId}/erase`).expect(200);
    expect(await roundRow(applicationId, 1)).toBeUndefined();
    await f
      .authorized('get', `/applications/${applicationId}/calls`, f.tokenB)
      .expect(404);
  });
});
