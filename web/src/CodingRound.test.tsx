import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import {
  CodingProblemDialog,
  CodingResult,
  CodingSandboxStatus,
} from './CodingRound';
import { InterviewRoundsSettings, RoundsProgress } from './InterviewRounds';

vi.setConfig({ testTimeout: 20000 });
afterEach(() => vi.unstubAllGlobals());

const ready = {
  ok: true,
  checked_at: '2026-01-01T10:00:00Z',
  reason: null,
  checks: [{ name: 'No network', ok: true, detail: 'only loopback' }],
  recording_days: 15,
};
const wrap = (node: React.ReactNode) => (
  <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>
);

const test = (id: string, hidden: boolean, out = '3\n') => ({
  id,
  input: '1 2\n',
  expected_output: out,
  hidden,
  weight: 1,
});
const problem = {
  title: 'Add two numbers',
  statement: 'Read two integers and print their sum on one line.',
  input_format: 'a b',
  output_format: 'a + b',
  constraints: '',
  languages: ['python', 'javascript'],
  starter: { python: '# TODO\n' },
  tests: [test('t1', false), test('t2', true), test('t3', true)],
  time_limit_ms: 2000,
  memory_mb: 256,
};

it('turns the coding round on, with its pass mark and minutes, and shows whether the code runner is ready', async () => {
  const puts: { coding?: unknown }[] = [];
  const config = {
    hr: { enabled: false, passScore: 70 },
    technical: { enabled: false, passScore: 70, questionCount: 6 },
    coding: { enabled: false, passScore: 70, minutes: 60 },
    hrQuestions: [],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url.endsWith('/organization/ai-settings/rounds')) {
        const body = JSON.parse(String(init.body));
        puts.push(body);
        return Response.json({
          rounds: { config: body, saved: true, suggested_hr_questions: [] },
        });
      }
      if (url.endsWith('/organization/ai-settings/coding-sandbox'))
        return Response.json({
          ...ready,
          ok: false,
          reason: 'bubblewrap is not installed',
          checks: [],
        });
      if (url.endsWith('/organization/ai-settings'))
        return Response.json({
          calling_enabled: true,
          rounds: { config, saved: false, suggested_hr_questions: [] },
        });
      return Response.json({}, { status: 404 });
    }),
  );
  render(wrap(<InterviewRoundsSettings />));
  const form = await screen.findByRole('form', { name: 'Interview rounds' });
  expect(within(form).queryByText(/Code runner/)).not.toBeInTheDocument();
  await userEvent.click(
    within(form).getByRole('checkbox', { name: /Round 3: coding test/ }),
  );
  const minutes = within(form).getByLabelText('Coding test minutes');
  await userEvent.clear(minutes);
  await userEvent.type(minutes, '45');
  // The runner isn't ready: the page says why.
  expect(
    await within(form).findByText(/Code runner not ready/),
  ).toBeInTheDocument();
  expect(
    within(form).getByText(/bubblewrap is not installed/),
  ).toBeInTheDocument();
  await userEvent.click(
    within(form).getByRole('button', { name: 'Save interview rounds' }),
  );
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0].coding).toEqual({ enabled: true, passScore: 70, minutes: 45 });
});

it('refuses coding minutes outside 10 to 240', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith('/organization/ai-settings')
        ? Response.json({
            calling_enabled: true,
            rounds: {
              config: {
                hr: { enabled: false, passScore: 70 },
                technical: { enabled: false, passScore: 70, questionCount: 6 },
                coding: { enabled: true, passScore: 70, minutes: 60 },
                hrQuestions: [],
              },
              saved: true,
              suggested_hr_questions: [],
            },
          })
        : Response.json(ready),
    ),
  );
  render(wrap(<InterviewRoundsSettings />));
  const form = await screen.findByRole('form', { name: 'Interview rounds' });
  const minutes = within(form).getByLabelText('Coding test minutes');
  await userEvent.clear(minutes);
  await userEvent.type(minutes, '5');
  await userEvent.click(
    within(form).getByRole('button', { name: 'Save interview rounds' }),
  );
  expect(await within(form).findByRole('alert')).toHaveTextContent(
    'The coding test lasts 10 to 240 minutes.',
  );
});

