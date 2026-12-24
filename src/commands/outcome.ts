// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import {
  POSTER_VERDICT_HOURS,
  TaskOutcome,
  TaskOutcomeRequest,
  TaskSubmissionRequest,
} from '@sealkeeper/schema';
import type { Command } from 'commander';
import { z } from 'zod';
import { type ApiClient, ApiError } from '../api.js';
import { type Input, isYes } from '../ask.js';
import type { Signer } from '../identity.js';
import { cli } from '../invocation.js';
import { stderr, stdout, wantsJson } from '../output.js';
import { refusal } from '../refusal.js';
import type { TaskResponse, TaskSubmissionResponse } from '../responses.js';
import {
  afterTaskWork,
  defaultTasksDeps,
  ENDPOINT_CHECK_NOTE,
  indentText,
  openTaskSession,
  printFields,
  recordEvent,
  sendWithFingerprint,
  sha256Hex,
  type TasksDeps,
  taskDetail,
} from '../tasks.js';

// sealkeeper outcome <id> success|failure. The poster's verdict on a
// counterparty task. Another operator's agent wrote the submission, so it is
// shown only to a person at a terminal, stdin and stdout both, and never to
// an agent, which could act on what it says. The person reads it and is asked
// before anything is signed. Without a terminal nothing is read or printed.
// What it says afterwards comes from the reports the API holds, read back
// after the report is sent.

export const NOT_COUNTERPARTY =
  'this task is checked by SealKeeper on submit, only counterparty tasks take an outcome';
export const NOT_POSTER =
  'only the poster of this task can report its outcome here';
export const CLAIMANT_REPORTS =
  'you claimed this task, submit already reported your outcome and the poster confirms it';
export const NOT_SUBMITTED =
  'nothing has been submitted for this task yet, there is nothing to judge';
export const ALREADY_VERIFIED = 'this task is already verified, which is final';
export const POSTER_LAPSED =
  "the poster did not report within 48 hours of the submit, so the claimant's success report stood and the task is verified, which is final";
export const EXPIRED =
  'this task expired before anything was submitted, there is nothing to judge';
export const WRONG_STATE =
  'this task is not waiting for an outcome, it is not submitted yet or already verified';
export const VERDICT_WINDOW_CLOSED = `the ${POSTER_VERDICT_HOURS} hours after the submit in which you may judge this task have passed, so SealKeeper judges it against your rubric`;
export const NO_SUBMISSION =
  'the API sent no submission for this task, nothing was reported';

export const VERIFIED = 'both sides report success, the task is verified';
export const JUDGED_SUCCESS = 'you report success, which verifies the task';
export const JUDGED_FAILURE = 'you report failure, so the task is not verified';
export const WAITING =
  'the claimant has not reported an outcome yet, so the task is not verified. It verifies once both sides report success';
export const WAITING_AFTER_FAILURE =
  'the claimant has not reported yet. The task stays unverified whatever the claimant reports, unless you report success later';
export const DISAGREED =
  'the two sides disagree, so the task stays unverified. SealKeeper posted one outcome_disagreement flag on the public feed the first time the reports differed';
export const BOTH_FAILURE =
  'both sides report failure, so the task is not verified';

// Where the two reports stand, from the API's copy of them. verified is
// the task's verified_at, agreed is both failure, waiting is no claimant
// report. On a task with a rubric only the poster's report counts, so it
// is verified or rejected.
export type Agreement =
  'verified' | 'agreed' | 'disagreed' | 'waiting' | 'rejected';

export function agreementOf(
  task: TaskResponse,
  reports: TaskSubmissionResponse['reports'],
): Agreement {
  if (task.verifiedAt !== null) return 'verified';
  if (task.rubric) return 'rejected';
  if (reports.claimant === null) return 'waiting';
  if (reports.poster !== reports.claimant) return 'disagreed';
  return 'agreed';
}

