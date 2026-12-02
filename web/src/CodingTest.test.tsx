import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CodingTest } from './CodingTest';

vi.setConfig({ testTimeout: 20000 });

const TOKEN = 'a'.repeat(43);
const problem = {
  title: 'Add two numbers',
  statement: 'Read two integers and print their sum.',
  input_format: 'a b',
  output_format: 'a + b',
  constraints: '0 <= a, b <= 1000',
  languages: ['python', 'javascript'],
  starter: { python: '# write here\n', javascript: '// write here\n' },
  samples: [{ id: 't1', input: '1 2\n', expected_output: '3\n' }],
  hidden_tests: 4,
  time_limit_ms: 2000,
};
const invited = {
  status: 'INVITED',
  organization: 'Acme Hiring',
  job_title: 'Backend Developer',
  minutes: 45,
  languages: ['python', 'javascript'],
  invite_expires_at: '2026-01-08T00:00:00Z',
  started_at: null,
  deadline_at: null,
  server_now: new Date().toISOString(),
  recording_days: 15,
  next_part: 0,
  problem: null,
  code: null,
  language: null,
};
const started = (over: Record<string, unknown> = {}) => ({
  ...invited,
  status: 'STARTED',
  started_at: new Date().toISOString(),
  deadline_at: new Date(Date.now() + 45 * 60_000).toISOString(),
  server_now: new Date().toISOString(),
  problem,
  language: 'python',
  ...over,
});

type Body = Record<string, unknown>;
type Call = { url: string; body: Body; headers?: Record<string, string> };
let calls: Call[];
let tracks: { stop: ReturnType<typeof vi.fn>; ended: () => void };
let recorders: FakeRecorder[];

class FakeRecorder {
  static isTypeSupported = () => true;
  state: 'inactive' | 'recording' = 'inactive';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  constructor(readonly stream: unknown) {
    recorders.push(this);
  }
  start() {
    this.state = 'recording';
  }
  stop() {
    this.state = 'inactive';
  }
  requestData() {
    this.ondataavailable?.({ data: new Blob([new Uint8Array(1500)]) });
  }
}

function stubScreen(surface: string | undefined = 'monitor') {
  let onEnded: () => void = () => undefined;
  const stop = vi.fn();
  const track = {
    getSettings: () => (surface ? { displaySurface: surface } : {}),
    addEventListener: (type: string, fn: () => void) => {
      if (type === 'ended') onEnded = fn;
    },
    stop,
  };
  const media = { getVideoTracks: () => [track], getTracks: () => [track] };
  tracks = { stop, ended: () => onEnded() };
  const getDisplayMedia = vi.fn(async () => media);
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getDisplayMedia },
    configurable: true,
  });
  return getDisplayMedia;
}

/** The server: answers each endpoint of the test page. */
function stubServer(
  opening: unknown,
  handlers: Record<string, (body: Body) => Response | Promise<Response>> = {},
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const isJson = typeof init.body === 'string';
      calls.push({
        url,
        body: isJson ? JSON.parse(String(init.body)) : init.body,
        headers: init.headers as Record<string, string>,
      });
      const name = url.split('/coding/')[1];
      if (name === 'open') return Response.json(opening);
      if (name?.startsWith('recording/')) return Response.json({ saved: true });
      const handler = handlers[name];
      if (handler)
        return handler(isJson ? JSON.parse(String(init.body)) : null);
      return Response.json({ saved: true });
    }),
  );
}

const show = (hash = `#organization=acme&token=${TOKEN}`) =>
  render(
    <MemoryRouter initialEntries={[`/coding${hash}`]}>
      <CodingTest />
    </MemoryRouter>,
  );
const posted = (name: string) =>
  calls.filter((c) => c.url.endsWith(`/coding/${name}`));

beforeEach(() => {
  calls = [];
  recorders = [];
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  sessionStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('asks for the emailed link when it is incomplete', () => {
  stubServer(invited);
  show('');
  expect(
    screen.getByRole('heading', { name: 'Test link incomplete' }),
  ).toBeInTheDocument();
  expect(calls).toHaveLength(0);
});

it('says so when the link is wrong or expired', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ message: 'no' }, { status: 404 })),
  );
  show();
  expect(
    await screen.findByRole('heading', { name: 'This link doesn’t work' }),
  ).toBeInTheDocument();
});

