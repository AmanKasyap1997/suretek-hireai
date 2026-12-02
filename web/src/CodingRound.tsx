import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faXmark } from '@fortawesome/free-solid-svg-icons';
import { api } from './api';

export type CodingLanguage = 'python' | 'javascript';
export const languageLabels: Record<CodingLanguage, string> = {
  python: 'Python 3',
  javascript: 'JavaScript (Node.js)',
};

type Test = {
  id: string;
  input: string;
  expected_output: string;
  hidden: boolean;
  weight: number;
};
type Problem = {
  title: string;
  statement: string;
  input_format: string;
  output_format: string;
  constraints: string;
  languages: CodingLanguage[];
  starter: Partial<Record<CodingLanguage, string>>;
  tests: Test[];
  time_limit_ms: number;
  memory_mb: number;
};
type JobProblem = {
  status: 'DRAFT' | 'APPROVED';
  problem: Problem;
  ai_drafted: boolean;
  approved_by: string | null;
  approved_at: string | null;
};
export type SandboxView = {
  ok: boolean;
  checked_at: string | null;
  reason: string | null;
  checks: { name: string; ok: boolean; detail: string }[];
  recording_days: number;
};

/** The form's text boxes: numbers stay text until they are saved. */
type Form = {
  title: string;
  statement: string;
  inputFormat: string;
  outputFormat: string;
  constraints: string;
  languages: CodingLanguage[];
  starterPython: string;
  starterJavascript: string;
  timeLimit: string;
  memory: string;
  tests: (Omit<Test, 'weight'> & { weight: string })[];
};

const blankTests = (): Form['tests'] => [
  { id: 't1', input: '', expected_output: '', hidden: false, weight: '1' },
  { id: 't2', input: '', expected_output: '', hidden: true, weight: '1' },
  { id: 't3', input: '', expected_output: '', hidden: true, weight: '1' },
];

const toForm = (problem: Problem | null): Form => ({
  title: problem?.title ?? '',
  statement: problem?.statement ?? '',
  inputFormat: problem?.input_format ?? '',
  outputFormat: problem?.output_format ?? '',
  constraints: problem?.constraints ?? '',
  languages: problem?.languages ?? ['python', 'javascript'],
  starterPython: problem?.starter.python ?? '',
  starterJavascript: problem?.starter.javascript ?? '',
  timeLimit: String(problem?.time_limit_ms ?? 2000),
  memory: String(problem?.memory_mb ?? 256),
  tests: problem
    ? problem.tests.map((t) => ({ ...t, weight: String(t.weight) }))
    : blankTests(),
});

const whole = (text: string, min: number, max: number) => {
  const value = Number(text);
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
};

/** The form as the problem the server saves, or why it can't be. */
function toProblem(form: Form): Problem | string {
  const timeLimit = whole(form.timeLimit, 500, 10_000);
  const memory = whole(form.memory, 32, 512);
  if (form.title.trim().length < 3) return 'Give the problem a title.';
  if (form.statement.trim().length < 20)
    return 'Describe the problem in at least 20 characters.';
  if (!form.languages.length) return 'Offer at least one language.';
  if (timeLimit === null) return 'The time limit is 500 to 10000 milliseconds.';
  if (memory === null) return 'The memory limit is 32 to 512 MB.';
  if (form.tests.length < 3) return 'Add at least three tests.';
  if (!form.tests.some((t) => !t.hidden))
    return 'Show at least one test to candidates as a sample.';
  if (!form.tests.some((t) => t.hidden))
    return 'Keep at least one test hidden.';
  const weights = form.tests.map((t) => whole(t.weight, 1, 10));
  if (weights.includes(null))
    return 'A test’s weight is a whole number 1 to 10.';
  if (form.tests.some((t) => !t.expected_output.trim()))
    return 'Every test needs its expected output.';
  return {
    title: form.title.trim(),
    statement: form.statement.trim(),
    input_format: form.inputFormat.trim(),
    output_format: form.outputFormat.trim(),
    constraints: form.constraints.trim(),
    languages: form.languages,
    starter: {
      ...(form.languages.includes('python')
        ? { python: form.starterPython }
        : {}),
      ...(form.languages.includes('javascript')
        ? { javascript: form.starterJavascript }
        : {}),
    },
    tests: form.tests.map((t, i) => ({
      id: t.id || `t${i + 1}`,
      input: t.input.endsWith('\n') || !t.input ? t.input : `${t.input}\n`,
      expected_output: t.expected_output,
      hidden: t.hidden,
      weight: Number(t.weight),
    })),
    time_limit_ms: timeLimit,
    memory_mb: memory,
  };
}

