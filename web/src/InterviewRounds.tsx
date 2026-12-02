import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { CodingSandboxStatus } from './CodingRound';

type HrQuestion = {
  id: string;
  text: string;
  answer_type: 'yes_no' | 'number' | 'text';
  expected_answer: 'yes' | 'no' | null;
  criterion_id: string | null;
  key_points: string[];
};
type RoundsConfig = {
  hr: { enabled: boolean; passScore: number };
  technical: { enabled: boolean; passScore: number; questionCount: number };
  coding: { enabled: boolean; passScore: number; minutes: number };
  hrQuestions: HrQuestion[];
};
type Settings = {
  calling_enabled: boolean;
  rounds?: {
    config: RoundsConfig;
    saved: boolean;
    suggested_hr_questions: HrQuestion[];
  };
};

/** The same query as the other AI settings cards. */
const key = ['organization-integrations', 'ai-settings'];
const MAX_QUESTIONS = 10;

/** A whole number within a range typed in a box, or null when it isn't one. */
const whole = (text: string, min: number, max: number) => {
  const value = Number(text);
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
};

type Draft = {
  hrOn: boolean;
  hrScore: string;
  techOn: boolean;
  techScore: string;
  techCount: string;
  codingOn: boolean;
  codingScore: string;
  codingMinutes: string;
  questions: (HrQuestion & { points: string })[];
};

const noCoding = { enabled: false, passScore: 70, minutes: 60 };

const toDraft = (config: RoundsConfig): Draft => ({
  hrOn: config.hr.enabled,
  hrScore: String(config.hr.passScore),
  techOn: config.technical.enabled,
  techScore: String(config.technical.passScore),
  techCount: String(config.technical.questionCount),
  codingOn: (config.coding ?? noCoding).enabled,
  codingScore: String((config.coding ?? noCoding).passScore),
  codingMinutes: String((config.coding ?? noCoding).minutes),
  questions: config.hrQuestions.map((q) => ({
    ...q,
    points: q.key_points.join('\n'),
  })),
});

/**
 * Integrations → AI calling: the interview rounds after shortlisting. Round 1
 * is an HR call with the organization's standard questions; round 2 asks
 * questions from the job and each candidate's resume. A round is passed at
 * its pass mark; nobody is rejected automatically.
 */
