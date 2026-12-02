import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { CallPanel } from './Calls';
import { InterviewRoundsSettings } from './InterviewRounds';

vi.setConfig({ testTimeout: 20000 });
afterEach(() => vi.unstubAllGlobals());

const suggested = [
  {
    id: 'hr-1',
    text: 'Can you briefly tell me about your current role?',
    answer_type: 'text',
    expected_answer: null,
    criterion_id: null,
    key_points: ['describes the role', 'main responsibilities'],
  },
  {
    id: 'hr-3',
    text: 'Are you comfortable with the location of this role?',
    answer_type: 'yes_no',
    expected_answer: 'yes',
    criterion_id: null,
    key_points: [],
  },
];
const config = (over: Record<string, unknown> = {}) => ({
  hr: { enabled: false, passScore: 70 },
  technical: { enabled: false, passScore: 70, questionCount: 6 },
  coding: { enabled: false, passScore: 70, minutes: 60 },
  hrQuestions: suggested,
  ...over,
});
const settings = (rounds = config(), saved = false) => ({
  calling_enabled: true,
  rounds: { config: rounds, saved, suggested_hr_questions: suggested },
});

function setupSettings(initial = settings()) {
  const puts: Record<string, unknown>[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url === '/api/v1/organization/ai-settings/rounds') {
        const body = JSON.parse(String(init.body));
        puts.push(body);
        return Response.json(settings(body, true));
      }
      if (url === '/api/v1/organization/ai-settings')
        return Response.json(initial);
      return Response.json({}, { status: 404 });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <InterviewRoundsSettings />
    </QueryClientProvider>,
  );
  return puts;
}

it('turns the rounds on with their pass marks and saves the standard HR questions', async () => {
  const puts = setupSettings();
  const form = await screen.findByRole('form', { name: 'Interview rounds' });
  const save = within(form).getByRole('button', {
    name: 'Save interview rounds',
  });
  expect(save).toBeDisabled();
  await userEvent.click(
    within(form).getByRole('checkbox', { name: /Round 1: HR call/ }),
  );
  await userEvent.click(
    within(form).getByRole('checkbox', { name: /Round 2: technical call/ }),
  );
  const mark = within(form).getByLabelText('Technical round pass mark');
  await userEvent.clear(mark);
  await userEvent.type(mark, '75');
  // The HR questions are listed and editable.
  expect(within(form).getByLabelText('HR question 1')).toHaveValue(
    suggested[0].text,
  );
  await userEvent.click(save);
  expect(await within(form).findByRole('status')).toHaveTextContent(
    'Saved. Shortlisted candidates are called for these rounds in order.',
  );
  expect(puts).toHaveLength(1);
  expect(puts[0]).toMatchObject({
    hr: { enabled: true, passScore: 70 },
    technical: { enabled: true, passScore: 75, questionCount: 6 },
  });
  expect((puts[0].hrQuestions as unknown[]).length).toBe(2);
  expect(puts[0].hrQuestions).toEqual(suggested);
});

it('edits, adds and removes HR questions, with key points only for open ones', async () => {
  const puts = setupSettings(
    settings(config({ hr: { enabled: true, passScore: 70 } }), true),
  );
  const form = await screen.findByRole('form', { name: 'Interview rounds' });
  await userEvent.click(
    within(form).getByRole('button', { name: 'Remove HR question 2' }),
  );
  await userEvent.click(
    within(form).getByRole('button', { name: 'Add question' }),
  );
  const added = within(form).getByLabelText('HR question 2');
  await userEvent.type(added, 'Why do you want this job?');
  await userEvent.type(
    within(form).getByLabelText('Key points of HR question 2'),
    'clear reason{enter}interest in the role',
  );
  await userEvent.selectOptions(
    within(form).getByLabelText('Answer type of HR question 2'),
    'yes_no',
  );
  // A yes/no question has no key points, and can expect an answer.
  expect(
    within(form).queryByLabelText('Key points of HR question 2'),
  ).toBeNull();
  await userEvent.selectOptions(
    within(form).getByLabelText('Expected answer of HR question 2'),
    'yes',
  );
  await userEvent.click(
    within(form).getByRole('button', { name: 'Save interview rounds' }),
  );
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0].hrQuestions).toMatchObject([
    {
      text: suggested[0].text,
      key_points: ['describes the role', 'main responsibilities'],
    },
    {
      text: 'Why do you want this job?',
      answer_type: 'yes_no',
      expected_answer: 'yes',
      key_points: [],
    },
  ]);
});