/**
 * A job's coding problem for round 3: written by hand or drafted by the AI,
 * then approved by a recruiter. Candidates only ever get an approved problem.
 */
export function CodingProblemDialog({
  job,
  onClose,
  onSaved,
}: {
  job: { id: string; title: string };
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const queryClient = useQueryClient();
  const queryKey = ['coding-problem', job.id];
  const query = useQuery({
    queryKey,
    queryFn: () =>
      api<{ problem: JobProblem | null; sandbox: SandboxView | null }>(
        `/jobs/${job.id}/coding-problem`,
      ),
    retry: false,
  });
  const saved = query.data?.problem ?? null;
  const [form, setForm] = useState<Form | null>(null);
  const [guidance, setGuidance] = useState('');
  const [busy, setBusy] = useState<'' | 'save' | 'approve' | 'draft'>('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    heading.current?.focus();
    return () => opener?.focus();
  }, []);

  const value = form ?? toForm(saved?.problem ?? null);
  const dirty = form !== null;
  const change = (patch: Partial<Form>) => {
    setForm({ ...value, ...patch });
    setMessage('');
  };
  const setTest = (index: number, patch: Partial<Form['tests'][number]>) =>
    change({
      tests: value.tests.map((t, i) => (i === index ? { ...t, ...patch } : t)),
    });
  const toggleLanguage = (language: CodingLanguage) =>
    change({
      languages: value.languages.includes(language)
        ? value.languages.filter((l) => l !== language)
        : [...value.languages, language],
    });

  async function run<T>(
    kind: 'save' | 'approve' | 'draft',
    work: () => Promise<T>,
    fallback: string,
  ) {
    setBusy(kind);
    setError('');
    setMessage('');
    try {
      return await work();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : fallback);
      return undefined;
    } finally {
      setBusy('');
    }
  }
  const received = (result: JobProblem) => {
    queryClient.setQueryData(queryKey, (old: typeof query.data) => ({
      problem: result,
      sandbox: old?.sandbox ?? null,
    }));
    setForm(null);
  };

  async function save(event?: FormEvent) {
    event?.preventDefault();
    const problem = toProblem(value);
    if (typeof problem === 'string') return setError(problem);
    const result = await run(
      'save',
      () =>
        api<JobProblem>(`/jobs/${job.id}/coding-problem`, {
          method: 'PUT',
          body: JSON.stringify(problem),
        }),
      'The problem couldn’t be saved.',
    );
    if (result) {
      received(result);
      setMessage('Saved as a draft. Approve it so candidates can get it.');
    }
  }
  async function approve() {
    const result = await run(
      'approve',
      () =>
        api<JobProblem>(`/jobs/${job.id}/coding-problem/approve`, {
          method: 'POST',
        }),
      'The problem couldn’t be approved.',
    );
    if (result) {
      received(result);
      onSaved(
        `The coding problem for ${job.title} is approved. Candidates who reach the coding round get it.`,
      );
    }
  }
  async function draft() {
    if (
      (saved || dirty) &&
      !window.confirm(
        'Replace the current problem with a new AI draft? It will need approval again.',
      )
    )
      return;
    const result = await run(
      'draft',
      () =>
        api<JobProblem>(`/jobs/${job.id}/coding-problem/draft`, {
          method: 'POST',
          body: JSON.stringify(
            guidance.trim() ? { guidance: guidance.trim() } : {},
          ),
        }),
      'The AI couldn’t draft a problem.',
    );
    if (result) {
      received(result);
      setMessage(
        'Drafted. Read the problem and check the tests yourself before you approve it.',
      );
    }
  }

  const sandbox = query.data?.sandbox;
  return (
    <div
      className="job-dialog-backdrop"
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose();
      }}
    >
      <div
        className="job-dialog cand-dialog coding-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header className="job-dialog-header">
          <div>
            <h2 id={titleId} ref={heading} tabIndex={-1}>
              Coding round
            </h2>
            <p>
              {job.title}: the problem candidates solve in round 3. Their code
              runs against the tests below; hidden tests count toward the score
              but are never shown.
            </p>
          </div>
          <button
            type="button"
            className="channel-icon-button"
            aria-label="Close"
            onClick={onClose}
          >
            <FontAwesomeIcon icon={faXmark} aria-hidden="true" />
          </button>
        </header>
        {query.isPending ? (
          <p role="status">Loading…</p>
        ) : query.isError ? (
          <p role="alert" className="form-error">
            The problem couldn’t be loaded.{' '}
            <button type="button" onClick={() => void query.refetch()}>
              Retry
            </button>
          </p>
        ) : (
          <form className="cand-form" noValidate onSubmit={(e) => void save(e)}>
            <p
              className="coding-state"
              data-status={dirty ? 'EDITED' : (saved?.status ?? 'NONE')}
              role="status"
            >
              {dirty
                ? 'Unsaved changes'
                : !saved
                  ? 'No problem yet'
                  : saved.status === 'APPROVED'
                    ? 'Approved: candidates get this problem'
                    : 'Draft: candidates don’t get it until it is approved'}
              {saved?.ai_drafted && !dirty ? ' · drafted by AI' : ''}
            </p>
            {sandbox && !sandbox.ok && (
              <p role="alert" className="form-error">
                Code can’t be run safely on this server yet
                {sandbox.reason ? ` (${sandbox.reason})` : ''}. AI drafts and
                the coding round are on hold until an HR Admin fixes it in
                Integrations.
              </p>
            )}
            <div className="coding-draft-row">
              <input
                aria-label="What the AI should focus on"
                placeholder="Optional: what the AI should focus on (for example “strings and hash maps, easy”)"
                value={guidance}
                maxLength={1000}
                onChange={(e) => setGuidance(e.target.value)}
              />
              <button
                type="button"
                disabled={busy !== '' || (!!sandbox && !sandbox.ok)}
                onClick={() => void draft()}
              >
                {busy === 'draft' ? 'Drafting…' : 'Draft with AI'}
              </button>
            </div>

            <label className="form-field">
              Title
              <input
                value={value.title}
                maxLength={120}
                onChange={(e) => change({ title: e.target.value })}
              />
            </label>
            <label className="form-field">
              Problem statement
              <textarea
                rows={6}
                value={value.statement}
                maxLength={8000}
                onChange={(e) => change({ statement: e.target.value })}
              />
            </label>
            <div className="coding-grid">
              <label className="form-field">
                Input format
                <textarea
                  rows={3}
                  value={value.inputFormat}
                  onChange={(e) => change({ inputFormat: e.target.value })}
                />
              </label>
              <label className="form-field">
                Output format
                <textarea
                  rows={3}
                  value={value.outputFormat}
                  onChange={(e) => change({ outputFormat: e.target.value })}
                />
              </label>
              <label className="form-field">
                Constraints
                <textarea
                  rows={3}
                  value={value.constraints}
                  onChange={(e) => change({ constraints: e.target.value })}
                />
              </label>
            </div>
            <div className="coding-grid">
              <fieldset className="form-field">
                <legend>Languages</legend>
                {(Object.keys(languageLabels) as CodingLanguage[]).map((l) => (
                  <label key={l} className="ai-setting-check">
                    <input
                      type="checkbox"
                      checked={value.languages.includes(l)}
                      onChange={() => toggleLanguage(l)}
                    />
                    <span>{languageLabels[l]}</span>
                  </label>
                ))}
              </fieldset>
              <label className="form-field">
                Time limit per test (ms)
                <input
                  type="number"
                  min={500}
                  max={10000}
                  value={value.timeLimit}
                  onChange={(e) => change({ timeLimit: e.target.value })}
                />
              </label>
              <label className="form-field">
                Memory limit (MB)
                <input
                  type="number"
                  min={32}
                  max={512}
                  value={value.memory}
                  onChange={(e) => change({ memory: e.target.value })}
                />
              </label>
            </div>
            {value.languages.includes('python') && (
              <label className="form-field">
                Starting code: Python
                <textarea
                  className="code-input"
                  rows={4}
                  value={value.starterPython}
                  onChange={(e) => change({ starterPython: e.target.value })}
                />
              </label>
            )}
            {value.languages.includes('javascript') && (
              <label className="form-field">
                Starting code: JavaScript
                <textarea
                  className="code-input"
                  rows={4}
                  value={value.starterJavascript}
                  onChange={(e) =>
                    change({ starterJavascript: e.target.value })
                  }
                />
              </label>
            )}

            <h3>Tests</h3>
            <p className="ai-screening-hint">
              The program reads the input on standard input and must print the
              expected output (trailing spaces and blank lines at the end don’t
              matter). The score is the share of the tests’ weight that passes.
            </p>
            <ol className="coding-tests">
              {value.tests.map((t, i) => (
                <li key={i}>
                  <label className="form-field">
                    Input of test {i + 1}
                    <textarea
                      className="code-input"
                      rows={3}
                      value={t.input}
                      onChange={(e) => setTest(i, { input: e.target.value })}
                    />
                  </label>
                  <label className="form-field">
                    Expected output of test {i + 1}
                    <textarea
                      className="code-input"
                      rows={3}
                      value={t.expected_output}
                      onChange={(e) =>
                        setTest(i, { expected_output: e.target.value })
                      }
                    />
                  </label>
                  <div className="coding-test-side">
                    <label className="ai-setting-check">
                      <input
                        type="checkbox"
                        checked={t.hidden}
                        onChange={(e) =>
                          setTest(i, { hidden: e.target.checked })
                        }
                      />
                      <span>Hidden from candidates</span>
                    </label>
                    <label className="form-field">
                      Weight of test {i + 1}
                      <input
                        type="number"
                        min={1}
                        max={10}
                        value={t.weight}
                        onChange={(e) => setTest(i, { weight: e.target.value })}
                      />
                    </label>
                    <button
                      type="button"
                      aria-label={`Remove test ${i + 1}`}
                      disabled={value.tests.length <= 3}
                      onClick={() =>
                        change({ tests: value.tests.filter((_, n) => n !== i) })
                      }
                    >
                      Remove
                    </button>
                  </div>
                </li>
              ))}
            </ol>
            <div className="int-card-actions">
              <button
                type="button"
                disabled={value.tests.length >= 30}
                onClick={() =>
                  change({
                    tests: [
                      ...value.tests,
                      {
                        id: `t${value.tests.length + 1}-${crypto.randomUUID().slice(0, 4)}`,
                        input: '',
                        expected_output: '',
                        hidden: true,
                        weight: '1',
                      },
                    ],
                  })
                }
              >
                Add test
              </button>
            </div>

            {error && (
              <p role="alert" className="form-error">
                {error}
              </p>
            )}
            {message && (
              <p role="status" className="form-success">
                {message}
              </p>
            )}
            <div className="int-card-actions">
              <button
                className="button-primary"
                disabled={busy !== '' || (!!saved && !dirty)}
              >
                {busy === 'save' ? 'Saving…' : 'Save draft'}
              </button>
              <button
                type="button"
                disabled={
                  busy !== '' ||
                  dirty ||
                  !saved ||
                  saved.status === 'APPROVED' ||
                  (!!sandbox && !sandbox.ok)
                }
                onClick={() => void approve()}
              >
                {busy === 'approve' ? 'Approving…' : 'Approve for candidates'}
              </button>
              <button type="button" onClick={onClose}>
                Close
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- settings

/** Integrations: whether this server can run candidates' code safely. */
export function CodingSandboxStatus() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['coding-sandbox'],
    queryFn: () => api<SandboxView>('/organization/ai-settings/coding-sandbox'),
    retry: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (query.isPending) return <p role="status">Checking the code runner…</p>;
  if (query.isError)
    return (
      <p role="alert" className="form-error">
        The code runner’s state couldn’t be loaded.
      </p>
    );
  const status = query.data;
  return (
    <div className="coding-sandbox" aria-label="Code runner">
      <p data-ok={status.ok} role="status">
        <strong>
          {status.ok ? 'Code runner ready' : 'Code runner not ready'}
        </strong>
        {status.reason ? `: ${status.reason}` : ''}
        {status.checked_at
          ? ` · checked ${new Date(status.checked_at).toLocaleString()}`
          : ''}
      </p>
      {!status.ok && (
        <p className="ai-screening-hint">
          Round 3 runs candidates’ code on this server, so it stays off until
          the code runner passes its safety self-test. Your server administrator
          sets it up (see docs/hiring-automation.md, “Coding round”).
        </p>
      )}
      {status.checks.length > 0 && (
        <details>
          <summary>Self-test results</summary>
          <ul>
            {status.checks.map((c) => (
              <li key={c.name} data-ok={c.ok}>
                {c.ok ? '✓' : '✗'} {c.name}: {c.detail}
              </li>
            ))}
          </ul>
        </details>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError('');
          try {
            const result = await api<SandboxView>(
              '/organization/ai-settings/coding-sandbox/check',
              { method: 'POST' },
            );
            queryClient.setQueryData(['coding-sandbox'], result);
          } catch (reason) {
            setError(
              reason instanceof Error
                ? reason.message
                : 'The check couldn’t run.',
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? 'Checking…' : 'Check the code runner now'}
      </button>
    </div>
  );
}

// ------------------------------------------------------------ on an application

type Result = {
  id: string;
  hidden: boolean;
  status: string;
  time_ms: number;
  input?: string;
  expected_output?: string;
  actual_output?: string;
  error?: string;
};
type Session = {
  id: string;
  status: 'INVITED' | 'STARTED' | 'SUBMITTED' | 'EXPIRED';
  email_status: string | null;
  title: string;
  minutes: number;
  invite_expires_at: string;
  started_at: string | null;
  deadline_at: string | null;
  submitted_at: string | null;
  language: CodingLanguage | null;
  code: string | null;
  runs: number;
  score: number | null;
  results: Result[] | null;
  tests: number;
  events: { type: string; at: string; detail?: string | number }[];
  recording: {
    consent: boolean;
    chunks: number;
    bytes: number;
    purged: boolean;
    delete_after: string;
  };
};

const eventLabels: Record<string, string> = {
  left_test: 'Switched to another tab or window',
  ended_for_leaving: 'Test ended: left the test a second time',
  tab_hidden: 'Switched to another tab or window',
  window_blur: 'Left the test window',
  paste: 'Tried to paste (blocked)',
  copy: 'Copied text',
  screen_share_stopped: 'Stopped sharing the screen',
  screen_share_started: 'Started sharing the screen',
  fullscreen_exit: 'Left full screen',
  auto_submitted: 'Submitted automatically when time ran out',
};

const statusText: Record<string, string> = {
  PASSED: 'Passed',
  FAILED: 'Wrong answer',
  TIME_LIMIT: 'Too slow',
  MEMORY_LIMIT: 'Used too much memory',
  RUNTIME_ERROR: 'Crashed',
  OUTPUT_LIMIT: 'Printed too much',
};

const when = (value: string | null) =>
  value ? new Date(value).toLocaleString() : '—';

/**
 * On an application: the candidate's coding test, as the recruiter sees it:
 * the score, each test, the code, what happened during the test, and the
 * screen recording while it is kept.
 */
export function CodingResult({ applicationId }: { applicationId: string }) {
  const queryClient = useQueryClient();
  const key = ['application-coding', applicationId];
  const query = useQuery({
    queryKey: key,
    queryFn: () =>
      api<{ session: Session | null; coding_round?: boolean }>(
        `/applications/${applicationId}/coding`,
      ),
    retry: false,
  });
  const titleId = useId();
  const [watching, setWatching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  if (query.isPending) return null;
  if (query.isError)
    return (
      <p role="alert" className="form-error">
        The coding test couldn’t be loaded.
      </p>
    );
  const session = query.data.session;
  // Nothing to show while the round is off and no test was ever sent.
  if (!session && query.data.coding_round === false) return null;
  /** The section on the application: always open, with its own heading. */
  const section = (children: ReactNode) => (
    <section
      className="application-section coding-section"
      aria-labelledby={titleId}
    >
      <h3 id={titleId}>Coding test (round 3)</h3>
      {children}
    </section>
  );

  async function resend() {
    if (
      !window.confirm(
        'Email the candidate a new test link? A link they have not used yet stops working.',
      )
    )
      return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await api<{ emailStatus: string }>(
        `/applications/${applicationId}/coding/resend`,
        { method: 'POST' },
      );
      setMessage(
        result.emailStatus === 'SENT'
          ? 'A new test link was emailed to the candidate.'
          : 'The email couldn’t be sent. Check the organization’s email settings.',
      );
      await queryClient.invalidateQueries({ queryKey: key });
      await queryClient.invalidateQueries({
        queryKey: ['application-calls', applicationId],
      });
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : 'The link couldn’t be sent.',
      );
    } finally {
      setBusy(false);
    }
  }

  const resendButton = (
    <button type="button" disabled={busy} onClick={() => void resend()}>
      {busy ? 'Sending…' : 'Email a new test link'}
    </button>
  );
  const notices = (
    <>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="form-success">
          {message}
        </p>
      )}
    </>
  );

  if (!session)
    return section(
      <div className="coding-result" aria-label="Coding test">
        <p className="muted">
          No coding test has been sent yet. The AI call about the round sends
          it; you can also email the link yourself.
        </p>
        {resendButton}
        {notices}
      </div>,
    );

  const sample = (session.results ?? []).filter((r) => !r.hidden);
  const hidden = (session.results ?? []).filter((r) => r.hidden);
  const counts = new Map<string, number>();
  for (const e of session.events)
    counts.set(e.type, (counts.get(e.type) ?? 0) + 1);
  const endedForLeaving = counts.has('ended_for_leaving');
  return section(
    <div className="coding-result" aria-label="Coding test">
      <p className="coding-summary">
        <strong>
          {session.status === 'SUBMITTED'
            ? `${endedForLeaving ? 'Ended early (left the test after the warning)' : 'Submitted'} · score ${session.score ?? 0}`
            : session.status === 'STARTED'
              ? 'In progress'
              : session.status === 'EXPIRED'
                ? 'Not taken: the link expired or was replaced'
                : 'Waiting for the candidate to start'}
        </strong>{' '}
        · {session.title} · {session.minutes} minutes
        {session.language ? ` · ${languageLabels[session.language]}` : ''}
        {session.email_status === 'FAILED'
          ? ' · the link email couldn’t be sent'
          : ''}
      </p>
      <p className="muted">
        Started {when(session.started_at)} · submitted{' '}
        {when(session.submitted_at)} · {session.runs} test runs
      </p>
      {session.status === 'SUBMITTED' && (
        <>
          <table className="coding-results">
            <caption className="sr-only">Test results</caption>
            <thead>
              <tr>
                <th scope="col">Test</th>
                <th scope="col">Result</th>
                <th scope="col">Time</th>
              </tr>
            </thead>
            <tbody>
              {sample.map((r, i) => (
                <tr key={r.id} data-status={r.status}>
                  <td>
                    Sample {i + 1}
                    {r.input !== undefined && (
                      <details>
                        <summary>Details</summary>
                        <pre>Input: {r.input}</pre>
                        <pre>Expected: {r.expected_output}</pre>
                        <pre>Printed: {r.actual_output}</pre>
                        {r.error && <pre>Error: {r.error}</pre>}
                      </details>
                    )}
                  </td>
                  <td>{statusText[r.status] ?? r.status}</td>
                  <td>{r.time_ms} ms</td>
                </tr>
              ))}
              {hidden.map((r, i) => (
                <tr key={r.id} data-status={r.status}>
                  <td>Hidden test {i + 1}</td>
                  <td>{statusText[r.status] ?? r.status}</td>
                  <td>{r.time_ms} ms</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {session.code && (
        <>
          <h4>
            Code the candidate wrote
            {session.language ? ` (${languageLabels[session.language]})` : ''}
          </h4>
          <pre className="coding-code">{session.code}</pre>
        </>
      )}
      {session.events.length > 0 && (
        <details>
          <summary>
            What happened during the test ({session.events.length})
          </summary>
          <p className="ai-screening-hint">
            Facts only: they don’t change the score, and leaving the window or
            pasting is not proof of anything.
          </p>
          <ul>
            {[...counts].map(([type, n]) => (
              <li key={type}>
                {eventLabels[type] ?? type}: {n}×
              </li>
            ))}
          </ul>
        </details>
      )}
      <h4>Screen recording</h4>
      {session.recording.purged ? (
        <p className="muted">
          The screen recording was deleted after its retention period.
        </p>
      ) : session.recording.chunks > 0 ? (
        watching ? (
          <video
            className="coding-recording"
            controls
            autoPlay
            src={`/api/v1/coding-sessions/${session.id}/recording`}
          >
            Your browser can’t play this recording.
          </video>
        ) : (
          <p>
            <button type="button" onClick={() => setWatching(true)}>
              Watch the screen recording
            </button>{' '}
            <small className="muted">
              {(session.recording.bytes / 1_000_000).toFixed(1)} MB · deleted
              after{' '}
              {new Date(session.recording.delete_after).toLocaleDateString()}
            </small>
          </p>
        )
      ) : (
        <p className="muted">
          {session.status === 'INVITED'
            ? 'It starts when the candidate starts the test.'
            : 'No screen recording was received.'}
        </p>
      )}
      {session.status !== 'STARTED' && resendButton}
      {notices}
    </div>,
  );
}
