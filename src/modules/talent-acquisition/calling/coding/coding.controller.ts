import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  StreamableFile,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Readable } from 'node:stream';
import { Actor, CurrentUser } from '../../../../shared/actor';
import { codingProblemSchema } from '../../../../shared/coding-problem';
import { Role } from '../../../../shared/enums';
import { RECRUITMENT_ROLES } from '../../../../shared/role-groups';
import { Roles } from '../../../../shared/roles.decorator';
import { BodySchema, parse } from '../../../../platform/http/validation';
import { codingDraftRequestSchema } from './coding.schemas';
import { CodingService } from './coding.service';

/** Round 3 for recruiters: the job's problem, a candidate's test and its recording. */
@ApiTags('Coding round')
@ApiBearerAuth()
@Roles(...RECRUITMENT_ROLES)
@Controller()
export class CodingController {
  constructor(private readonly coding: CodingService) {}

  @Get('jobs/:id/coding-problem')
  @Roles(...RECRUITMENT_ROLES, Role.HIRING_MANAGER)
  @ApiOperation({ summary: 'The job’s coding problem, with its approval' })
  problem(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) jobId: string,
  ) {
    return this.coding.problem(actor, jobId);
  }

  @Put('jobs/:id/coding-problem')
  @BodySchema(codingProblemSchema)
  @ApiOperation({
    summary:
      'Save the job’s coding problem as a draft: it must be approved again before candidates get it',
  })
  save(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) jobId: string,
    @Body() body: unknown,
  ) {
    return this.coding.saveProblem(
      actor,
      jobId,
      parse(codingProblemSchema, body),
    );
  }

  @Post('jobs/:id/coding-problem/draft')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @BodySchema(codingDraftRequestSchema)
  @ApiOperation({
    summary:
      'Ask the AI to draft a problem from the job; the expected outputs come from a reference solution run in the sandbox. Saved as a draft.',
  })
  draft(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) jobId: string,
    @Body() body: unknown,
  ) {
    return this.coding.draft(
      actor,
      jobId,
      parse(codingDraftRequestSchema, body ?? {}).guidance,
    );
  }

  @Post('jobs/:id/coding-problem/approve')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Approve the problem: candidates only get approved problems',
  })
  approve(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) jobId: string,
  ) {
    return this.coding.approve(actor, jobId);
  }

  @Get('applications/:id/coding')
  @ApiOperation({
    summary:
      'The application’s latest coding test: status, score, results, code, events and recording',
  })
  forApplication(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) applicationId: string,
  ) {
    return this.coding.forApplication(actor, applicationId);
  }

  @Post('applications/:id/coding/resend')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({
    summary:
      'Email the candidate a new test link (replaces one not used yet; no new call)',
  })
  resend(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) applicationId: string,
  ) {
    return this.coding.resend(actor, applicationId);
  }

  @Get('coding-sessions/:id/recording')
  @ApiOperation({
    summary: 'The screen recording of a coding test (WebM), while it is kept',
  })
  async recording(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) sessionId: string,
  ) {
    const parts = await this.coding.recordingParts(actor, sessionId);
    const coding = this.coding;
    // Part by part, so a long recording never sits whole in memory.
    const stream = Readable.from(
      (async function* () {
        for (const part of parts) yield await coding.readPart(part);
      })(),
    );
    return new StreamableFile(stream, {
      type: 'video/webm',
      disposition: 'inline; filename="coding-test-recording.webm"',
      length: parts.reduce((sum, p) => sum + p.bytes, 0),
    });
  }

  @Get('organization/ai-settings/coding-sandbox')
  @Roles(Role.HR_ADMIN)
  @ApiOperation({
    summary: 'Whether candidate code can run safely on this server',
  })
  sandbox() {
    return this.coding.sandboxView();
  }

  @Post('organization/ai-settings/coding-sandbox/check')
  @HttpCode(200)
  @Roles(Role.HR_ADMIN)
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Run the sandbox’s self-test now (about ten seconds)',
  })
  checkSandbox() {
    return this.coding.sandboxView(true);
  }
}