export function InterviewRoundsSettings() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: key,
    queryFn: () => api<Settings>('/organization/ai-settings'),
    retry: false,
    // The card around it has just loaded the settings: no second request.
    staleTime: 30_000,
  });
  const rounds = query.data?.rounds;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  if (!rounds) return null;
  const value = draft ?? toDraft(rounds.config);
  const change = (patch: Partial<Draft>) => {
    setDraft({ ...value, ...patch });
    setMessage('');
  };
  const setQuestion = (
    index: number,
    patch: Partial<Draft['questions'][number]>,
  ) =>
    change({
      questions: value.questions.map((q, i) =>
        i === index ? { ...q, ...patch } : q,
      ),
    });

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    const hrScore = whole(value.hrScore, 1, 100);
    const techScore = whole(value.techScore, 1, 100);
    const techCount = whole(value.techCount, 3, 10);
    const codingScore = whole(value.codingScore, 1, 100);
    const codingMinutes = whole(value.codingMinutes, 10, 240);
    if (hrScore === null || techScore === null || codingScore === null)
      return setError('A pass mark is a whole number from 1 to 100.');
    if (techCount === null)
      return setError('The technical round asks 3 to 10 questions.');
    if (codingMinutes === null)
      return setError('The coding test lasts 10 to 240 minutes.');
    if (value.questions.some((q) => q.text.trim().length < 5))
      return setError('Each HR question needs at least 5 characters.');
    if (value.hrOn && !value.questions.length)
      return setError('Add at least one HR question to use the HR round.');
    setBusy(true);
    try {
      const result = await api<Settings>('/organization/ai-settings/rounds', {
        method: 'PUT',
        body: JSON.stringify({
          hr: { enabled: value.hrOn, passScore: hrScore },
          technical: {
            enabled: value.techOn,
            passScore: techScore,
            questionCount: techCount,
          },
          coding: {
            enabled: value.codingOn,
            passScore: codingScore,
            minutes: codingMinutes,
          },
          hrQuestions: value.questions.map((q, i) => ({
            id: q.id || `hr-${i + 1}`,
            text: q.text.trim(),
            answer_type: q.answer_type,
            expected_answer:
              q.answer_type === 'yes_no' ? q.expected_answer : null,
            criterion_id: null,
            key_points:
              q.answer_type === 'text'
                ? q.points
                    .split('\n')
                    .map((p) => p.trim())
                    .filter(Boolean)
                    .slice(0, 5)
                : [],
          })),
        }),
      });
      queryClient.setQueryData(key, result);
      setDraft(null);
      setMessage(
        value.hrOn || value.techOn || value.codingOn
          ? 'Saved. Shortlisted candidates are called for these rounds in order.'
          : 'Saved. Interview rounds are off.',
      );
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'The rounds couldn’t be saved. Please try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="automation-form automation-block interview-rounds"
      aria-label="Interview rounds"
      noValidate
      onSubmit={(e) => void submit(e)}
    >
      <h4>Interview rounds</h4>
      <p className="ai-screening-hint">
        After shortlisting, HireAI calls each candidate for the rounds you turn
        on, in order. A round is passed at its pass mark; only then does the
        next one start, and after the last one the AI books the live interview.
        Nobody is rejected automatically: a candidate below a pass mark waits
        for a recruiter.
      </p>

      <label className="automation-step">
        <input
          type="checkbox"
          checked={value.hrOn}
          onChange={(e) => change({ hrOn: e.target.checked })}
        />
        <span>
          Round 1: HR call, passed at{' '}
          <input
            type="number"
            min={1}
            max={100}
            aria-label="HR round pass mark"
            value={value.hrScore}
            disabled={!value.hrOn}
            onChange={(e) => change({ hrScore: e.target.value })}
          />
          <small>
            The AI asks every candidate the same standard HR questions below.
          </small>
        </span>
      </label>
      {value.hrOn && (
        <div className="automation-substep hr-questions">
          <ol>
            {value.questions.map((q, i) => (
              <li key={i}>
                <input
                  aria-label={`HR question ${i + 1}`}
                  value={q.text}
                  maxLength={300}
                  onChange={(e) => setQuestion(i, { text: e.target.value })}
                />
                <select
                  aria-label={`Answer type of HR question ${i + 1}`}
                  value={q.answer_type}
                  onChange={(e) =>
                    setQuestion(i, {
                      answer_type: e.target.value as HrQuestion['answer_type'],
                      expected_answer: null,
                    })
                  }
                >
                  <option value="text">Open answer</option>
                  <option value="yes_no">Yes / no</option>
                  <option value="number">Number (not scored)</option>
                </select>
                {q.answer_type === 'yes_no' && (
                  <select
                    aria-label={`Expected answer of HR question ${i + 1}`}
                    value={q.expected_answer ?? ''}
                    onChange={(e) =>
                      setQuestion(i, {
                        expected_answer: (e.target.value ||
                          null) as HrQuestion['expected_answer'],
                      })
                    }
                  >
                    <option value="">Any answer</option>
                    <option value="yes">Expect yes</option>
                    <option value="no">Expect no</option>
                  </select>
                )}
                {q.answer_type === 'text' && (
                  <textarea
                    aria-label={`Key points of HR question ${i + 1}`}
                    placeholder="What a good answer covers: one point per line (never read to the candidate)"
                    rows={2}
                    value={q.points}
                    onChange={(e) => setQuestion(i, { points: e.target.value })}
                  />
                )}
                <button
                  type="button"
                  aria-label={`Remove HR question ${i + 1}`}
                  onClick={() =>
                    change({
                      questions: value.questions.filter((_, n) => n !== i),
                    })
                  }
                >
                  Remove
                </button>
              </li>
            ))}
          </ol>
          <div className="int-card-actions">
            <button
              type="button"
              disabled={value.questions.length >= MAX_QUESTIONS}
              onClick={() =>
                change({
                  questions: [
                    ...value.questions,
                    {
                      id: `hr-${crypto.randomUUID().slice(0, 8)}`,
                      text: '',
                      answer_type: 'text',
                      expected_answer: null,
                      criterion_id: null,
                      key_points: [],
                      points: '',
                    },
                  ],
                })
              }
            >
              Add question
            </button>
            <button
              type="button"
              onClick={() =>
                change({
                  questions: rounds.suggested_hr_questions.map((q) => ({
                    ...q,
                    points: q.key_points.join('\n'),
                  })),
                })
              }
            >
              Use suggested questions
            </button>
          </div>
          <small>
            Yes/no answers that differ from the expected one, and open answers
            missing the key points, lower the score. Notice period and pay are
            on the application form, so they aren’t asked again.
          </small>
        </div>
      )}

      <label className="automation-step">
        <input
          type="checkbox"
          checked={value.techOn}
          onChange={(e) => change({ techOn: e.target.checked })}
        />
        <span>
          Round 2: technical call, passed at{' '}
          <input
            type="number"
            min={1}
            max={100}
            aria-label="Technical round pass mark"
            value={value.techScore}
            disabled={!value.techOn}
            onChange={(e) => change({ techScore: e.target.value })}
          />{' '}
          with{' '}
          <input
            type="number"
            min={3}
            max={10}
            aria-label="Technical round questions"
            value={value.techCount}
            disabled={!value.techOn}
            onChange={(e) => change({ techCount: e.target.value })}
          />{' '}
          questions
          <small>
            The AI drafts each candidate’s questions from the job and the work
            on their own resume. If it can’t, it asks the job’s call questions.
          </small>
        </span>
      </label>

      <label className="automation-step">
        <input
          type="checkbox"
          checked={value.codingOn}
          onChange={(e) => change({ codingOn: e.target.checked })}
        />
        <span>
          Round 3: coding test, passed at{' '}
          <input
            type="number"
            min={1}
            max={100}
            aria-label="Coding round pass mark"
            value={value.codingScore}
            disabled={!value.codingOn}
            onChange={(e) => change({ codingScore: e.target.value })}
          />{' '}
          with{' '}
          <input
            type="number"
            min={10}
            max={240}
            aria-label="Coding test minutes"
            value={value.codingMinutes}
            disabled={!value.codingOn}
            onChange={(e) => change({ codingMinutes: e.target.value })}
          />{' '}
          minutes
          <small>
            The AI calls the candidate to explain the round, then emails a link
            to a timed coding test. Their code is run against the job’s tests
            (including hidden ones) and the score is the share that pass. Their
            screen is recorded while they work and the recording is deleted
            after a few days. Each job needs a problem a recruiter has approved
            (Jobs → Coding round).
          </small>
        </span>
      </label>
      {value.codingOn && <CodingSandboxStatus />}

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
        <button className="button-primary" disabled={busy || !draft}>
          {busy ? 'Saving…' : 'Save interview rounds'}
        </button>
      </div>
    </form>
  );
}

