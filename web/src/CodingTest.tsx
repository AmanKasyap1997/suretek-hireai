import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useLocation } from 'react-router-dom';
import { Brand } from './Brand';
import { ApiError, api } from './api';
import { languageLabels, type CodingLanguage } from './CodingRound';

type Problem = {
  title: string;
  statement: string;
  input_format: string;
  output_format: string;
  constraints: string;
  languages: CodingLanguage[];
  starter: Partial<Record<CodingLanguage, string>>;
  samples: { id: string; input: string; expected_output: string }[];
  hidden_tests: number;
  time_limit_ms: number;
};
type Page = {
  status: 'INVITED' | 'STARTED' | 'SUBMITTED' | 'EXPIRED';
  organization: string;
  job_title: string;
  minutes: number;
  languages: CodingLanguage[];
  invite_expires_at: string;
  started_at: string | null;
  deadline_at: string | null;
  server_now: string;
  recording_days: number;
  next_part: number;
  problem: Problem | null;
  code: string | null;
  language: CodingLanguage | null;
};
type SampleResult = {
  id: string;
  status: string;
  input?: string;
  expected_output?: string;
  actual_output?: string;
  error?: string;
};

const STORAGE = 'hireai-coding-link';
/** Each recording part is sent in pieces this size or smaller (the server takes 900 KB). */
const PART_BYTES = 700 * 1024;
const SAVE_EVERY_MS = 15_000;

/** The link's organization and secret, kept for a reload of this tab. */
function readLink(
  hash: string,
): { organization: string; token: string } | null {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  const fromHash = {
    organization: p.get('organization') ?? '',
    token: p.get('token') ?? '',
  };
  try {
    if (fromHash.organization && fromHash.token) {
      sessionStorage.setItem(STORAGE, JSON.stringify(fromHash));
      return fromHash;
    }
    const saved = JSON.parse(sessionStorage.getItem(STORAGE) ?? 'null');
    if (saved?.organization && saved?.token) return saved;
  } catch {
    /* Without storage the link works until the page is reloaded. */
  }
  return fromHash.organization && fromHash.token ? fromHash : null;
}

