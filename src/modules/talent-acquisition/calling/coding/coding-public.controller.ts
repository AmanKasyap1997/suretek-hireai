import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Req,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { BodySchema, parse } from '../../../../platform/http/validation';
import { Public } from '../../../../shared/roles.decorator';
import { HiringAutomationService } from '../hiring-automation.service';
import {
  codingCodeSchema,
  codingEventSchema,
  codingOpenSchema,
  codingSlugSchema,
  codingStartSchema,
  codingTokenSchema,
} from './coding.schemas';
import { CodingService } from './coding.service';

/**
 * The candidate's coding test page. There is no login: the link emailed to
 * the candidate carries a secret token, sent in each request's body (or, for
 * the screen recording's parts, a header), never in a URL path or query.
 */
@Public()
@Throttle({ default: { limit: 300, ttl: 60_000 } })
@Controller('public/:tenantSlug/coding')
export class CodingPublicController {
  constructor(
    private readonly coding: CodingService,
    private readonly automation: HiringAutomationService,
  ) {}

  @Post('open')
  @HttpCode(200)
  @BodySchema(codingOpenSchema)
  open(@Param('tenantSlug') slug: string, @Body() body: unknown) {
    return this.coding.open(
      parse(codingSlugSchema, slug),
      parse(codingOpenSchema, body).token,
    );
  }

  @Post('start')
  @HttpCode(200)
  @BodySchema(codingStartSchema)
  start(@Param('tenantSlug') slug: string, @Body() body: unknown) {
    const input = parse(codingStartSchema, body);
    return this.coding.start(parse(codingSlugSchema, slug), input.token, {
      language: input.language,
    });
  }

  @Post('save')
  @HttpCode(200)
  @BodySchema(codingCodeSchema)
  save(@Param('tenantSlug') slug: string, @Body() body: unknown) {
    const input = parse(codingCodeSchema, body);
    return this.coding.save(parse(codingSlugSchema, slug), input.token, input);
  }

  @Post('run')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @BodySchema(codingCodeSchema)
  run(@Param('tenantSlug') slug: string, @Body() body: unknown) {
    const input = parse(codingCodeSchema, body);
    return this.coding.run(parse(codingSlugSchema, slug), input.token, input);
  }

  @Post('submit')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @BodySchema(codingCodeSchema)
  async submit(@Param('tenantSlug') slug: string, @Body() body: unknown) {
    const input = parse(codingCodeSchema, body);
    const done = await this.coding.submit(
      parse(codingSlugSchema, slug),
      input.token,
      input,
    );
    // The round moves on from the score; the candidate only sees it was received.
    await this.automation.codingFinished(done.tenantId, {
      applicationId: done.applicationId,
      score: done.score,
    });
    return done.view;
  }

  @Post('event')
  @HttpCode(200)
  @BodySchema(codingEventSchema)
  async event(@Param('tenantSlug') slug: string, @Body() body: unknown) {
    const input = parse(codingEventSchema, body);
    const result = await this.coding.event(
      parse(codingSlugSchema, slug),
      input.token,
      input,
    );
    // Leaving the test too often ends it: the round moves on from the score.
    if ('finish' in result && result.finish) {
      const { tenantId, ...finish } = result.finish;
      await this.automation.codingFinished(tenantId, finish);
    }
    return 'ended' in result
      ? {
          saved: result.saved,
          ended: result.ended,
          warnings_left: result.warnings_left,
        }
      : result;
  }

  /** One part of the screen recording (raw bytes, at most 900 KB). */
  @Post('recording/:seq')
  @HttpCode(200)
  async chunk(
    @Param('tenantSlug') slug: string,
    @Param('seq', ParseIntPipe) seq: number,
    @Headers('x-coding-token') token: string | undefined,
    @Req() req: Request,
  ) {
    const bytes: unknown = req.body;
    if (!Buffer.isBuffer(bytes) || seq < 0 || seq > 100_000)
      throw new BadRequestException('Send the recording part as raw bytes.');
    return this.coding.chunk(
      parse(codingSlugSchema, slug),
      parse(codingTokenSchema, token ?? ''),
      seq,
      bytes,
    );
  }
}