it('refuses an invalid setup before saving, and can restore the suggested questions', async () => {
  const puts = setupSettings(
    settings(config({ hr: { enabled: true, passScore: 70 } }), true),
  );
  const form = await screen.findByRole('form', { name: 'Interview rounds' });
  const mark = within(form).getByLabelText('HR round pass mark');
  await userEvent.clear(mark);
  await userEvent.type(mark, '101');
  await userEvent.click(
    within(form).getByRole('button', { name: 'Save interview rounds' }),
  );
  expect(await within(form).findByRole('alert')).toHaveTextContent(
    'A pass mark is a whole number from 1 to 100.',
  );
  await userEvent.clear(mark);
  await userEvent.type(mark, '70');
  await userEvent.click(
    within(form).getByRole('button', { name: 'Remove HR question 1' }),
  );
  await userEvent.click(
    within(form).getByRole('button', { name: 'Remove HR question 1' }),
  );
  await userEvent.click(
    within(form).getByRole('button', { name: 'Save interview rounds' }),
  );
  expect(await within(form).findByRole('alert')).toHaveTextContent(
    'Add at least one HR question to use the HR round.',
  );
  await userEvent.click(
    within(form).getByRole('button', { name: 'Use suggested questions' }),
  );
  expect(within(form).getByLabelText('HR question 2')).toHaveValue(
    suggested[1].text,
  );
  expect(puts).toHaveLength(0);
});

const round = (over: Record<string, unknown>) => ({
  round: 1,
  name: 'HR round',
  pass_score: 70,
  status: 'WAITING',
  score: null,
  deal_breaker: false,
  call_status: null,
  overridden: false,
  ...over,
});

function setupPanel(view: Record<string, unknown>) {
  const fetcher = vi.fn(
    async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url === '/api/v1/jobs/call-questions/settings')
        return Response.json({ enabled: true, ai_available: true });
      if (url === '/api/v1/applications/app-1/calls')
        return Response.json(view);
      if (
        url === '/api/v1/applications/app-1/rounds/1/continue' &&
        init.method === 'POST'
      )
        return Response.json({ round: 1, status: 'PASSED' }, { status: 201 });
      return Response.json({}, { status: 404 });
    },
  );
  vi.stubGlobal('fetch', fetcher);
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <CallPanel applicationId="app-1" />
    </QueryClientProvider>,
  );
  return fetcher;
}
const panel = (rounds: unknown[], over: Record<string, unknown> = {}) => ({
  can_call: true,
  blocked: null,
  consents: { call: true, recording: false, transcription: false },
  calls: [],
  rounds: { enabled: true, rounds },
  due_round: null,
  ...over,
});

it('shows each round’s state and calls for the round that is due', async () => {
  setupPanel(
    panel(
      [
        round({ status: 'PASSED', score: 82 }),
        round({ round: 2, name: 'Technical round' }),
      ],
      { due_round: { round: 2, name: 'Technical round' } },
    ),
  );
  const list = await screen.findByRole('list', { name: 'Interview rounds' });
  const items = within(list).getAllByRole('listitem');
  expect(items[0]).toHaveTextContent('Round 1: HR round');
  expect(items[0]).toHaveTextContent('Passed · 82');
  expect(items[1]).toHaveTextContent('Round 2: Technical round');
  expect(items[1]).toHaveTextContent('Next');
  expect(
    screen.getByRole('button', { name: 'Call for the Technical round' }),
  ).toBeEnabled();
});

it('lets a recruiter continue a candidate below the pass mark, after confirming', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  const fetcher = setupPanel(
    panel(
      [
        round({ status: 'BELOW_PASS_MARK', score: 64 }),
        round({ round: 2, name: 'Technical round' }),
      ],
      { due_round: { round: 1, name: 'HR round' } },
    ),
  );
  const list = await screen.findByRole('list', { name: 'Interview rounds' });
  expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent(
    'Below the pass mark · 64 of 70',
  );
  await userEvent.click(
    screen.getByRole('button', { name: 'Continue after round 1 anyway' }),
  );
  expect(confirm).toHaveBeenCalled();
  await waitFor(() =>
    expect(
      fetcher.mock.calls.some(
        ([url, init]) =>
          url === '/api/v1/applications/app-1/rounds/1/continue' &&
          init?.method === 'POST',
      ),
    ).toBe(true),
  );
  expect(
    await screen.findByText('The candidate continues to the next step.'),
  ).toBeVisible();
  confirm.mockRestore();
});

it('explains a deal-breaker and an unscored call, and tells apart a call still running', async () => {
  setupPanel(
    panel([
      round({ status: 'BELOW_PASS_MARK', score: 95, deal_breaker: true }),
      round({
        round: 2,
        name: 'Technical round',
        status: 'CALLING',
        call_status: 'IN_PROGRESS',
      }),
    ]),
  );
  const list = await screen.findByRole('list', { name: 'Interview rounds' });
  const items = within(list).getAllByRole('listitem');
  expect(items[0]).toHaveTextContent('a yes/no answer was a deal-breaker');
  expect(items[1]).toHaveTextContent('Calling');
  expect(screen.getByRole('button', { name: 'Call with AI' })).toBeVisible();
});

it('shows no rounds list when rounds are off', async () => {
  setupPanel(panel([], { rounds: { enabled: false, rounds: [] } }));
  await screen.findByRole('button', { name: 'Call with AI' });
  expect(screen.queryByRole('list', { name: 'Interview rounds' })).toBeNull();
});