it('explains the rules and starts only after the candidate agrees to share and record their screen', async () => {
  const getDisplayMedia = stubScreen();
  stubServer(invited, { start: () => Response.json(started()) });
  show();
  expect(
    await screen.findByRole('heading', {
      name: 'Coding test for Backend Developer at Acme Hiring',
    }),
  ).toBeInTheDocument();
  expect(screen.getByText(/45 minutes/)).toBeInTheDocument();
  expect(screen.getByText(/kept for 15 days/)).toBeInTheDocument();
  // The secret left the address bar, and is sent in the body, not a URL.
  expect(window.location.hash).toBe('');
  expect(posted('open')[0].body).toEqual({ token: TOKEN });
  expect(posted('open')[0].url).toBe('/api/v1/public/acme/coding/open');

  const start = screen.getByRole('button', {
    name: 'Share my screen and start',
  });
  expect(start).toBeDisabled();
  await userEvent.click(
    screen.getByRole('checkbox', { name: /I agree to share/ }),
  );
  await userEvent.selectOptions(
    screen.getByLabelText('Language'),
    'javascript',
  );
  await userEvent.click(start);

  // The screen is asked for before the timer starts.
  await waitFor(() => expect(getDisplayMedia).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(posted('start')).toHaveLength(1));
  expect(posted('start')[0].body).toEqual({
    token: TOKEN,
    language: 'javascript',
  });
  expect(await screen.findByText('Add two numbers')).toBeInTheDocument();
  expect(recorders).toHaveLength(1);
  expect(recorders[0].state).toBe('recording');
  expect(screen.getByRole('timer')).toHaveTextContent('00:44:');
  expect(screen.getByText(/4 more tests you can’t see/)).toBeInTheDocument();
});

it('doesn’t start the timer if the candidate shares a window instead of the entire screen, or declines', async () => {
  stubScreen('window');
  stubServer(invited);
  show();
  await userEvent.click(
    await screen.findByRole('checkbox', { name: /I agree to share/ }),
  );
  await userEvent.click(
    screen.getByRole('button', { name: 'Share my screen and start' }),
  );
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Please share your entire screen',
  );
  expect(tracks.stop).toHaveBeenCalled();
  expect(posted('start')).toHaveLength(0);

  // Declining the browser's prompt.
  Object.defineProperty(navigator, 'mediaDevices', {
    value: {
      getDisplayMedia: vi.fn(async () => Promise.reject(new Error('no'))),
    },
    configurable: true,
  });
  await userEvent.click(
    screen.getByRole('button', { name: 'Share my screen and start' }),
  );
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'The test needs you to share your screen',
  );
  expect(posted('start')).toHaveLength(0);
});

it('runs the samples, submits, and tells the candidate the answer was received, not the score', async () => {
  stubScreen();
  stubServer(started(), {
    run: () =>
      Response.json({
        runs_left: 39,
        results: [
          {
            id: 't1',
            status: 'PASSED',
            input: '1 2\n',
            expected_output: '3\n',
            actual_output: '3\n',
          },
        ],
      }),
    submit: () => Response.json({ status: 'SUBMITTED' }),
  });
  show();
  const editor = await screen.findByLabelText('Your code');
  expect(editor).toHaveValue('# write here\n');
  expect(screen.getByText('Sample 1')).toBeInTheDocument();
  await userEvent.clear(editor);
  await userEvent.type(editor, 'print(3)');
  await userEvent.click(
    screen.getByRole('button', { name: 'Run on the samples' }),
  );
  expect(await screen.findByText('Sample 1: Passed')).toBeInTheDocument();
  expect(screen.getByText('39 runs left.')).toBeInTheDocument();
  expect(posted('run')[0].body).toEqual({
    token: TOKEN,
    language: 'python',
    code: 'print(3)',
  });

  // Submitting asks first, since it can't be undone.
  await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
  expect(posted('submit')).toHaveLength(0);
  await userEvent.click(
    screen.getByRole('button', { name: 'Yes, submit my answer' }),
  );
  expect(
    await screen.findByRole('heading', { name: 'Your answer was received' }),
  ).toBeInTheDocument();
  expect(posted('submit')[0].body).toMatchObject({ code: 'print(3)' });
  expect(screen.queryByText(/score/i)).not.toBeInTheDocument();
});

it('keeps a separate editor per language, starting from each language’s starter code', async () => {
  stubScreen();
  stubServer(started());
  show();
  const editor = await screen.findByLabelText('Your code');
  await userEvent.clear(editor);
  await userEvent.type(editor, 'print(1)');
  await userEvent.selectOptions(
    screen.getByLabelText('Language'),
    'javascript',
  );
  expect(screen.getByLabelText('Your code')).toHaveValue('// write here\n');
  await userEvent.selectOptions(screen.getByLabelText('Language'), 'python');
  expect(screen.getByLabelText('Your code')).toHaveValue('print(1)');
});

