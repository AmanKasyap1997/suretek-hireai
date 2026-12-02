-- Interview rounds. After shortlisting, a candidate goes through AI call rounds
-- in order: round 1 (HR questions every candidate is asked), round 2 (questions
-- from the job and the candidate's own resume), later a coding round. A round
-- is passed at the organization's pass mark (default 70); only then does the
-- next one start, and after the last round the AI books the live interview.
-- Nobody is rejected automatically: a candidate below the pass mark waits for a
-- recruiter, who can let them continue.

-- An HR Admin's setup: which rounds are on, their pass marks, the standard HR
-- questions (same shape as a job's call questions) and how many technical
-- questions round 2 asks. Null: no rounds (the single screening call).
ALTER TABLE organization_ai_settings
 ADD COLUMN interview_rounds jsonb CHECK (interview_rounds IS NULL OR jsonb_typeof(interview_rounds)='object');
GRANT UPDATE(interview_rounds) ON organization_ai_settings TO hireai_app;

-- The round a call belongs to (null: a call outside the rounds).
ALTER TABLE call_requests
 ADD COLUMN round smallint CHECK (round IN (1,2,3));

-- Where each application stands in each round. Derived from the candidate's
-- call answers, so it is erased with them.
CREATE TABLE application_rounds (
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 application_id uuid NOT NULL,
 round smallint NOT NULL CHECK (round IN (1,2,3)),
 status text NOT NULL CHECK (status IN ('CALLING','PASSED','BELOW_PASS_MARK')),
 -- 0-100, once the round's call has been assessed.
 score smallint CHECK (score BETWEEN 0 AND 100),
 -- The pass mark in force when the round started.
 pass_score smallint NOT NULL CHECK (pass_score BETWEEN 1 AND 100),
 -- An answer the job treats as a deal-breaker: not passed whatever the score.
 deal_breaker boolean NOT NULL DEFAULT false,
 call_request_id uuid,
 -- A recruiter let the candidate continue below the pass mark.
 overridden_by uuid,
 decided_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (tenant_id, application_id, round),
 FOREIGN KEY (tenant_id, application_id) REFERENCES applications(tenant_id, id),
 FOREIGN KEY (tenant_id, call_request_id) REFERENCES call_requests(tenant_id, id)
);
CREATE INDEX application_rounds_call_idx ON application_rounds(tenant_id, call_request_id);
ALTER TABLE application_rounds ENABLE ROW LEVEL SECURITY;
ALTER TABLE application_rounds FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON application_rounds
 USING(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
-- DELETE is for candidate erasure only.
GRANT SELECT,INSERT,DELETE ON application_rounds TO hireai_app;
GRANT UPDATE(status,score,pass_score,deal_breaker,call_request_id,overridden_by,decided_at,updated_at)
 ON application_rounds TO hireai_app;
