import {
  ConflictException,
  HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { audit } from '../../../platform/audit/audit';
import { runWithTenant } from '../../../platform/database/tenant-context';
import { DbService } from '../../../platform/database/db.service';
import { ApplicationStage, CallLanguage } from '../../../shared/enums';
import { stageEvent } from '../../../shared/ta-history';
import { aiSettings } from '../../organization-integrations/organization-ai';
import { interviewSetup } from '../jobs';
import { CallingClock } from './calling.clock';
import { CallQuestion } from './call-script';
import { planCallRequest } from './calling.service';
import { CodingFinish, CodingService } from './coding/coding.service';
import { InterviewRoundsService, RoundPlan } from './interview-rounds.service';

/**
 * The automatic hiring steps an HR Admin turns on (Integrations → AI hiring
 * tools): candidates move forward on a high enough score, and HireAI calls
 * them. Nobody is ever rejected automatically, and every step is in the
 * application's history and the audit log.
 */
@Injectable()
export class HiringAutomationService {
  private readonly logger = new Logger('HiringAutomation');

  constructor(
    private readonly db: DbService,
    private readonly clock: CallingClock,
    private readonly rounds: InterviewRoundsService,
    private readonly coding: CodingService,
  ) {}

  /**
   * After a resume screening: shortlist an applicant who scored at least the
   * organization's score (and has every must-have), then call them.
   */
  async screened(
    tenantId: string,
    applicationId: string,
    screening: { id: string; score: number; missingMustHave: boolean },
  ) {
    try {
      const settings = await aiSettings(this.db, tenantId);
      const min = settings.autoShortlistScore;
      if (min === null || screening.missingMustHave || screening.score < min)
        return;
      const moved = await this.advance(
        tenantId,
        applicationId,
        ApplicationStage.APPLIED,
        ApplicationStage.SHORTLISTED,
        `Automatic: resume score ${screening.score} (shortlisted at ${min} or more)`,
        { score: screening.score, threshold: min, screeningId: screening.id },
      );
      if (moved && settings.autoCallShortlisted && settings.callingEnabled)
        await this.callDue(
          tenantId,
          applicationId,
          `auto:screening:${screening.id}`,
        );
    } catch (error) {
      this.logger.warn(`Automatic shortlisting failed (${String(error)})`);
    }
  }

  /**
   * After a screening call's answers are assessed: move a candidate who
   * scored at least the organization's score (with no deal-breaker answer)
   * to interviews, and call them to book one.
   */
  async callAssessed(
    tenantId: string,
    callRequestId: string,
    assessment: { score: number | null; deal_breaker: boolean },
  ) {
    try {
      const request = await this.db.one<{
        application_id: string;
        purpose: string;
        round: number | null;
        interview_setup: unknown;
      }>(
        `SELECT cr.application_id,cr.purpose,cr.round,j.interview_setup FROM call_requests cr
         JOIN applications a ON a.tenant_id=cr.tenant_id AND a.id=cr.application_id
         JOIN jobs j ON j.tenant_id=a.tenant_id AND j.id=a.job_id
         WHERE cr.tenant_id=$1 AND cr.id=$2`,
        [tenantId, callRequestId],
      );
      if (!request || request.purpose !== 'SCREENING') return;
      if (request.round) {
        await this.roundAssessed(
          tenantId,
          callRequestId,
          request.application_id,
          assessment,
        );
        return;
      }
      const settings = await aiSettings(this.db, tenantId);
      const min = settings.autoInterviewScore;
      if (
        min === null ||
        assessment.score === null ||
        assessment.deal_breaker ||
        assessment.score < min
      )
        return;
      const moved = await this.advance(
        tenantId,
        request.application_id,
        ApplicationStage.SHORTLISTED,
        ApplicationStage.INTERVIEW,
        `Automatic: call score ${assessment.score} (moved to interviews at ${min} or more)`,
        { score: assessment.score, threshold: min, callRequestId },
      );
      if (!moved) return;
      await this.bookInterview(
        tenantId,
        request.application_id,
        request.interview_setup,
        settings.callingEnabled,
        `auto:scheduling:${callRequestId}`,
      );
    } catch (error) {
      this.logger.warn(
        `Automatic move to interviews failed (${String(error)})`,
      );
    }
  }

  /** The AI call that books the live interview, if the job is set up for it. */
  private async bookInterview(
    tenantId: string,
    applicationId: string,
    setup: unknown,
    callingEnabled: boolean,
    key: string,
  ) {
    if (!interviewSetup(setup)) {
      await this.skipped(
        tenantId,
        applicationId,
        'SCHEDULING',
        'The job has no interview booking set up.',
      );
      return;
    }
    if (callingEnabled)
      await this.call(tenantId, applicationId, 'SCHEDULING', key);
  }

  /**
   * An interview round's call was assessed: record the result. At the pass
   * mark (and no deal-breaker answer) the next round starts, or after the
   * last one the candidate moves to interviews and the AI books one. Below
   * it, nobody is rejected: a recruiter decides (and can let them continue).
   */
  private async roundAssessed(
    tenantId: string,
    callRequestId: string,
    applicationId: string,
    assessment: { score: number | null; deal_breaker: boolean },
  ) {
    const result = await this.rounds.recorded(
      tenantId,
      callRequestId,
      assessment,
    );
    if (!result) return;
    await audit(
      this.db,
      { tenantId, userId: null },
      'application.round_assessed',
      'application',
      applicationId,
      {
        round: result.round,
        score: result.score,
        passScore: result.passScore,
        passed: result.passed,
        dealBreaker: assessment.deal_breaker,
        callRequestId,
      },
    );
    if (result.passed)
      await this.afterRoundPassed(tenantId, applicationId, result.round);
  }

  /** The next round, or (after the last) the interview. */
  private async afterRoundPassed(
    tenantId: string,
    applicationId: string,
    round: number,
  ) {
    const next = await this.rounds.after(this.db, tenantId, round);
    if (next) {
      await this.callRound(
        tenantId,
        applicationId,
        next,
        `auto:round:${next.round}:${applicationId}`,
      );
      return;
    }
    const job = await this.db.one<{ interview_setup: unknown }>(
      `SELECT j.interview_setup FROM applications a JOIN jobs j ON j.tenant_id=a.tenant_id AND j.id=a.job_id
       WHERE a.tenant_id=$1 AND a.id=$2`,
      [tenantId, applicationId],
    );
    const moved = await this.advance(
      tenantId,
      applicationId,
      ApplicationStage.SHORTLISTED,
      ApplicationStage.INTERVIEW,
      'Automatic: passed every interview round (moved to interviews)',
      { rounds: 'all passed' },
    );
    if (!moved) return;
    await this.bookInterview(
      tenantId,
      applicationId,
      job?.interview_setup,
      (await aiSettings(this.db, tenantId)).callingEnabled,
      `auto:scheduling:rounds:${applicationId}`,
    );
  }

  /**
   * A recruiter lets a candidate who scored below the pass mark continue:
   * the round counts as passed and the next step starts.
   */
  async continueRound(
    tenantId: string,
    userId: string,
    applicationId: string,
    round: number,
  ) {
    const done = await this.rounds.overridden(
      tenantId,
      applicationId,
      round,
      userId,
    );
    if (!done)
      throw new ConflictException(
        'Only a round below its pass mark can be continued.',
      );
    await audit(
      this.db,
      { tenantId, userId },
      'application.round_continued',
      'application',
      applicationId,
      { round },
    );
    await this.afterRoundPassed(tenantId, applicationId, round);
    return { round, status: 'PASSED' };
  }

  /** Calls for the round a shortlisted candidate is due for, else the screening call. */
  private async callDue(tenantId: string, applicationId: string, key: string) {
    const plan = await this.rounds.next(this.db, tenantId, applicationId);
    if (plan) await this.callRound(tenantId, applicationId, plan, key);
    else await this.call(tenantId, applicationId, 'SCREENING', key);
  }

  private async callRound(
    tenantId: string,
    applicationId: string,
    plan: RoundPlan,
    key: string,
  ) {
    const purpose = plan.round === 3 ? 'CODING_INTRO' : 'SCREENING';
    const blocked = await this.rounds.blocker(tenantId, applicationId, plan);
    if (blocked) {
      await this.skipped(tenantId, applicationId, purpose, blocked);
      return;
    }
    const { questions } = await this.rounds.questionsFor(
      tenantId,
      applicationId,
      plan,
    );
    await this.call(tenantId, applicationId, purpose, key, {
      plan,
      questions,
    });
  }

  /**
   * The AI call that told a candidate about the coding round ended. If they
   * agreed, they're emailed their test; if they didn't want it, the round
   * waits for a recruiter (who can send the link anyway or continue them).
   */
  async codingIntroEnded(
    tenantId: string,
    callRequestId: string,
    outcome: string,
  ) {
    try {
      await runWithTenant(tenantId, async () => {
        const request = await this.db.one<{ application_id: string }>(
          "SELECT application_id FROM call_requests WHERE tenant_id=$1 AND id=$2 AND purpose='CODING_INTRO'",
          [tenantId, callRequestId],
        );
        if (!request) return;
        if (outcome === 'COMPLETED') {
          const invited = await this.coding.invite(
            tenantId,
            request.application_id,
            callRequestId,
            null,
          );
          if (invited.emailStatus === 'FAILED')
            this.logger.warn(
              'The coding test link couldn’t be emailed: a recruiter can send it again',
            );
          return;
        }
        if (outcome === 'DECLINED') {
          const declined = await this.rounds.codingDeclined(
            tenantId,
            callRequestId,
          );
          if (declined)
            await audit(
              this.db,
              { tenantId, userId: null },
              'application.round_declined',
              'application',
              declined.application_id,
              { round: 3, callRequestId },
            );
        }
      });
    } catch (error) {
      this.logger.warn(`The coding test invitation failed (${String(error)})`);
    }
  }

  /**
   * Housekeeping for one organization, run every few minutes: tests whose
   * time ran out are finished (grading what the candidate last saved), links
   * never used expire, and screen recordings past their retention are deleted.
   */
  async codingMaintenance(tenantId: string) {
    const finished = await this.coding.sweep(tenantId);
    for (const finish of finished) await this.codingFinished(tenantId, finish);
    const purged = await this.coding.purge(tenantId);
    return { codingFinished: finished.length, codingRecordingsPurged: purged };
  }

  /**
   * A coding test ended (submitted, or its time ran out; null: never taken):
   * record the result. At the pass mark the candidate moves on, as after the
   * other rounds; below it a recruiter decides.
   */
  async codingFinished(tenantId: string, finish: CodingFinish) {
    try {
      await runWithTenant(tenantId, async () => {
        const result = await this.rounds.codingScored(
          tenantId,
          finish.applicationId,
          finish.score,
        );
        if (!result) return;
        await audit(
          this.db,
          { tenantId, userId: null },
          'application.round_assessed',
          'application',
          finish.applicationId,
          {
            round: result.round,
            score: result.score,
            passScore: result.passScore,
            passed: result.passed,
            dealBreaker: false,
            coding: true,
          },
        );
        if (result.passed)
          await this.afterRoundPassed(
            tenantId,
            finish.applicationId,
            result.round,
          );
      });
    } catch (error) {
      this.logger.warn(
        `Recording a coding test result failed (${String(error)})`,
      );
    }
  }

  /** Moves an application on, if it's still at `from`. */
  private advance(
    tenantId: string,
    applicationId: string,
    from: ApplicationStage,
    to: ApplicationStage,
    note: string,
    details: Record<string, unknown>,
  ) {
    const system = { tenantId, userId: null };
    return this.db.transaction(async (tx) => {
      const moved = await tx.one(
        'UPDATE applications SET stage=$4,updated_at=now() WHERE tenant_id=$1 AND id=$2 AND stage=$3 RETURNING id',
        [tenantId, applicationId, from, to],
      );
      if (!moved) return false;
      await stageEvent(tx, system, applicationId, from, to, undefined, note);
      await audit(
        tx,
        system,
        to === ApplicationStage.SHORTLISTED
          ? 'application.auto_shortlisted'
          : 'application.auto_interview',
        'application',
        applicationId,
        details,
      );
      return true;
    });
  }

  /** Plans an AI call as HireAI, after the usual checks (consent etc.). */
  private async call(
    tenantId: string,
    applicationId: string,
    purpose: 'SCREENING' | 'SCHEDULING' | 'CODING_INTRO',
    idempotencyKey: string,
    round?: { plan: RoundPlan; questions: CallQuestion[] },
  ) {
    try {
      await this.db.transaction((tx) =>
        planCallRequest(
          tx,
          this.clock.now(),
          { tenantId, userId: null },
          {
            applicationId,
            language: CallLanguage.EN,
            // As far as the candidate's consent goes.
            recording: true,
            transcription: true,
            idempotencyKey,
          },
          { optionalConsents: true, purpose, ...(round ? { round } : {}) },
        ),
      );
    } catch (error) {
      await this.skipped(
        tenantId,
        applicationId,
        purpose,
        error instanceof HttpException ? error.message : 'Unexpected error',
      );
    }
  }

  /** Records why HireAI didn't place a call it would have. */
  private async skipped(
    tenantId: string,
    applicationId: string,
    purpose: string,
    reason: string,
  ) {
    this.logger.warn(
      `An automatic ${purpose.toLowerCase()} call wasn't planned: ${reason}`,
    );
    await audit(
      this.db,
      { tenantId, userId: null },
      'call.auto_not_planned',
      'application',
      applicationId,
      { purpose, reason: reason.slice(0, 200) },
    );
  }
}