it('sends the screen recording in parts with the secret in a header, and the last part before submitting', async () => {
  stubScreen();
  stubServer(started({ next_part: 3 }), {
    submit: () => Response.json({ status: 'SUBMITTED' }),
  });
  show();
  await screen.findByLabelText('Your code');
  // A reload mid-test starts a new recording: it continues after the parts already stored.
  await userEvent.click(
    screen.getByRole('button', { name: 'Share your screen' }),
  );
  await waitFor(() => expect(recorders).toHaveLength(1));
  recorders[0].ondataavailable?.({
    data: new Blob([new Uint8Array(1500 * 1024)]),
  });
  await waitFor(() =>
    expect(
      calls.filter((c) => c.url.includes('/coding/recording/')),
    ).toHaveLength(3),
  );
  const parts = calls.filter((c) => c.url.includes('/coding/recording/'));
  // 1.5 MB goes up in pieces under the server's 900 KB limit.
  expect(parts.map((c) => c.url.split('/').pop())).toEqual(['3', '4', '5']);
  expect((parts[0].body as unknown as Blob).size).toBeLessThanOrEqual(
    700 * 1024,
  );
  expect(parts[0].headers).toMatchObject({
    'X-Coding-Token': TOKEN,
    'Content-Type': 'application/octet-stream',
  });
  expect(parts[0].url).not.toContain(TOKEN);

  await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
  await userEvent.click(
    screen.getByRole('button', { name: 'Yes, submit my answer' }),
  );
  await screen.findByRole('heading', { name: 'Your answer was received' });
  const order = calls
    .map((c) => c.url.split('/coding/')[1])
    .filter((n) => n.startsWith('recording/') || n === 'submit');
  // The final part of the recording is sent before the test closes.
  expect(order.indexOf('submit')).toBeGreaterThan(
    order.lastIndexOf('recording/5'),
  );
  expect(
    order.filter((n) => n.startsWith('recording/')).length,
  ).toBeGreaterThan(3);
});

it('warns when the screen share stops, reports it, and lets the candidate share again', async () => {
  stubScreen();
  stubServer(invited, { start: () => Response.json(started()) });
  show();
  await userEvent.click(
    await screen.findByRole('checkbox', { name: /I agree to share/ }),
  );
  await userEvent.click(
    screen.getByRole('button', { name: 'Share my screen and start' }),
  );
  await screen.findByLabelText('Your code');
  expect(screen.queryByText(/isn’t being shared/)).not.toBeInTheDocument();
  tracks.ended();
  expect(
    await screen.findByText(/Your screen isn’t being shared/),
  ).toBeInTheDocument();
  await waitFor(() => expect(posted('event')).toHaveLength(1));
  expect(posted('event')[0].body).toEqual({
    token: TOKEN,
    type: 'screen_share_stopped',
  });
  stubScreen();
  await userEvent.click(
    screen.getByRole('button', { name: 'Share your screen' }),
  );
  await waitFor(() =>
    expect(screen.queryByText(/isn’t being shared/)).not.toBeInTheDocument(),
  );
});

it('blocks pasting into the editor, and tells the recruiter it was tried', async () => {
  stubScreen();
  stubServer(started());
  show();
  const editor = await screen.findByLabelText('Your code');
  await userEvent.clear(editor);
  await userEvent.type(editor, 'x = 1');
  await userEvent.paste('print(7)');
  // Nothing was pasted.
  expect(editor).toHaveValue('x = 1');
  expect(
    screen.getByText('Pasting is turned off in this test.'),
  ).toBeInTheDocument();
  await waitFor(() =>
    expect(posted('event').some((c) => c.body.type === 'paste')).toBe(true),
  );
  expect(posted('event').find((c) => c.body.type === 'paste')!.body).toEqual({
    token: TOKEN,
    type: 'paste',
    detail: 8,
  });
});