export type RoundsView = {
  enabled: boolean;
  rounds: {
    round: number;
    name: string;
    pass_score: number | null;
    status: 'WAITING' | 'CALLING' | 'INVITED' | 'PASSED' | 'BELOW_PASS_MARK';
    score: number | null;
    deal_breaker: boolean;
    call_status: string | null;
    overridden: boolean;
  }[];
};

/** Where a round's call stands, in a few words. */
function callingText(status: string | null) {
  if (status === 'PLANNED' || status === 'IN_PROGRESS') return 'Calling';
  if (status === 'FAILED' || status === 'CANCELLED')
    return 'The call didn’t finish';
  return 'Call done, being assessed';
}

/**
 * On an application: how the candidate is doing in each interview round. A
 * candidate below a pass mark waits here for a recruiter, who can let them
 * continue.
 */
export function RoundsProgress({
  view,
  due,
  onContinue,
  busy,
}: {
  view: RoundsView | undefined;
  due: { round: number; name: string } | null | undefined;
  onContinue: (round: number) => void;
  busy: boolean;
}) {
  if (!view?.enabled && !view?.rounds.length) return null;
  return (
    <ol className="round-progress" aria-label="Interview rounds">
      {view!.rounds.map((r) => (
        <li key={r.round} data-status={r.status}>
          <strong>
            Round {r.round}: {r.name}
          </strong>
          <span className="round-status">
            {r.status === 'PASSED'
              ? `Passed${r.score !== null ? ` · ${r.score}` : ''}${
                  r.overridden ? ' (continued by a recruiter)' : ''
                }`
              : r.status === 'BELOW_PASS_MARK'
                ? r.deal_breaker
                  ? `Not passed · ${r.score ?? '—'}: a yes/no answer was a deal-breaker`
                  : r.score === null
                    ? r.round === 3
                      ? 'Test not taken: send the link again or continue'
                      : 'Not scored: review the call'
                    : `Below the pass mark · ${r.score} of ${r.pass_score}`
                : r.status === 'CALLING'
                  ? callingText(r.call_status)
                  : r.status === 'INVITED'
                    ? 'Test link emailed: waiting for the candidate'
                    : due?.round === r.round
                      ? 'Next'
                      : 'Waiting for the earlier round'}
          </span>
          {r.status === 'BELOW_PASS_MARK' && (
            <button
              type="button"
              disabled={busy}
              aria-label={`Continue after round ${r.round} anyway`}
              onClick={() => onContinue(r.round)}
            >
              Continue anyway
              <small>
                {view!.rounds.some((x) => x.round > r.round)
                  ? 'to the next round'
                  : 'to the interview'}
              </small>
            </button>
          )}
        </li>
      ))}
    </ol>
  );
}