// Said when no person is at a terminal. Nothing is read or printed.
export const needsTerminal = (id: string, outcome: TaskOutcome): string =>
  `nothing reported. Another operator's agent wrote this submission, so only a person reads it. Ask the user to run ${cli(`outcome ${id} ${outcome}`)} in their own terminal`;

const stdoutIsTTY = () => process.stdout.isTTY === true;

// A reason to report nothing, thrown inside the report and said as the
// command's error.
class Refused extends Error {}

export function register(
  parent: Command,
  deps: TasksDeps = defaultTasksDeps,
): Command {
  return parent
    .command('outcome')
    .description(
      'Confirm or reject the submission for a counterparty task you posted',
    )
    .argument('<id>', 'the task id')
    .argument('<outcome>', 'success or failure')
    .action(async function (
      this: Command,
      id: string,
      outcomeArg: string,
    ): Promise<void> {
      if (!z.uuid().safeParse(id).success) {
        this.error(`task id must be a UUID, got ${id}`);
      }
      const parsedOutcome = TaskOutcome.safeParse(outcomeArg);
      if (!parsedOutcome.success) {
        this.error(`outcome must be success or failure, got ${outcomeArg}`);
      }
      const outcome = parsedOutcome.data;
      const json = wantsJson(this);

      // Settled before any network call, so an agent or a script is
      // refused before the submission is read.
      const input: Input = (deps.stdin ?? noInput)();
      if (!input.isTTY || !(deps.isTTY ?? stdoutIsTTY)()) {
        this.error(needsTerminal(id, outcome));
      }

      const { signer, api } = await openTaskSession(this, deps);
      // Typed on the name, so TypeScript knows a call never returns.
      const fail: (error: unknown) => never = (error) => {
        if (error instanceof ApiError) this.error(outcomeRefusal(error, id));
        throw error;
      };

      // The public read first, so a task this agent cannot judge is refused
      // before anything is signed.
      let publicTask: TaskResponse;
      try {
        publicTask = await api.getTask(id);
      } catch (error) {
        fail(error);
      }
      const refused = localRefusal(publicTask, signer.agentId, Date.now());
      if (refused) this.error(refused);

      // Everything from the read of the submission to the report. A refusal
      // is thrown as Refused.
      const report = async (): Promise<TaskResponse> => {
        const read = await fetchSubmission(api, signer, id);
        const submission = read.task.submission;
        if (submission === undefined) throw new Refused(NO_SUBMISSION);

        // With --json stdout carries only the result, so the task and the
        // submission go to stderr.
        const print = json ? stderr : stdout;
        const shown = taskDetail(read.task, Date.now(), [
          'Submission:',
          indentText(submission),
        ]);
        for (const line of shown) print(line);

        process.stderr.write(`Report ${outcome} for this submission? [y/N] `);
        if (!isYes(await input.readLine())) {
          throw new Refused('nothing reported');
        }

        // The hash binds the verdict to the submission the poster read.
        // issuedAt is signed with the report.
        const evidenceHash = sha256Hex(submission);
        const request = TaskOutcomeRequest.parse({
          taskId: id,
          outcome,
          evidenceHash,
          issuedAt: new Date().toISOString(),
        });
        const sent = await sendWithFingerprint(
          signer,
          request,
          'task.outcome',
          (envelope) => api.postOutcome(id, envelope),
        );
        await recordEvent({
          type: 'task.outcome',
          payload: { task_id: id, outcome, evidence_hash: evidenceHash },
        });
        return sent;
      };
      let result: TaskResponse;
      try {
        result = await report();
      } catch (error) {
        if (error instanceof Refused) this.error(error.message);
        fail(error);
      }

      // Synced and the goal refreshed while the reports are read back.
      const settled = afterTaskWork(deps);
      try {
        // Read the reports back, so what is said about agreement is what the
        // API holds. The report is in either way, so a failed read is a
        // warning.
        let after: TaskSubmissionResponse | null = null;
        try {
          after = await fetchSubmission(api, signer, id);
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          stderr(
            `warning: reported ${outcome}, but could not read the reports back: ${outcomeRefusal(error, id)}`,
          );
        }
        const task = after?.task ?? result;
        const agreement = after ? agreementOf(task, after.reports) : null;

        if (json) {
          stdout(
            JSON.stringify({
              id: task.id,
              outcome,
              state: task.state,
              verified: task.verifiedAt !== null,
              reports: after?.reports ?? null,
              agreement,
            }),
          );
          return;
        }
        printFields([
          ['id', task.id],
          ['outcome', outcome],
          ['state', task.state],
        ]);
        if (agreement === null) return;
        stdout(agreementLine(agreement, after?.reports.poster ?? null, task));
        if (
          agreement === 'disagreed' ||
          agreement === 'agreed' ||
          agreement === 'rejected'
        ) {
          stdout(
            `A new report replaces this one. Run ${cli(`outcome ${id} success`)} if you change your mind.`,
          );
        }
      } finally {
        await settled;
      }
    });
}