it('warns the first time the candidate leaves the test, and ends it the second time', async () => {
  stubScreen();
  let leaves = 0;
  stubServer(started(), {
    event: (body) =>
      body.type === 'left_test'
        ? Response.json(
            ++leaves === 1
              ? { saved: true, ended: false, warnings_left: 1 }
              : { saved: true, ended: true, warnings_left: 0 },
          )
        : Response.json({ saved: true }),
  });
  show();
  const editor = await screen.findByLabelText('Your code');
  await userEvent.clear(editor);
  await userEvent.type(editor, 'print(3)');

  window.dispatchEvent(new Event('blur'));
  const warning = await screen.findByRole('alertdialog', {
    name: 'Stay on the test',
  });
  expect(warning).toHaveTextContent('This is your only warning');
  // The code is saved before the departure is reported.
  const order = calls
    .map((c) => c.url.split('/coding/')[1])
    .filter((n) => n === 'save' || n === 'event');
  expect(order.slice(-2)).toEqual(['save', 'event']);
  expect(posted('save').at(-1)!.body).toMatchObject({ code: 'print(3)' });
  // The tab hiding right after the blur is the same departure.
  Object.defineProperty(document, 'hidden', {
    value: true,
    configurable: true,
  });
  document.dispatchEvent(new Event('visibilitychange'));
  Object.defineProperty(document, 'hidden', {
    value: false,
    configurable: true,
  });
  expect(
    posted('event').filter((c) => c.body.type === 'left_test'),
  ).toHaveLength(1);
  await userEvent.click(
    screen.getByRole('button', { name: 'Back to my test' }),
  );
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();

  // Leaving again, later: the test ends.
  const later = Date.now() + 5000;
  vi.spyOn(Date, 'now').mockReturnValue(later);
  window.dispatchEvent(new Event('blur'));
  expect(
    await screen.findByRole('heading', { name: 'Your test has ended' }),
  ).toBeInTheDocument();
  expect(
    screen.getByText(/switched to another tab or window again/),
  ).toBeInTheDocument();
  expect(tracks.stop).not.toHaveBeenCalled(); // never shared in this test
  expect(
    posted('event').filter((c) => c.body.type === 'left_test'),
  ).toHaveLength(2);
});

it('says up front that switching tabs ends the test and that pasting is off', async () => {
  stubScreen();
  stubServer(invited);
  show();
  expect(await screen.findByText(/Stay on this tab\./)).toBeInTheDocument();
  expect(
    screen.getByText(/The second time, your test ends/),
  ).toBeInTheDocument();
  expect(screen.getByText(/pasting is turned off/)).toBeInTheDocument();
});

it('submits by itself when the time runs out, using the server’s clock rather than the candidate’s', async () => {
  stubScreen();
  const serverNow = Date.now() + 3_600_000; // The candidate's clock is an hour behind.
  stubServer(
    started({
      server_now: new Date(serverNow).toISOString(),
      deadline_at: new Date(serverNow + 1500).toISOString(),
    }),
    { submit: () => Response.json({ status: 'SUBMITTED' }) },
  );
  show();
  await screen.findByLabelText('Your code');
  expect(screen.getByRole('timer')).toHaveTextContent('00:00:0');
  expect(
    await screen.findByRole(
      'heading',
      { name: 'Your answer was received' },
      { timeout: 6000 },
    ),
  ).toBeInTheDocument();
  expect(posted('submit')).toHaveLength(1);
});

it('lets the candidate press Submit again if the answer couldn’t be sent', async () => {
  stubScreen();
  let attempts = 0;
  stubServer(started(), {
    submit: () =>
      ++attempts === 1
        ? Response.json(
            {
              message:
                'The code runner failed while grading. Submit again in a moment.',
            },
            { status: 503 },
          )
        : Response.json({ status: 'SUBMITTED' }),
  });
  show();
  await screen.findByLabelText('Your code');
  await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
  await userEvent.click(
    screen.getByRole('button', { name: 'Yes, submit my answer' }),
  );
  expect(
    await screen.findByText(/The code runner failed while grading/),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
  await userEvent.click(
    screen.getByRole('button', { name: 'Yes, submit my answer' }),
  );
  expect(
    await screen.findByRole('heading', { name: 'Your answer was received' }),
  ).toBeInTheDocument();
});

it('shows a finished or expired test as such, and continues after a reload using the link kept for the tab', async () => {
  stubServer({ ...invited, status: 'EXPIRED' });
  show();
  expect(
    await screen.findByRole('heading', { name: 'This test link has expired' }),
  ).toBeInTheDocument();
  expect(posted('open')).toHaveLength(1);
  // After a reload the address has no secret: the tab remembers it.
  expect(sessionStorage.getItem('hireai-coding-link')).toContain(TOKEN);
  document.body.innerHTML = '';
  show('');
  await waitFor(() => expect(posted('open')).toHaveLength(2));
  expect(posted('open')[1].body).toEqual({ token: TOKEN });
});