const clock = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 3600)
    .toString()
    .padStart(2, '0')}:${Math.floor((s % 3600) / 60)
    .toString()
    .padStart(2, '0')}:${(s % 60).toString().padStart(2, '0')}`;
};

const resultText: Record<string, string> = {
  PASSED: 'Passed',
  FAILED: 'Wrong output',
  TIME_LIMIT: 'Too slow',
  MEMORY_LIMIT: 'Used too much memory',
  RUNTIME_ERROR: 'The program crashed',
  OUTPUT_LIMIT: 'Printed too much',
};

/**
 * A candidate's coding test (round 3). No login: the link in their email
 * carries the secret. The timer runs on the server's clock, the screen is
 * recorded once they start, and a few facts (switching tabs, pasting) are
 * reported to the recruiter, never judged.
 */
export function CodingTest() {
  const location = useLocation();
  const [link] = useState(() => readLink(location.hash));
  const [page, setPage] = useState<Page | null>(null);
  const [failed, setFailed] = useState<'' | 'invalid' | 'down'>('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [language, setLanguage] = useState<CodingLanguage>('python');
  const [agree, setAgree] = useState(false);
  const [codes, setCodes] = useState<Partial<Record<CodingLanguage, string>>>(
    {},
  );
  const [results, setResults] = useState<SampleResult[] | null>(null);
  const [runsLeft, setRunsLeft] = useState<number | null>(null);
  const [sharing, setSharing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [left, setLeft] = useState(0);
  const [announce, setAnnounce] = useState('');
  /** Shown when the candidate comes back after leaving the test once. */
  const [warning, setWarning] = useState<string | null>(null);
  const [endedForLeaving, setEndedForLeaving] = useState(false);
  const [notice, setNotice] = useState('');

  const stream = useRef<MediaStream | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const part = useRef(0);
  const offset = useRef(0);
  const saved = useRef('');
  const submitting = useRef(false);
  const lastEvent = useRef<Record<string, number>>({});
  const escaped = useRef(false);
  /** The browser's screen picker is open: that is not leaving the test. */
  const picking = useRef(false);
  const lastLeave = useRef(0);
  const work = useRef<{ language: CodingLanguage; code: string }>({
    language: 'python',
    code: '',
  });

  // The secret leaves the address bar once read.
  useEffect(() => {
    window.history.replaceState(
      window.history.state,
      '',
      window.location.pathname + window.location.search,
    );
  }, []);

  const post = useCallback(
    <T,>(path: string, body: object = {}) =>
      api<T>(
        `/public/${link!.organization}/coding/${path}`,
        {
          method: 'POST',
          body: JSON.stringify({ token: link!.token, ...body }),
        },
        true,
      ),
    [link],
  );

  const load = useCallback(
    (next: Page) => {
      setPage(next);
      offset.current = Date.parse(next.server_now) - Date.now();
      part.current = Math.max(part.current, next.next_part);
      if (next.language) setLanguage(next.language);
      else if (next.languages[0]) setLanguage(next.languages[0]);
      if (next.problem) {
        const starter = next.problem.starter;
        setCodes((current) => ({
          ...Object.fromEntries(
            next.problem!.languages.map((l) => [l, starter[l] ?? '']),
          ),
          ...(next.language && next.code !== null
            ? { [next.language]: next.code }
            : {}),
          ...current,
        }));
        if (next.code !== null) saved.current = next.code;
      }
    },
    [setPage],
  );

  useEffect(() => {
    if (!link) return;
    void post<Page>('open')
      .then(load)
      .catch((reason) =>
        setFailed(
          reason instanceof ApiError && reason.status === 0
            ? 'down'
            : 'invalid',
        ),
      );
  }, [link, post, load]);

  // ------------------------------------------------------------- the timer

  const deadline = page?.deadline_at ? Date.parse(page.deadline_at) : null;
  const live = page?.status === 'STARTED';
  useEffect(() => {
    if (!live || deadline === null) return;
    const tick = () => {
      const seconds = (deadline - (Date.now() + offset.current)) / 1000;
      setLeft(seconds);
      const minutes = Math.ceil(seconds / 60);
      if (seconds > 0 && [10, 5, 1].includes(minutes) && seconds % 60 > 58)
        setAnnounce(`${minutes} minute${minutes === 1 ? '' : 's'} left.`);
      if (seconds <= 0 && !submitting.current) void submit(true);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [live, deadline]);

  // ------------------------------------------------------- the recording

  const upload = useCallback(
    async (blob: Blob) => {
      for (let from = 0; from < blob.size; from += PART_BYTES) {
        const seq = part.current++;
        const bytes = blob.slice(from, from + PART_BYTES);
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            const response = await fetch(
              `/api/v1/public/${link!.organization}/coding/recording/${seq}`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/octet-stream',
                  'X-Coding-Token': link!.token,
                },
                body: bytes,
                credentials: 'same-origin',
              },
            );
            // Rejected for good (e.g. the test ended): don't retry.
            if (
              response.ok ||
              (response.status >= 400 && response.status < 500)
            )
              break;
          } catch {
            /* Retry below. */
          }
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1) ** 2));
        }
      }
    },
    [link],
  );

  const record = useCallback(
    (media: MediaStream) => {
      const mime = [
        'video/webm;codecs=vp8',
        'video/webm;codecs=vp9',
        'video/webm',
      ].find((type) => MediaRecorder.isTypeSupported(type));
      const next = new MediaRecorder(media, {
        ...(mime ? { mimeType: mime } : {}),
        videoBitsPerSecond: 300_000,
      });
      next.ondataavailable = (event) => {
        if (event.data.size > 0)
          queue.current = queue.current.then(() => upload(event.data));
      };
      next.start(10_000);
      recorder.current = next;
      stream.current = media;
      setSharing(true);
      media.getVideoTracks()[0]?.addEventListener('ended', () => {
        setSharing(false);
        report('screen_share_stopped');
        if (next.state !== 'inactive') next.stop();
      });
    },
    [upload],
  );

  /** Asks for the whole screen; null if the candidate declines or shares less. */
  async function captureScreen(): Promise<MediaStream | null> {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setError(
        'This browser can’t share your screen. Open the link in Chrome or Edge on a laptop or desktop.',
      );
      return null;
    }
    picking.current = true;
    try {
      const media = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 5 },
        audio: false,
      });
      const surface = media.getVideoTracks()[0]?.getSettings().displaySurface;
      if (surface && surface !== 'monitor') {
        media.getTracks().forEach((t) => t.stop());
        setError(
          'Please share your entire screen, not a window or a tab, and try again.',
        );
        return null;
      }
      return media;
    } catch {
      setError(
        'The test needs you to share your screen. Allow it and try again.',
      );
      return null;
    } finally {
      // The window regains focus a moment after the picker closes.
      setTimeout(() => (picking.current = false), 1500);
    }
  }

  async function shareAgain() {
    setError('');
    const media = await captureScreen();
    if (media) {
      record(media);
      report('screen_share_started');
    }
  }

  // ---------------------------------------------------------- the events

  function report(type: string, detail?: string | number) {
    if (!link || submitting.current) return;
    const now = Date.now();
    if (now - (lastEvent.current[type] ?? 0) < 1000) return;
    lastEvent.current[type] = now;
    void post('event', {
      type,
      ...(detail !== undefined ? { detail } : {}),
    }).catch(() => undefined);
  }
  /**
   * The candidate switched to another tab or window. The server counts it: the
   * first time they are warned, the second time the test ends with the code
   * saved here first.
   */
  async function departed() {
    if (submitting.current || picking.current) return;
    const now = Date.now();
    if (now - lastLeave.current < 3000) return;
    lastLeave.current = now;
    const { language: lang, code: text } = work.current;
    try {
      await post('save', { language: lang, code: text });
      saved.current = text;
    } catch {
      /* The last autosave still counts. */
    }
    try {
      const reply = await post<{ ended?: boolean; warnings_left?: number }>(
        'event',
        { type: 'left_test' },
      );
      if (reply.ended) {
        submitting.current = true;
        if (recorder.current && recorder.current.state !== 'inactive')
          recorder.current.stop();
        stream.current?.getTracks().forEach((t) => t.stop());
        setEndedForLeaving(true);
        setPage((current) =>
          current ? { ...current, status: 'SUBMITTED' } : current,
        );
      } else if (reply.warnings_left !== undefined)
        setWarning(
          reply.warnings_left > 1
            ? `You left the test window. You can do this ${reply.warnings_left - 1} more time(s); after that your test ends.`
            : 'You left the test window. This is your only warning: if you switch to another tab or window again, your test ends and your code is submitted as it is.',
        );
    } catch {
      /* Reported again on the next departure. */
    }
  }
  useEffect(() => {
    if (!live) return;
    const hidden = () => {
      if (document.hidden) void departed();
    };
    const blur = () => void departed();
    const leave = (event: BeforeUnloadEvent) => {
      if (!submitting.current) event.preventDefault();
    };
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('blur', blur);
    window.addEventListener('beforeunload', leave);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('blur', blur);
      window.removeEventListener('beforeunload', leave);
    };
  }, [live]);

  // -------------------------------------------------------- work and save

  const code = codes[language] ?? '';
  work.current = { language, code };
  useEffect(() => {
    if (!live) return;
    const id = setInterval(() => {
      if (code !== saved.current && !submitting.current) {
        saved.current = code;
        void post('save', { language, code }).catch(() => {
          saved.current = '';
        });
      }
    }, SAVE_EVERY_MS);
    return () => clearInterval(id);
  }, [live, code, language, post]);

  async function begin() {
    if (!page) return;
    setError('');
    setBusy('start');
    try {
      // The screen first: a timer never starts for a test that can't be recorded.
      const media = await captureScreen();
      if (!media) return;
      try {
        load(await post<Page>('start', { language }));
        record(media);
      } catch (reason) {
        media.getTracks().forEach((t) => t.stop());
        setError(
          reason instanceof Error
            ? reason.message
            : 'The test couldn’t be started.',
        );
      }
    } finally {
      setBusy('');
    }
  }

  async function run() {
    setError('');
    setBusy('run');
    try {
      const reply = await post<{ results: SampleResult[]; runs_left: number }>(
        'run',
        { language, code },
      );
      saved.current = code;
      setResults(reply.results);
      setRunsLeft(reply.runs_left);
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : 'The run didn’t finish.',
      );
    } finally {
      setBusy('');
    }
  }

  async function submit(auto = false) {
    if (submitting.current) return;
    submitting.current = true;
    setError('');
    setConfirming(false);
    setBusy('submit');
    try {
      // The last part of the recording goes up before the test closes.
      if (recorder.current?.state === 'recording')
        recorder.current.requestData();
      await Promise.race([
        queue.current,
        new Promise((r) => setTimeout(r, 8000)),
      ]);
      await post('submit', { language, code });
      if (recorder.current && recorder.current.state !== 'inactive')
        recorder.current.stop();
      stream.current?.getTracks().forEach((t) => t.stop());
      try {
        sessionStorage.removeItem(STORAGE);
      } catch {
        /* Nothing was kept. */
      }
      setPage((current) =>
        current ? { ...current, status: 'SUBMITTED' } : current,
      );
    } catch (reason) {
      submitting.current = false;
      setError(
        reason instanceof Error
          ? reason.message
          : auto
            ? 'Time is up, but the answer couldn’t be sent. Press Submit.'
            : 'The answer couldn’t be sent. Press Submit again.',
      );
    } finally {
      setBusy('');
    }
  }

  function editorKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Escape') escaped.current = true;
    else if (event.key === 'Tab' && !event.shiftKey && !escaped.current) {
      event.preventDefault();
      const el = event.currentTarget;
      const start = el.selectionStart;
      const next = `${code.slice(0, start)}    ${code.slice(el.selectionEnd)}`;
      setCodes({ ...codes, [language]: next });
      requestAnimationFrame(() => el.setSelectionRange(start + 4, start + 4));
    } else escaped.current = false;
  }

  // ------------------------------------------------------------- the page

  const frame = (children: ReactNode) => (
    <main className="coding-page">
      <header className="login-header">
        <Brand />
      </header>
      {children}
    </main>
  );

  if (!link)
    return frame(
      <section className="invitation-panel">
        <h1>Test link incomplete</h1>
        <p>
          Open the link from the email we sent you. If it doesn’t work, ask the
          recruiter for a new one.
        </p>
      </section>,
    );
  if (failed)
    return frame(
      <section className="invitation-panel">
        <h1>
          {failed === 'down'
            ? 'Can’t reach the server'
            : 'This link doesn’t work'}
        </h1>
        <p>
          {failed === 'down'
            ? 'Check your connection and reload the page. Your timer, if the test has started, keeps running.'
            : 'It may be wrong or expired, or a newer link may have replaced it. Ask the recruiter for a new one.'}
        </p>
      </section>,
    );
  if (!page)
    return frame(
      <section className="invitation-panel" role="status">
        <p>Loading your test…</p>
      </section>,
    );

  if (page.status === 'SUBMITTED')
    return frame(
      <section className="invitation-panel">
        <p className="eyebrow">
          {endedForLeaving ? 'TEST ENDED' : 'THANK YOU'}
        </p>
        <h1>
          {endedForLeaving ? 'Your test has ended' : 'Your answer was received'}
        </h1>
        {endedForLeaving && (
          <p>
            You switched to another tab or window again after the warning, so
            the test ended and your code, as last saved, was submitted.
          </p>
        )}
        <p>
          The recruiting team at {page.organization} will review it and get in
          touch about the next step. You can close this page.
        </p>
      </section>,
    );
  if (page.status === 'EXPIRED')
    return frame(
      <section className="invitation-panel">
        <h1>This test link has expired</h1>
        <p>Ask the recruiter to send you a new link.</p>
      </section>,
    );

  if (page.status === 'INVITED')
    return frame(
      <section className="invitation-panel coding-intro">
        <p className="eyebrow">ROUND 3</p>
        <h1>
          Coding test for {page.job_title} at {page.organization}
        </h1>
        <ul>
          <li>
            You have <strong>{page.minutes} minutes</strong> from the moment you
            press Start. The timer can’t be paused.
          </li>
          <li>
            You write a program that reads its input and prints the answer. You
            can run it on the sample tests as often as you like (a limited
            number of times); it is then scored on more tests you can’t see.
          </li>
          <li>
            Use a laptop or desktop with the latest Chrome or Edge. You’ll be
            asked to <strong>share your entire screen</strong>, and your screen
            is recorded while you work. The recording is kept for{' '}
            {page.recording_days} days and then deleted. It shows everything on
            your screen, so close anything private first.
          </li>
          <li>
            It’s one attempt. Work on your own, and type your code yourself:
            pasting is turned off.
          </li>
          <li>
            <strong>Stay on this tab.</strong> If you switch to another tab or
            window, you get one warning. The second time, your test ends and
            your code is submitted as it is.
          </li>
          <li>
            Your code runs only on our test server; it has no internet access.
          </li>
        </ul>
        <label className="ai-setting-check">
          <input
            type="checkbox"
            checked={agree}
            onChange={(e) => setAgree(e.target.checked)}
          />
          <span>
            I agree to share my entire screen and have it recorded for this
            test.
          </span>
        </label>
        <label className="form-field">
          Language
          <select
            value={language}
            onChange={(e) => setLanguage(e.target.value as CodingLanguage)}
          >
            {page.languages.map((l) => (
              <option key={l} value={l}>
                {languageLabels[l]}
              </option>
            ))}
          </select>
        </label>
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        <button
          className="button-primary"
          disabled={!agree || busy !== ''}
          onClick={() => void begin()}
        >
          {busy === 'start' ? 'Starting…' : 'Share my screen and start'}
        </button>
      </section>,
    );

  // STARTED
  const problem = page.problem;
  return frame(
    <section className="coding-workspace" aria-label="Coding test">
      <div className="coding-bar">
        <h1>{problem?.title ?? page.job_title}</h1>
        <p
          className="coding-timer"
          role="timer"
          aria-label="Time left"
          data-low={left < 300}
        >
          {clock(left)}
        </p>
        <p className="sr-only" role="status">
          {announce}
        </p>
      </div>
      {warning && (
        <div className="coding-modal-backdrop">
          <div
            className="coding-modal"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="coding-warning-title"
            aria-describedby="coding-warning-text"
          >
            <h2 id="coding-warning-title">Stay on the test</h2>
            <p id="coding-warning-text">{warning}</p>
            <button
              type="button"
              className="button-primary"
              autoFocus
              onClick={() => setWarning(null)}
            >
              Back to my test
            </button>
          </div>
        </div>
      )}
      {!sharing && (
        <p className="coding-banner" role="alert">
          Your screen isn’t being shared.{' '}
          <button type="button" onClick={() => void shareAgain()}>
            Share your screen
          </button>
        </p>
      )}
      {!problem ? (
        <p role="status">Time is up: your answer is being sent.</p>
      ) : (
        <div className="coding-columns">
          <article className="coding-problem">
            <h2>Problem</h2>
            <p className="coding-statement">{problem.statement}</p>
            {problem.input_format && (
              <>
                <h3>Input</h3>
                <p className="coding-statement">{problem.input_format}</p>
              </>
            )}
            {problem.output_format && (
              <>
                <h3>Output</h3>
                <p className="coding-statement">{problem.output_format}</p>
              </>
            )}
            {problem.constraints && (
              <>
                <h3>Constraints</h3>
                <p className="coding-statement">{problem.constraints}</p>
              </>
            )}
            {problem.samples.map((s, i) => (
              <div key={s.id} className="coding-sample">
                <h3>Sample {i + 1}</h3>
                <p>Input</p>
                <pre>{s.input}</pre>
                <p>Expected output</p>
                <pre>{s.expected_output}</pre>
              </div>
            ))}
            <p className="muted">
              Your program is also scored on {problem.hidden_tests} more tests
              you can’t see. Each test must finish within{' '}
              {problem.time_limit_ms / 1000} seconds.
            </p>
          </article>
          <div className="coding-editor-side">
            <label className="form-field">
              Language
              <select
                value={language}
                onChange={(e) => {
                  setLanguage(e.target.value as CodingLanguage);
                  setResults(null);
                }}
              >
                {problem.languages.map((l) => (
                  <option key={l} value={l}>
                    {languageLabels[l]}
                  </option>
                ))}
              </select>
            </label>
            <label className="form-field">
              Your code
              <textarea
                className="code-editor"
                rows={20}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                value={code}
                onChange={(e) =>
                  setCodes({ ...codes, [language]: e.target.value })
                }
                onKeyDown={editorKey}
                onPaste={(e) => {
                  // Code must be typed here: pasting is turned off.
                  e.preventDefault();
                  setNotice('Pasting is turned off in this test.');
                  report('paste', e.clipboardData.getData('text').length);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setNotice('Dropping text is turned off in this test.');
                  report('paste', 'dropped');
                }}
                onCopy={() => report('copy')}
                onCut={() => report('copy')}
              />
            </label>
            <small className="muted">
              Tab inserts spaces. Press Esc, then Tab, to move on. Pasting is
              turned off.
            </small>
            {notice && (
              <p role="status" className="form-error">
                {notice}
              </p>
            )}
            {error && (
              <p role="alert" className="form-error">
                {error}
              </p>
            )}
            <div className="int-card-actions">
              <button
                type="button"
                disabled={busy !== ''}
                onClick={() => void run()}
              >
                {busy === 'run' ? 'Running…' : 'Run on the samples'}
              </button>
              {confirming ? (
                <>
                  <button
                    type="button"
                    className="button-primary"
                    disabled={busy !== ''}
                    onClick={() => void submit()}
                  >
                    Yes, submit my answer
                  </button>
                  <button type="button" onClick={() => setConfirming(false)}>
                    Keep working
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="button-primary"
                  disabled={busy !== ''}
                  onClick={() => setConfirming(true)}
                >
                  {busy === 'submit' ? 'Submitting…' : 'Submit'}
                </button>
              )}
            </div>
            {confirming && (
              <p role="status">
                Submitting ends the test: you can’t change your answer
                afterwards.
              </p>
            )}
            {results && (
              <section className="coding-results" aria-label="Sample results">
                <h2>Sample results</h2>
                {runsLeft !== null && (
                  <p className="muted">{runsLeft} runs left.</p>
                )}
                <ul>
                  {results.map((r, i) => (
                    <li key={r.id} data-status={r.status}>
                      <strong>
                        Sample {i + 1}: {resultText[r.status] ?? r.status}
                      </strong>
                      {r.status !== 'PASSED' && r.input !== undefined && (
                        <>
                          <pre>Input: {r.input}</pre>
                          <pre>Expected: {r.expected_output}</pre>
                          <pre>Printed: {r.actual_output}</pre>
                          {r.error && <pre>Error: {r.error}</pre>}
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        </div>
      )}
    </section>,
  );
}