it('runs the code runner’s self-test on demand', async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
    String(input).endsWith('/check')
      ? Response.json({
          ...ready,
          checks: [{ name: 'Fork bomb', ok: true, detail: 'contained' }],
        })
      : Response.json(ready),
  );
  vi.stubGlobal('fetch', fetchMock);
  render(wrap(<CodingSandboxStatus />));
  expect(await screen.findByText('Code runner ready')).toBeInTheDocument();
  await userEvent.click(
    screen.getByRole('button', { name: 'Check the code runner now' }),
  );
  await userEvent.click(await screen.findByText('Self-test results'));
  expect(await screen.findByText(/Fork bomb: contained/)).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledWith(
    '/api/v1/organization/ai-settings/coding-sandbox/check',
    expect.objectContaining({ method: 'POST' }),
  );
});

it('says the test link was emailed, and when the test wasn’t taken', () => {
  const rounds = (status: string, score: number | null) => ({
    enabled: true,
    rounds: [
      {
        round: 3,
        name: 'Coding round',
        pass_score: 70,
        status: status as 'INVITED',
        score,
        deal_breaker: false,
        call_status: 'COMPLETED',
        overridden: false,
      },
    ],
  });
  const { rerender } = render(
    <RoundsProgress
      view={rounds('INVITED', null)}
      due={null}
      busy={false}
      onContinue={() => undefined}
    />,
  );
  expect(
    screen.getByText('Test link emailed: waiting for the candidate'),
  ).toBeInTheDocument();
  rerender(
    <RoundsProgress
      view={rounds('BELOW_PASS_MARK', null)}
      due={null}
      busy={false}
      onContinue={() => undefined}
    />,
  );
  expect(
    screen.getByText('Test not taken: send the link again or continue'),
  ).toBeInTheDocument();
});

// ------------------------------------------------------------- the dialog

function setupDialog(
  saved: unknown = null,
  sandbox: Omit<typeof ready, 'reason'> & { reason: string | null } = ready,
) {
  type Body = { tests: { input: string }[]; title?: string } | null;
  const calls: { url: string; method: string; body: Body }[] = [];
  const store: { problem: Record<string, unknown> | null } = {
    problem: saved as Record<string, unknown> | null,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input).replace('/api/v1', '');
      const body = init.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, method: init.method ?? 'GET', body });
      if (url === '/jobs/job-1/coding-problem' && init.method === 'PUT') {
        store.problem = {
          status: 'DRAFT',
          problem: body,
          ai_drafted: false,
          approved_by: null,
          approved_at: null,
        };
        return Response.json(store.problem);
      }
      if (url === '/jobs/job-1/coding-problem/approve') {
        store.problem = {
          ...store.problem,
          status: 'APPROVED',
          approved_by: 'u1',
        };
        return Response.json(store.problem);
      }
      if (url === '/jobs/job-1/coding-problem/draft') {
        store.problem = {
          status: 'DRAFT',
          problem,
          ai_drafted: true,
          approved_by: null,
          approved_at: null,
        };
        return Response.json(store.problem);
      }
      if (url === '/jobs/job-1/coding-problem')
        return Response.json({ problem: store.problem, sandbox });
      return Response.json({}, { status: 404 });
    }),
  );
  const onSaved = vi.fn();
  render(
    wrap(
      <CodingProblemDialog
        job={{ id: 'job-1', title: 'Backend Developer' }}
        onClose={() => undefined}
        onSaved={onSaved}
      />,
    ),
  );
  return { calls, onSaved };
}

it('drafts a problem with the AI, saves it as a draft and approves it', async () => {
  const { calls, onSaved } = setupDialog();
  const dialog = await screen.findByRole('dialog', { name: 'Coding round' });
  expect(await within(dialog).findByText('No problem yet')).toBeInTheDocument();
  await userEvent.type(
    within(dialog).getByLabelText('What the AI should focus on'),
    'strings, easy',
  );
  await userEvent.click(
    within(dialog).getByRole('button', { name: 'Draft with AI' }),
  );
  expect(await within(dialog).findByLabelText('Title')).toHaveValue(
    'Add two numbers',
  );
  expect(calls.find((c) => c.url.endsWith('/draft'))!.body).toEqual({
    guidance: 'strings, easy',
  });
  expect(
    await within(dialog).findByText(/Draft: candidates don’t get it/),
  ).toBeInTheDocument();
  // Approving the AI's draft as it is: no edits, then approve.
  await userEvent.click(
    within(dialog).getByRole('button', { name: 'Approve for candidates' }),
  );
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(onSaved.mock.calls[0][0]).toMatch(/approved/);
  expect(
    await within(dialog).findByText(/Approved: candidates get this problem/),
  ).toBeInTheDocument();
});

