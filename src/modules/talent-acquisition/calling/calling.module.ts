import { Module } from '@nestjs/common';
import { IntegrationsModule } from '../../../integrations';
import { CallingController } from './calling.controller';
import { CallingService } from './calling.service';
import { CallingClock } from './calling.clock';
import { CallDispatchService } from './call-dispatch.service';
import { CallMediaGateway } from './call-media.gateway';
import { CallRecordsService } from './call-records.service';
import { CallWebhooksController } from './call-webhooks.controller';
import { PhoneCallsService } from './phone-calls.service';
import { TestCallsService } from './test-calls.service';
import { CallAssessmentService } from './call-assessment.service';
import { OrganizationAiService } from '../../organization-integrations/organization-ai';
import { HiringAutomationService } from './hiring-automation.service';
import { InterviewBookingService } from './interview-booking';
import { InterviewRoundsService } from './interview-rounds.service';
import { CodingService } from './coding/coding.service';
import { CodingController } from './coding/coding.controller';
import { CodingPublicController } from './coding/coding-public.controller';
import { BubblewrapSandbox, CodeSandbox } from './coding/sandbox';

@Module({
  imports: [IntegrationsModule],
  controllers: [
    CallingController,
    CallWebhooksController,
    CodingController,
    CodingPublicController,
  ],
  providers: [
    CallingService,
    CallingClock,
    CallRecordsService,
    CallDispatchService,
    PhoneCallsService,
    TestCallsService,
    CallMediaGateway,
    CallAssessmentService,
    OrganizationAiService,
    InterviewBookingService,
    InterviewRoundsService,
    { provide: CodeSandbox, useClass: BubblewrapSandbox },
    CodingService,
    HiringAutomationService,
  ],
  exports: [
    CallingService,
    CallingClock,
    CallDispatchService,
    CallRecordsService,
    HiringAutomationService,
    InterviewRoundsService,
    CodingService,
    CallAssessmentService,
  ],
})
export class CallingModule {}
