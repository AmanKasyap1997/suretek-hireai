# Automatic hiring steps

HireAI can move strong candidates forward by itself, from application to a
booked interview:

1. **Shortlist:** an applicant whose resume screening scores at least the
   organization's score (70 by default) is shortlisted.
2. **Screening call:** they're called with the AI screening call.
3. **Interviews:** a candidate whose call scores at least the organization's
   score moves to **In Interview**.
4. **Booking call:** the AI calls them again with the news that they're
   shortlisted for the interview, offers two or three times the panel is
   free, and books the one they pick. The calendar sends the invitations,
   with a Google Meet or Teams link.

Each step is optional. Candidates only ever move forward: nobody is rejected
automatically. Anyone below a score waits for a recruiter, who can still move
them on, reject them, or call them.

## Set up

1. **Server:** run migrations `035_hiring_automation.sql`
   and `036_work_recovery.sql` (`npm run db:migrate`), then restart the
   backend. With both Google and Microsoft calendars connected, bookings go
   in the one chosen in Integrations (migration `037_interview_calendar.sql`,
   [interviews](interviews.md)).
2. **Calendar (for booking):** an HR Admin connects Google Calendar or
   Microsoft Calendar in **Integrations → Calendars**.
   - **Google:** the platform's Google application needs the
     `calendar.freebusy` scope ([Google Calendar](google-calendar-oauth.md)).
     A calendar connected before it was added must be authorized again.
   - **Free/busy for the panel:** the connected account must be able to see
     the panel's free/busy times, as colleagues in the same Google Workspace
     or Microsoft 365 organization usually can. When a panel member's
     calendar can't be read, only their HireAI interviews are avoided.
3. **Steps:** in **Integrations → AI hiring tools**, an HR Admin turns on
   the steps and sets their scores, then **Save automatic steps**:
   - **Resume screening** card: shortlist at a resume score, and call them
     with the AI screening call;
   - **AI calling** card (with AI calling on): move to interviews at a call
     score, and call them to book one.
4. **Each job's interview booking:** in **Jobs**, a recruiter opens
   **Interview booking** on the job and sets:
   - the round (e.g. "Final round"), length (30–90 minutes) and type (video,
     phone or onsite, with its location);
   - the panel: HR Admins, recruiters, hiring managers or interviewers;
   - the days and hours to offer, in the calling time zone
     (`CALL_TIMEZONE`).

   It can be changed until the job closes.

## What happens, and when not

| Step               | Happens when                                                                                | Doesn't happen when                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Shortlist          | A resume screening completes at or above the score and the application is still **Applied** | A must-have requirement is clearly missing, or the score is lower                             |
| Screening call     | The candidate was just shortlisted automatically and AI calling is on                       | The candidate hasn't agreed to be called, the job has no call questions, or a call is planned |
| Move to interviews | A screening call's assessment is at or above the score and the candidate is **Shortlisted** | A yes/no deal-breaker answer was wrong, or the score is lower                                 |
| Booking call       | The candidate just moved to interviews and the job has its interview booking set up         | No interview booking on the job (the reason is kept in the audit log)                         |

When a call isn't planned, the reason goes in the audit log
(`call.auto_not_planned`).

**Restarts don't stop the steps.** Calls are queued in the database. Resume
screenings and call assessments run in the API's memory, so after a restart
the API picks up the ones left behind (within about 10 minutes), and the next
step follows as usual.

## Interview rounds

Instead of one screening call, an HR Admin can run candidates through **interview rounds** after shortlisting (**Integrations → AI calling → Interview rounds**). Turn on either or both:

| Round                 | What the AI asks                                                                                                                                                                                                                          | Passed at                                |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| **1. HR call**        | The organization's **standard HR questions**: the same for every candidate and job. Start from the suggested list and edit it (up to 10). Yes/no questions can expect an answer; open ones have key points (never read to the candidate). | the HR pass mark (default **70**)        |
| **2. Technical call** | Questions the AI drafts for **each candidate** from the job and the work on their own resume (3 to 10, default 6). If the AI can't draft them, it asks the job's own call questions.                                                      | the technical pass mark (default **70**) |

How it runs:

1. A shortlisted candidate is called for the first round in force. Starting it by hand (**Call for the HR round** on the application) or automatically after shortlisting (if **call candidates as soon as they're shortlisted** is on) works the same.
2. After the call, the answers are assessed as for any AI call: a score from 0 to 100.
3. **At the pass mark or more**, with no deal-breaker answer, the round is passed and **the next round's call is placed automatically**. After the last round the candidate moves to **Interview** and the AI books the live interview (the booking call below).
4. **Below the pass mark**, nothing else happens by itself: nobody is rejected automatically. The application shows "Below the pass mark" and a recruiter decides: **Continue anyway** (the round counts as passed, and the next step starts) or move or reject the candidate as usual. A call that couldn't be scored doesn't pass either.
5. A recruiter can place a round's call again by hand (**Call for the …**) if it didn't finish.

Each round has its own pass mark. Rounds are tracked per application (**Interview rounds** list on the application's AI call section) and every outcome is recorded in the audit log (`application.round_assessed`, `application.round_continued`). The candidate stays **Shortlisted** until every round is passed. Round scores come from the candidate's call answers, so they are erased with the candidate. The AI never tells a candidate how they did.

### Round 3: the coding round

Turn on **Round 3: coding test** with its pass mark (default **70**) and how many minutes candidates get (10 to 240, default 60). It needs three things:

1. **A problem for each job**, approved by a recruiter: **Jobs → Coding round** on the job. Write one (statement, input and output format, starting code, and tests; at least three tests, one shown to candidates as a sample and one hidden), or press **Draft with AI**: the AI writes the problem and a reference solution, HireAI runs that solution to get the expected output of each test, and the result is saved as a **draft**. Read it and check the tests, then **Approve**. Any change makes it a draft again, and **candidates only ever get an approved problem**. Hidden tests count toward the score but are never shown.
2. **A code runner** that has passed its safety self-test, set up once by whoever runs the server ([deploy/sandbox/README.md](../deploy/sandbox/README.md)). The settings page shows its state and runs the self-test on demand. Without it round 3 stays off: no call is placed, and the application says why.
3. **Email** that works (the same one used for invitations), because the link is emailed.

How it runs, after the candidate passes round 2:

1. **The AI calls the candidate** to tell them about the round: that there is a timed coding test, how long it is, that they will get an email with the link (valid 7 days), that it runs in Chrome or Edge on a laptop or desktop, that **their screen is recorded** (and for how many days) and that it is one attempt. It asks whether they agree to the recording and want to take the test. The call asks no questions and never says how they did.
2. **If they agree**, the call ends and HireAI **emails the test link**. The link's secret is in the part of the address after `#`, so it never appears in server logs or referrers, and it is stored only as a hash. **If they don't agree** (the call ends "declined"), nothing is emailed; the round waits as "Below the pass mark, not taken" and a recruiter can email the link anyway or continue them.
3. **The candidate opens the link.** They read the rules, agree to share their **entire screen** and press Start. The timer then runs on **the server's clock**: refreshing, changing the computer's clock or closing the tab does not stop it. They write Python or JavaScript in the page (starting code is provided), can **run it on the sample tests** (up to 40 times), and **submit**; when time runs out their last saved code is submitted automatically (by the page, or by the scan job within a few minutes if the tab was closed).
4. **Scoring** runs the code against every test in the code runner (no network, limited time and memory) and scores the share of the tests' weight that passed. Output is compared ignoring spaces and blank lines at the end of lines and of the output. The candidate is told only that their answer was received.
5. **At the pass mark or more**, the round is passed and, as it is the last round, the candidate moves to **Interview** and the AI books it. **Below it** (or if the test was never taken: the link expired), a recruiter decides, as in the other rounds: **Continue anyway**, email a **new test link**, or move or reject the candidate as usual.

**Rules on the test page.** Pasting into the editor is turned off (a paste or drop does nothing; the attempt is noted). The candidate must stay on the test's tab: **the first time they switch to another tab or window they get a warning, the second time the test ends** and the code they last saved is graded as their answer (the page saves it as they leave). Both rules are stated before they press Start. A browser cannot actually stop someone switching windows; HireAI notices it (the tab is hidden or the window loses focus) and the server counts it, so a modified page can't skip the count. Opening the screen-share picker doesn't count.

On the application, the **Coding test (round 3)** section (below the AI call section, on Applications and on the candidate's Calls tab) shows the score (and "Ended early" if the test ended for leaving), the result of each test (hidden tests as passed or failed only), **the code the candidate wrote**, the **screen recording** while it is kept, and a list of what happened: departures, paste attempts, stopping the screen share.

**Privacy and retention.** The screen recording is only started after the candidate agrees on the call and again on the page, is uploaded in parts to the same private storage as call recordings, and is **deleted after `CODING_RECORDING_DAYS` (default 15)** days by the scan job. The score, code and results stay with the application; all of it, recording included, is erased when the candidate is erased. Viewing a recording is written to the audit log (`coding.recording_viewed`). A recording shows whatever was on the screen, so the page tells candidates to close other things first.

**Audit log:** `job.coding_problem_drafted`, `job.coding_problem_saved`, `job.coding_problem_approved`, `coding.invited`, `coding.started`, `coding.submitted`, `coding.ended_for_leaving`, `application.round_assessed` (with `coding: true`), `application.round_declined`, `coding.recording_viewed`.

**If something goes wrong:** the application's AI call panel says why a call wasn't placed (no approved problem, code runner not ready). If the code runner stops passing its self-test (for example after a kernel update), a candidate who presses Start is told the test isn't available and **the timer does not start**; fix the runner and email them the link again. A test already started whose answer can't be graded keeps the saved code and is graded by the next scan job.

## The booking call

- **Before dialing:** HireAI finds up to three free times in the next two
  weeks, from tomorrow: the earliest free time on each of the first days that
  have one. A time is free when the connected calendar, every panel member's
  calendar, and their HireAI interviews are all free.
- **No call without times:** with no calendar, no interview booking on the
  job, or no free time, the call isn't placed. The application's Call Summary
  says why.
- **On the call:** the AI checks who answered, says it's an AI assistant,
  shares the news, and offers the times. When the candidate picks one, it
  says it back to confirm and books it. If the time was taken meanwhile, it
  offers the others. If none suit them, it notes their preferred times for
  the recruiting team.
- **The booking:** an event in the connected calendar, inviting the panel and
  the candidate (the calendar emails them), and the interview in HireAI with
  its meeting link. It appears in the candidate's History and the Call
  Summary.
- **Cancelling:** cancelling the interview in HireAI also cancels the
  calendar invitation.
- **Rescheduling** in HireAI moves the calendar event, and everyone invited
  is told ([interviews](interviews.md)).

## Records

- **Stage history:** automatic moves are recorded with a note, such as
  "Automatic: resume score 82 (shortlisted at 70 or more)", and no person.
- **Audit log:** `application.auto_shortlisted`, `application.auto_interview`,
  `interview.booked_by_call`, `call.auto_not_planned`, and
  `organization.ai_automation_updated` for the settings.
- **Calls:** a call HireAI placed by itself shows "asked automatically".