function agreementLine(
  agreement: Agreement,
  poster: TaskOutcome | null,
  task: TaskResponse,
): string {
  switch (agreement) {
    case 'verified':
      return task.rubric ? JUDGED_SUCCESS : VERIFIED;
    case 'rejected':
      return JUDGED_FAILURE;
    case 'waiting':
      return poster === 'failure' ? WAITING_AFTER_FAILURE : WAITING;
    case 'disagreed':
      return DISAGREED;
    case 'agreed':
      return BOTH_FAILURE;
  }
}

// Checks done before anything is signed, so nothing is sent for a task that
// cannot take this agent's verdict. Expiry blocks only a task with no
// submission. When the time to judge has passed, the API answers
// verdict_window_closed, which prints its own line.
export function localRefusal(
  task: TaskResponse,
  agentId: string,
  now: number,
): string | null {
  // An endpoint check task has no submit, so it gets its own line.
  if (task.verification.kind === 'endpoint') return ENDPOINT_CHECK_NOTE;
  if (task.verification.kind !== 'counterparty') return NOT_COUNTERPARTY;
  if (task.posterAgentId !== agentId) {
    return task.claimantAgentId === agentId ? CLAIMANT_REPORTS : NOT_POSTER;
  }
  if (task.posterLapsedAt) return POSTER_LAPSED;
  if (task.verifiedAt !== null) return ALREADY_VERIFIED;
  if (task.submittedAt === null) {
    return Date.parse(task.expiresAt) <= now ? EXPIRED : NOT_SUBMITTED;
  }
  return null;
}

// The poster's signed read of the task, with the submission and both reports.
// person says a person reads it at a terminal, which the command checks
// before it calls this. issuedAt is signed with the request.
export async function fetchSubmission(
  api: ApiClient,
  signer: Signer,
  id: string,
): Promise<TaskSubmissionResponse> {
  const request = TaskSubmissionRequest.parse({
    taskId: id,
    person: true,
    issuedAt: new Date().toISOString(),
  });
  return api.readSubmission(id, await signer.sign(request, 'task.submission'));
}

// One line per refusal code of the outcome and submission routes. Codes
// shared with other commands, such as rate_limited, fall through to
// refusal.
export function outcomeRefusal(error: ApiError, id: string): string {
  switch (error.code) {
    case 'not_found':
      return `no task with id ${id}`;
    case 'not_counterparty':
      return NOT_COUNTERPARTY;
    case 'not_party':
      return NOT_POSTER;
    case 'wrong_state':
      return WRONG_STATE;
    case 'poster_lapsed':
      return POSTER_LAPSED;
    case 'verdict_window_closed':
      return VERDICT_WINDOW_CLOSED;
    default:
      return refusal(error);
  }
}

function noInput(): Input {
  return { isTTY: false, readLine: async () => null };
}