it('saves an edited problem as a draft that must be approved again', async () => {
  const { calls } = setupDialog({
    status: 'APPROVED',
    problem,
    ai_drafted: true,
    approved_by: 'u1',
    approved_at: '2026-01-01T00:00:00Z',
  });
  const dialog = await screen.findByRole('dialog', { name: 'Coding round' });
  expect(
    await within(dialog).findByText(/Approved: candidates get this problem/),
  ).toBeInTheDocument();
  const approve = within(dialog).getByRole('button', {
    name: 'Approve for candidates',
  });
  expect(approve).toBeDisabled();
  const title = within(dialog).getByLabelText('Title');
  await userEvent.clear(title);
  await userEvent.type(title, 'Add two numbers v2');
  expect(within(dialog).getByText('Unsaved changes')).toBeInTheDocument();
  expect(approve).toBeDisabled();
  await userEvent.click(
    within(dialog).getByRole('button', { name: 'Save draft' }),
  );
  const put = await waitFor(() => {
    const c = calls.find((x) => x.method === 'PUT');
    expect(c).toBeTruthy();
    return c!;
  });
  expect(put.body).toMatchObject({
    title: 'Add two numbers v2',
    time_limit_ms: 2000,
  });
  // Tests keep a trailing newline on their input, as a terminal would send it.
  expect(put.body!.tests[0].input).toBe('1 2\n');
  expect(
    await within(dialog).findByText(/Draft: candidates don’t get it/),
  ).toBeInTheDocument();
  expect(
    within(dialog).getByRole('button', { name: 'Approve for candidates' }),
  ).toBeEnabled();
});

it('needs a sample, a hidden test and an expected output before saving', async () => {
  const { calls } = setupDialog();
  const dialog = await screen.findByRole('dialog', { name: 'Coding round' });
  await within(dialog).findByText('No problem yet');
  await userEvent.type(within(dialog).getByLabelText('Title'), 'Reverse words');
  await userEvent.type(
    within(dialog).getByLabelText('Problem statement'),
    'Read a line and print its words in the reverse order.',
  );
  await userEvent.click(
    within(dialog).getByRole('button', { name: 'Save draft' }),
  );
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(
    'Every test needs its expected output.',
  );
  expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  for (const n of [1, 2, 3])
    await userEvent.type(
      within(dialog).getByLabelText(`Expected output of test ${n}`),
      'x',
    );
  // All hidden: nothing to show as a sample.
  await userEvent.click(
    within(dialog).getAllByLabelText('Hidden from candidates')[0],
  );
  await userEvent.click(
    within(dialog).getByRole('button', { name: 'Save draft' }),
  );
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(
    'Show at least one test to candidates as a sample.',
  );
});

it('holds the AI draft and approval back while the code runner is not ready', async () => {
  setupDialog(null, { ...ready, ok: false, reason: 'self-test failed' });
  const dialog = await screen.findByRole('dialog', { name: 'Coding round' });
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(
    /Code can’t be run safely on this server yet \(self-test failed\)/,
  );
  expect(
    within(dialog).getByRole('button', { name: 'Draft with AI' }),
  ).toBeDisabled();
});

// --------------------------------------------------------------- the result

const session = (over: Record<string, unknown> = {}) => ({
  id: 'sess-1',
  status: 'SUBMITTED',
  email_status: 'SENT',
  title: 'Add two numbers',
  minutes: 45,
  invite_expires_at: '2026-01-08T00:00:00Z',
  started_at: '2026-01-02T10:00:00Z',
  deadline_at: '2026-01-02T10:45:00Z',
  submitted_at: '2026-01-02T10:30:00Z',
  language: 'python',
  code: 'print(sum(map(int, input().split())))',
  runs: 3,
  score: 83,
  tests: 6,
  results: [
    {
      id: 't1',
      hidden: false,
      status: 'PASSED',
      time_ms: 12,
      input: '1 2\n',
      expected_output: '3\n',
      actual_output: '3\n',
    },
    { id: 't2', hidden: true, status: 'PASSED', time_ms: 9 },
    { id: 't3', hidden: true, status: 'FAILED', time_ms: 11 },
  ],
  events: [
    { type: 'tab_hidden', at: '2026-01-02T10:10:00Z' },
    { type: 'tab_hidden', at: '2026-01-02T10:11:00Z' },
    { type: 'paste', at: '2026-01-02T10:12:00Z', detail: 40 },
  ],
  recording: {
    consent: true,
    chunks: 4,
    bytes: 3_200_000,
    purged: false,
    delete_after: '2026-01-17T10:30:00Z',
  },
  ...over,
});

