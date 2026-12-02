-- Interview round 3: a timed coding test. After the AI call that tells a
-- candidate about it, they get an emailed link to a page with a timer, an
-- editor and a screen recording. Their code is run against test cases (sample
-- ones they see, hidden ones they don't) and scored; a recruiter approves each
-- job's problem first. Recordings are deleted after 15 days.

-- The job's coding problem, drafted by the AI and approved by a recruiter:
-- {status, problem, approved_by, approved_at}. Staff only: it holds the hidden
-- tests, so it is never part of the public job listing.
ALTER TABLE jobs
 ADD COLUMN coding_problem jsonb CHECK (coding_problem IS NULL OR jsonb_typeof(coding_problem)='object');
GRANT UPDATE(coding_problem) ON jobs TO hireai_app;

-- The call that tells a candidate about the coding round (no questions).
ALTER TABLE call_requests DROP CONSTRAINT call_requests_purpose_check;
ALTER TABLE call_requests
 ADD CONSTRAINT call_requests_purpose_check CHECK (purpose IN ('SCREENING','SCHEDULING','CODING_INTRO'));

-- A coding round whose link was emailed and is waiting for the candidate.
ALTER TABLE application_rounds DROP CONSTRAINT application_rounds_status_check;
ALTER TABLE application_rounds
 ADD CONSTRAINT application_rounds_status_check
 CHECK (status IN ('CALLING','INVITED','PASSED','BELOW_PASS_MARK'));

-- One candidate's coding test. The problem is copied here when the link is
-- sent, so later edits to the job don't change what they were asked.
CREATE TABLE coding_sessions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 application_id uuid NOT NULL,
 call_request_id uuid,
 -- SHA-256 of the one-time link's secret.
 token_hash text NOT NULL,
 status text NOT NULL DEFAULT 'INVITED' CHECK (status IN ('INVITED','STARTED','SUBMITTED','EXPIRED')),
 problem jsonb NOT NULL CHECK (jsonb_typeof(problem)='object'),
 minutes smallint NOT NULL CHECK (minutes BETWEEN 10 AND 240),
 invite_expires_at timestamptz NOT NULL,
 started_at timestamptz,
 deadline_at timestamptz,
 submitted_at timestamptz,
 language text CHECK (language IN ('python','javascript')),
 code text CHECK (length(code) <= 60000),
 runs smallint NOT NULL DEFAULT 0,
 results jsonb CHECK (results IS NULL OR jsonb_typeof(results)='array'),
 score smallint CHECK (score BETWEEN 0 AND 100),
 recording_consent boolean NOT NULL DEFAULT false,
 email_status text CHECK (email_status IN ('PENDING','SENT','FAILED')),
 -- Tab switches, pastes, screen sharing stopping: facts for the recruiter.
 events jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(events)='array' AND jsonb_array_length(events) <= 500),
 recording_purged_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (tenant_id, id),
 UNIQUE (tenant_id, token_hash),
 FOREIGN KEY (tenant_id, application_id) REFERENCES applications(tenant_id, id),
 FOREIGN KEY (tenant_id, call_request_id) REFERENCES call_requests(tenant_id, id)
);
-- One open test per application: a new link replaces the old one.
CREATE UNIQUE INDEX coding_sessions_open_idx
 ON coding_sessions(tenant_id, application_id) WHERE status IN ('INVITED','STARTED');
CREATE INDEX coding_sessions_application_idx
 ON coding_sessions(tenant_id, application_id, created_at DESC);
ALTER TABLE coding_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE coding_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON coding_sessions
 USING(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
-- DELETE is for candidate erasure only.
GRANT SELECT,INSERT,DELETE ON coding_sessions TO hireai_app;
GRANT UPDATE(token_hash,status,minutes,invite_expires_at,started_at,deadline_at,submitted_at,language,code,
 runs,results,score,recording_consent,email_status,events,recording_purged_at,updated_at)
 ON coding_sessions TO hireai_app;

-- The screen recording, in the order the browser sent it. Each part is an
-- object in private storage; all of them are deleted after 15 days.
CREATE TABLE coding_recording_chunks (
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 session_id uuid NOT NULL,
 seq integer NOT NULL CHECK (seq >= 0),
 object_key text NOT NULL,
 version_id text,
 bytes integer NOT NULL CHECK (bytes > 0),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (tenant_id, session_id, seq),
 FOREIGN KEY (tenant_id, session_id) REFERENCES coding_sessions(tenant_id, id)
);
ALTER TABLE coding_recording_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE coding_recording_chunks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON coding_recording_chunks
 USING(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
GRANT SELECT,INSERT,DELETE ON coding_recording_chunks TO hireai_app;