function setupResult(value: unknown) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input).replace('/api/v1', '');
      calls.push(`${init.method ?? 'GET'} ${url}`);
      if (url === '/applications/app-1/coding/resend')
        return Response.json({ id: 'new', emailStatus: 'SENT' });
      if (url === '/applications/app-1/coding')
        return Response.json({ session: value });
      return Response.json({}, { status: 404 });
    }),
  );
  render(wrap(<CodingResult applicationId="app-1" />));
  return calls;
}

it('shows the score, each test, the code, what happened and the recording', async () => {
  setupResult(session());
  const panel = await screen.findByLabelText('Coding test');
  expect(within(panel).getByText(/Submitted · score 83/)).toBeInTheDocument();
  expect(within(panel).getAllByText(/Python 3/).length).toBeGreaterThan(0);
  const table = within(panel).getByRole('table');
  expect(within(table).getByText('Sample 1')).toBeInTheDocument();
  expect(within(table).getByText('Hidden test 1')).toBeInTheDocument();
  expect(within(table).getByText('Wrong answer')).toBeInTheDocument();
  // Hidden tests show no input or answers.
  expect(within(table).queryAllByText(/Expected:/)).toHaveLength(1);
  // The code is shown as it is, without opening anything.
  expect(
    within(panel).getByText('print(sum(map(int, input().split())))'),
  ).toBeInTheDocument();
  await userEvent.click(
    within(panel).getByText(/What happened during the test/),
  );
  expect(
    within(panel).getByText(/Switched to another tab or window: 2×/),
  ).toBeInTheDocument();
  expect(
    within(panel).getByText(/Tried to paste \(blocked\): 1×/),
  ).toBeInTheDocument();
  expect(within(panel).getByText(/don’t change the score/)).toBeInTheDocument();
  // The recording loads only when asked for.
  expect(document.querySelector('video')).toBeNull();
  await userEvent.click(
    within(panel).getByRole('button', { name: 'Watch the screen recording' }),
  );
  expect(document.querySelector('video')).toHaveAttribute(
    'src',
    '/api/v1/coding-sessions/sess-1/recording',
  );
});

it('says when the recording was deleted, and when none was received', async () => {
  setupResult(
    session({
      recording: {
        consent: true,
        chunks: 0,
        bytes: 0,
        purged: true,
        delete_after: '2026-01-17T10:30:00Z',
      },
    }),
  );
  expect(
    await screen.findByText(/recording was deleted after its retention period/),
  ).toBeInTheDocument();
});

it('lets a recruiter email a new link, after confirming', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const calls = setupResult(
    session({ status: 'INVITED', score: null, results: null, code: null }),
  );
  await userEvent.click(
    await screen.findByRole('button', { name: 'Email a new test link' }),
  );
  expect(
    await screen.findByText('A new test link was emailed to the candidate.'),
  ).toBeInTheDocument();
  expect(calls).toContain('POST /applications/app-1/coding/resend');
});

it('offers to send the link when no test exists yet, and not while one is under way', async () => {
  setupResult(null);
  expect(
    await screen.findByText(/No coding test has been sent yet/),
  ).toBeInTheDocument();
  expect(
    screen.getByRole('button', { name: 'Email a new test link' }),
  ).toBeInTheDocument();
});

it('doesn’t offer a new link while the candidate is taking the test', async () => {
  setupResult(session({ status: 'STARTED', score: null, results: null }));
  expect(await screen.findByText('In progress')).toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'Email a new test link' }),
  ).not.toBeInTheDocument();
});

it('shows the coding test as its own section, and says when a test ended early for leaving', async () => {
  setupResult(
    session({
      score: 40,
      events: [
        { type: 'left_test', at: '2026-01-02T10:10:00Z', detail: 1 },
        { type: 'left_test', at: '2026-01-02T10:20:00Z', detail: 2 },
        { type: 'ended_for_leaving', at: '2026-01-02T10:20:01Z' },
      ],
    }),
  );
  expect(
    await screen.findByRole('region', { name: 'Coding test (round 3)' }),
  ).toBeInTheDocument();
  expect(
    screen.getByText(
      /Ended early \(left the test after the warning\) · score 40/,
    ),
  ).toBeInTheDocument();
  expect(
    screen.getByRole('heading', { name: /Code the candidate wrote/ }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole('heading', { name: 'Screen recording' }),
  ).toBeInTheDocument();
});

it('shows nothing while round 3 is off and no test was ever sent', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ session: null, coding_round: false })),
  );
  const { container } = render(wrap(<CodingResult applicationId="app-1" />));
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 50));
  expect(container).toBeEmptyDOMElement();
});
