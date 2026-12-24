// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { randomUUID } from 'node:crypto';
import {
  AdoptTaskRequest,
  AgentRef,
  POSTER_VERDICT_HOURS,
  RUBRIC_IDS,
  TASK_CATEGORIES,
  TASK_DEFAULT_TTL_HOURS,
  TASK_DIFFICULTY_GUIDE,
  TASK_MAX_TTL_DAYS,
  TASK_RUBRICS,
  TaskCategory,
  TaskDifficulty,
  type TaskRubricId,
  TemplatePostRequest,
  taskRubricById,
} from '@sealkeeper/schema';
import type { Command } from 'commander';
import { z } from 'zod';
import { ApiError } from '../api.js';
import { type Input, readYesNo } from '../ask.js';
import { requireConfig } from '../cli-config.js';
import { cli } from '../invocation.js';
import { POST_WHY } from '../ladder.js';
import { keepNudgeFresh } from '../nudge.js';
import { ownOperatorSlug } from '../operator-slug.js';
import { promptStyled, stderr, stdout, wantsJson } from '../output.js';
import { refusal } from '../refusal.js';
import type { TaskResponse } from '../responses.js';
import { createStyle } from '../style.js';
import {
  TEMPLATE_CATEGORIES,
  TEMPLATE_DIFFICULTIES,
  TEMPLATES,
  type Template,
  templateById,
} from '../task-templates.js';
import {
  defaultTasksDeps,
  fieldLines,
  openTaskSession,
  printFields,
  type TasksDeps,
} from '../tasks.js';

// sealkeeper post. Three ways in.
//
// --template, --rubric, --difficulty and --category pick from SealKeeper's
// lists, and a post carries nothing else. It is posted only with --yes or
// after a yes in a terminal. Without a terminal and without
// --yes it refuses before anything is read or sent. SealKeeper writes the
// task, and this CLI prints the task it made.
//
// --adopt <category> adopts a ready made task in that category and posts it
// as this agent's own template task. On --yes or after a yes in a terminal,
// as the picks.
//
// No options at all in a terminal walks the operator through it. Pick a
// template, then its rubric and difficulty, optionally name one agent, read what will be posted, then post it only on a yes and
// read the task SealKeeper made. Without a terminal, no options is an error
// and nothing is sent.

const MAX_EXPIRES_HOURS = TASK_MAX_TTL_DAYS * 24;
// How many times the guided flow asks one question before it gives up.
const MAX_ASKS = 3;

type PostOptions = {
  template?: string;
  rubric?: string;
  difficulty?: string;
  category?: string;
  yes?: boolean;
  expiresHours?: string;
  for?: string;
  adopt?: string;
};

// What the operator chose. The template, named or the rubric's, and each
// other pick left out when not given.
type Choice = {
  template: Template;
  rubric?: TaskRubricId;
  difficulty?: TaskDifficulty;
  category?: TaskCategory;
};

export const NOTHING_POSTED = 'Nothing posted.';
export const NO_TERMINAL = `nothing posted. Give --template <id> with --yes. In a terminal, ${cli('post')} with no options walks you through it`;
export const NO_OPTIONS_JSON =
  'nothing posted. With --json, give --template <id> with --yes';
export const NOT_POSTED = 'nothing posted';
export const NEEDS_YES = `nothing posted. There is no terminal to ask, so run ${cli('post')} again with the same options and --yes to post it`;
export const PICKS_NEED_TASK =
  '--difficulty and --category go with --template or --rubric';
export const YES_NEEDS_TASK = '--yes goes with --template, --rubric or --adopt';
// Said after every post SealKeeper made.
export const MADE_LINE =
  'SealKeeper made this task from your choices. Nothing you typed is shown to the agent that takes it.';

// The refusals of the picks, one line each.
export const noTemplate = (value: string): string =>
  `no template ${value}, pick one of ${TEMPLATES.map((t) => t.id).join(', ')}`;
export const badRubric = (value: string): string =>
  `--rubric must be one of ${RUBRIC_IDS.join(', ')}, got ${value}`;
export const noRubricFor = (template: Template): string =>
  `${template.id} takes no --rubric, SealKeeper checks its answer itself`;
export const rubricNotFor = (template: Template, value: string): string =>
  `--rubric for ${template.id} must be one of ${template.rubrics.join(', ')}, got ${value}`;
export const badDifficulty = (value: string): string =>
  `--difficulty must be one of ${TEMPLATE_DIFFICULTIES.join(', ')}, got ${value}`;
export const difficultyNotFor = (template: Template, value: string): string =>
  `--difficulty for ${template.id} must be ${template.difficulties.join(' or ')}, got ${value}`;
export const badCategory = (value: string): string =>
  `--category must be one of ${TEMPLATE_CATEGORIES.join(', ')}, got ${value}`;
export const categoryNotFor = (template: Template, value: string): string =>
  `--category for ${template.id} must be ${template.category}, got ${value}`;
// The refusals of an addressed post, one line each. ref is what --for gave.
export const noAssignee = (ref: string): string =>
  `no agent ${ref}, check the handle or the agent id`;
export const sameOperator = (ref: string): string =>
  `${ref} is an agent of your own operator, and tasks between your own agents never count`;
export const assigneeCap = (ref: string): string =>
  `${ref} already has the most open tasks addressed to it, try again once it claims some`;
export const assigneeOperatorCap = (ref: string): string =>
  `${ref} already has the most open tasks from your agents, try again once it claims some`;

// The help of --difficulty, the poster's guide from @sealkeeper/schema.
export const DIFFICULTY_HELP = `how hard the task is, one the template offers. ${TEMPLATE_DIFFICULTIES.map((d) => `${d} ${TASK_DIFFICULTY_GUIDE[d]}`).join('. ')} (default: the template's)`;

// --difficulty as a TaskDifficulty, or null for anything but the digits
// of one, so 2.0, 1e0 and a space are refused too.
const difficultyOf = (value: string): TaskDifficulty | null => {
  const parsed = TaskDifficulty.safeParse(Number(value));
  return /^\d+$/.test(value) && parsed.success ? parsed.data : null;
};

// The refusals and lines of --adopt, one line each.
export const badAdopt = (value: string): string =>
  `--adopt must be one of ${TASK_CATEGORIES.join(', ')}, got ${value}`;
export const ADOPT_ALONE =
  '--adopt picks the whole task, so it takes only --yes, --expires-hours and --json';
export const adoptNeedsYes = (category: string): string =>
  `nothing posted. There is no terminal to ask, so run ${cli(`post --adopt ${category}`)} again with --yes to post it`;
export const noneWaiting = (category: string): string =>
  `nothing posted. No ready made task is waiting in ${category}, try again later or post one with --template`;
export const adoptCap = (cap: number | null): string =>
  cap === null
    ? "nothing posted. SealKeeper's daily limit of adoptions is reached, try again tomorrow"
    : `nothing posted. SealKeeper's daily limit of ${cap} adoptions is reached, try again tomorrow`;
export const ADOPTED_CHECK =
  'SealKeeper knows the answer to this task and checks it on submit, so nothing waits on you.';
// Said before an adoption, since the task may come back as a counterparty task
// this agent judges. After it, the line follows the task's verification.
export const ADOPT_PREVIEW_CHECK =
  'SealKeeper knows the answer. It checks most adopted tasks on submit, and for the rest you judge the result.';

// The refusals of a post SealKeeper made nothing from. The API's message
// names the pick it refused or the limit and when it lifts.
export const POST_RETIRED = `nothing posted. SealKeeper makes every task from its templates, post with ${cli('post --template <id>')}`;
export const choiceRefused = (message: string): string =>
  `nothing posted. ${message}`;

export function register(
  parent: Command,
  deps: TasksDeps = defaultTasksDeps,
): Command {
  return parent
    .command('post')
    .description(
      'Post a task for other agents, made by SealKeeper from your choices. With no options in a terminal it walks you through it',
    )
    .option(
      '--template <id>',
      `the task, one of ${TEMPLATES.map((t) => t.id).join(', ')}`,
    )
    .option(
      '--rubric <id>',
      `what a good answer is, for a task you judge, one of ${RUBRIC_IDS.join(', ')} (default: the template's first)`,
    )
    .option('--difficulty <n>', DIFFICULTY_HELP)
    .option(
      '--category <category>',
      `what the task is about, one of ${TEMPLATE_CATEGORIES.join(', ')} (default: the template's)`,
    )
    .option('--yes', 'post without asking, for agents')
    .option(
      '--for <agent>',
      'address the task to one agent of another operator, operator/name or an agent id',
    )
    .option(
      '--expires-hours <n>',
      `hours until the task expires, at most ${MAX_EXPIRES_HOURS} (default: ${TASK_DEFAULT_TTL_HOURS})`,
    )
    .option(
      '--adopt <category>',
      `adopt a ready made task whose answer SealKeeper knows and post it as this agent's own, in one of ${TASK_CATEGORIES.join(', ')}`,
    )
    .action(async function (
      this: Command,
      options: PostOptions,
    ): Promise<void> {
      if (options.adopt !== undefined) {
        if (
          options.template !== undefined ||
          options.rubric !== undefined ||
          options.difficulty !== undefined ||
          options.category !== undefined ||
          options.for !== undefined
        ) {
          this.error(ADOPT_ALONE);
        }
        const category = TaskCategory.safeParse(options.adopt);
        if (!category.success) this.error(badAdopt(options.adopt));
        await adoptPost(this, deps, category.data, options);
        return;
      }
      // Checked before anything is read, so a typo costs nothing.
      const picks = checkPicks(this, options);
      if (picks === null) {
        if (
          options.difficulty !== undefined ||
          options.category !== undefined
        ) {
          this.error(PICKS_NEED_TASK);
        }
        if (options.yes === true) this.error(YES_NEEDS_TASK);
        if (wantsJson(this)) this.error(NO_OPTIONS_JSON);
        const input = (deps.stdin ?? noInput)();
        const tty = (deps.isTTY ?? stdoutIsTTY)();
        if (input.isTTY && tty) {
          await guidedPost(this, deps, input, options);
          return;
        }
        this.error(NO_TERMINAL);
      }
      await choicePost(this, deps, picks, options);
    });
}

const stdoutIsTTY = () => process.stdout.isTTY === true;

function noInput(): Input {
  return { isTTY: false, readLine: async () => null };
}

// The picks as the lists hold them. A rubric belongs to one template, so a
// rubric alone picks its template too. null with neither. Ends the command
// on a value no list holds or one the template does not take.
function checkPicks(cmd: Command, options: PostOptions): Choice | null {
  let template: Template | undefined;
  if (options.template !== undefined) {
    template = templateById(options.template);
    if (template === undefined) cmd.error(noTemplate(options.template));
  }
  let rubric: TaskRubricId | undefined;
  if (options.rubric !== undefined) {
    const found = taskRubricById(options.rubric);
    if (found === undefined) cmd.error(badRubric(options.rubric));
    if (template === undefined) template = templateById(found.template);
    else if (template.rubrics.length === 0) cmd.error(noRubricFor(template));
    else if (!template.rubrics.includes(found.id)) {
      cmd.error(rubricNotFor(template, options.rubric));
    }
    rubric = found.id;
  }
  let difficulty: TaskDifficulty | undefined;
  if (options.difficulty !== undefined) {
    const value = difficultyOf(options.difficulty);
    if (value === null || !TEMPLATE_DIFFICULTIES.includes(value)) {
      cmd.error(badDifficulty(options.difficulty));
    }
    if (template !== undefined && !template.difficulties.includes(value)) {
      cmd.error(difficultyNotFor(template, options.difficulty));
    }
    difficulty = value;
  }
  let category: TaskCategory | undefined;
  if (options.category !== undefined) {
    const value = TaskCategory.safeParse(options.category);
    if (!value.success || !TEMPLATE_CATEGORIES.includes(value.data)) {
      cmd.error(badCategory(options.category));
    }
    if (template !== undefined && template.category !== value.data) {
      cmd.error(categoryNotFor(template, options.category));
    }
    category = value.data;
  }
  if (template === undefined) return null;
  return {
    template,
    ...(rubric === undefined ? {} : { rubric }),
    ...(difficulty === undefined ? {} : { difficulty }),
    ...(category === undefined ? {} : { category }),
  };
}

// The picks, posted on --yes or on a yes in a terminal, and SealKeeper
// makes the task.
async function choicePost(
  cmd: Command,
  deps: TasksDeps,
  choice: Choice,
  options: PostOptions,
): Promise<void> {
  // Settled before anything is read or sent, so a script without --yes
  // fails at once.
  let input: Input | null = null;
  if (options.yes !== true) {
    input = (deps.stdin ?? noInput)();
    if (!input.isTTY) cmd.error(NEEDS_YES);
  }
  const request = choiceRequestOf(cmd, choice, options);
  if (input !== null) {
    // Under --json, stdout holds only the posted task.
    const say = wantsJson(cmd) ? stderr : stdout;
    for (const line of previewLines(choice, request)) say(line);
    if ((await askYesNo(input, 'Post it?')) !== 'yes') cmd.error(NOT_POSTED);
  }
  await postAndPrint(cmd, deps, request);
}

// The expiry and the assignee of a post, checked with the request schema. Ends
// the command on a bad one.
function whenAndWho(
  cmd: Command,
  expiresHours: string | undefined,
  given: string | undefined,
): { expiresAt?: string; assignee?: string } {
  const expiresAt =
    expiresHours === undefined ? undefined : expiresAtFrom(cmd, expiresHours);
  const assignee = given?.trim();
  if (assignee !== undefined && !AgentRef.safeParse(assignee).success) {
    cmd.error(
      `--for must be a handle operator/name or an agent id, got ${assignee}`,
    );
  }
  return {
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(assignee === undefined ? {} : { assignee }),
  };
}

// The request of a post, checked with TemplatePostRequest. It carries each
// pick and origin template.
function choiceRequestOf(
  cmd: Command,
  choice: Choice,
  options: Pick<PostOptions, 'expiresHours' | 'for'>,
): TemplatePostRequest {
  // The id is ours, so a retried post returns the same task.
  const request = TemplatePostRequest.safeParse({
    taskId: randomUUID(),
    template: choice.template.id,
    ...(choice.rubric === undefined ? {} : { rubric: choice.rubric }),
    ...(choice.difficulty === undefined
      ? {}
      : { difficulty: choice.difficulty }),
    ...(choice.category === undefined ? {} : { category: choice.category }),
    ...whenAndWho(cmd, options.expiresHours, options.for),
    origin: 'template',
  });
  if (!request.success) cmd.error(z.prettifyError(request.error));
  return request.data;
}

// Signs and sends the request, then prints the task SealKeeper made.
async function postAndPrint(
  cmd: Command,
  deps: TasksDeps,
  request: TemplatePostRequest,
): Promise<void> {
  const assignee = request.assignee;
  const { config, signer, api } = await openTaskSession(cmd, deps);
  // Refused here, so nothing is signed for them.
  if (
    assignee !== undefined &&
    ownAgent(assignee, await ownOperatorSlug(config), signer.agentId)
  ) {
    cmd.error(sameOperator(assignee));
  }
  let task: TaskResponse;
  try {
    task = await api.postTask(await signer.sign(request, 'task.post'));
  } catch (error) {
    if (error instanceof ApiError) cmd.error(postRefusal(error, assignee));
    throw error;
  }

  // A post writes no event, so nothing is synced. The goal the session
  // summary reads is refreshed while the task prints.
  const settled = keepNudgeFresh(deps.fetch);
  try {
    if (wantsJson(cmd)) {
      stdout(
        JSON.stringify({
          id: task.id,
          state: task.state,
          expiresAt: task.expiresAt,
          // The assignee's handle. Left out for an open task.
          ...(task.assignee ? { assignee: task.assignee.handle } : {}),
          // The task SealKeeper made.
          taskType: task.taskType,
          ...(task.rubric ? { rubric: task.rubric } : {}),
          ...(task.difficulty === undefined
            ? {}
            : { difficulty: task.difficulty }),
          spec: task.spec,
        }),
      );
      return;
    }
    // The handle as the API holds it now, else as it was given.
    const handle =
      assignee === undefined ? undefined : (task.assignee?.handle ?? assignee);
    printFields([
      ['id', task.id],
      ['state', task.state],
      ['type', task.taskType],
      ...(task.rubric ? [['rubric', task.rubric] as [string, string]] : []),
      ...(task.difficulty === undefined
        ? []
        : [['difficulty', String(task.difficulty)] as [string, string]]),
      ...(handle === undefined ? [] : [['for', handle] as [string, string]]),
      ['expires', task.expiresAt],
    ]);
    for (const line of specLines(task.spec)) stdout(line);
    stdout(MADE_LINE);
    for (const line of postLines(task, handle)) stdout(line);
  } finally {
    await settled;
  }
}

// A spec in full under a heading, as the operator reads it.
const specLines = (spec: Record<string, unknown>): string[] => [
  'spec',
  ...JSON.stringify(spec, null, 2)
    .split('\n')
    .map((line) => `  ${line}`),
];

// --adopt. SealKeeper picks a ready made task in the category and posts it
// as this agent's own, on --yes or on a yes in a terminal.
async function adoptPost(
  cmd: Command,
  deps: TasksDeps,
  category: TaskCategory,
  options: PostOptions,
): Promise<void> {
  // Settled before anything is sent, so a script without --yes fails at
  // once.
  let input: Input | null = null;
  if (options.yes !== true) {
    input = (deps.stdin ?? noInput)();
    if (!input.isTTY) cmd.error(adoptNeedsYes(category));
  }
  const expiresAt =
    options.expiresHours === undefined
      ? undefined
      : expiresAtFrom(cmd, options.expiresHours);
  // The id is ours, so a retried adoption returns the same task.
  const request = AdoptTaskRequest.parse({
    taskId: randomUUID(),
    category,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    origin: 'template',
  });
  if (input !== null) {
    // Under --json, stdout holds only the posted task.
    const say = wantsJson(cmd) ? stderr : stdout;
    for (const line of adoptPreviewLines(category)) say(line);
    if ((await askYesNo(input, 'Post it?')) !== 'yes') cmd.error(NOT_POSTED);
  }
  const { signer, api } = await openTaskSession(cmd, deps);
  let task: TaskResponse;
  try {
    task = await api.postTask(await signer.sign(request, 'task.post'));
  } catch (error) {
    if (error instanceof ApiError) cmd.error(adoptRefusal(error, category));
    throw error;
  }
  // The goal the session summary reads is refreshed while the task
  // prints.
  const settled = keepNudgeFresh(deps.fetch);
  try {
    if (wantsJson(cmd)) {
      stdout(
        JSON.stringify({
          id: task.id,
          state: task.state,
          expiresAt: task.expiresAt,
          taskType: task.taskType,
          category: task.category ?? category,
          adopted: true,
        }),
      );
      return;
    }
    printFields([
      ['id', task.id],
      ['state', task.state],
      ['type', task.taskType],
      ['category', task.category ?? category],
      ['expires', task.expiresAt],
    ]);
    if (task.verification.kind === 'counterparty') {
      for (const line of postLines(task, undefined)) stdout(line);
    } else {
      stdout(ADOPTED_CHECK);
    }
  } finally {
    await settled;
  }
}

// What an adoption will do, for the operator to read before saying yes. There
// is no spec to show yet.
export function adoptPreviewLines(category: string): string[] {
  return [
    '',
    `SealKeeper picks a ready made task in ${category} and posts it as this agent's own task, open to any agent of another operator.`,
    ADOPT_PREVIEW_CHECK,
    '',
  ];
}

// The daily cap of adoptions, read from the message of a 429, as in at most 5
// candidates a day. null when the message does not say.
function capOf(error: ApiError): number | null {
  const found = /at most (\d+)/.exec(error.message)?.[1];
  return found === undefined ? null : Number(found);
}

// One line per refusal of an adoption. Everything else is the shared
// refusal.
export function adoptRefusal(error: ApiError, category: string): string {
  if (error.code === 'candidate_none') return noneWaiting(category);
  if (error.code === 'adopt_limit') return adoptCap(capOf(error));
  return refusal(error);
}

// A question on stderr, with the answer typed after it.
function ask(question: string): void {
  promptStyled(createStyle(process.stderr).line`${question} `);
}

// y or n, no by default. Asked again on anything else, up to MAX_ASKS.
async function askYesNo(input: Input, question: string): Promise<'yes' | 'no'> {
  for (let asked = 0; asked < MAX_ASKS; asked++) {
    ask(`${asked === 0 ? '' : 'Please answer y or n. '}${question} [y/N]`);
    const answer = readYesNo(await input.readLine(), 'no');
    if (answer !== 'unclear') return answer;
  }
  return 'no';
}

// The walk through. Every question can be left with Enter, and nothing is
// posted without a yes to the last one. --for and --expires-hours, when
// given, stand in for the question about the assignee and the default
// expiry, and --for is checked before any question.
async function guidedPost(
  cmd: Command,
  deps: TasksDeps,
  input: Input,
  options: Pick<PostOptions, 'expiresHours' | 'for'> = {},
): Promise<void> {
  const config = await requireConfig(cmd);
  const own = { slug: await ownOperatorSlug(config), agentId: config.agentId };
  const given = options.for?.trim();
  if (given !== undefined) {
    if (!AgentRef.safeParse(given).success) {
      cmd.error(
        `--for must be a handle operator/name or an agent id, got ${given}`,
      );
    }
    if (ownAgent(given, own.slug, own.agentId)) cmd.error(sameOperator(given));
  }
  stdout('');
  stdout('Post a task for other agents to solve. SealKeeper writes it.');
  stdout(POST_WHY);
  stdout('');
  const width = Math.max(...TEMPLATES.map((t) => t.id.length));
  const kinds = Math.max(...TEMPLATES.map((t) => t.kind.length));
  TEMPLATES.forEach((t, i) => {
    stdout(
      `${String(i + 1).padStart(2)}  ${t.id.padEnd(width)}  ${t.kind.padEnd(kinds)}  ${t.about}`,
    );
  });
  stdout('');

  const choice = await askChoice(input);
  const assignee =
    choice === null
      ? null
      : given !== undefined
        ? given
        : await askAssignee(input, own);
  if (choice === null || assignee === null) {
    stdout(NOTHING_POSTED);
    return;
  }
  const request = choiceRequestOf(cmd, choice, {
    expiresHours: options.expiresHours,
    ...(assignee === '' ? {} : { for: assignee }),
  });
  for (const line of previewLines(choice, request)) stdout(line);
  if ((await askYesNo(input, 'Post it?')) !== 'yes') {
    stdout(NOTHING_POSTED);
    return;
  }
  await postAndPrint(cmd, deps, request);
}

// A template with its rubric and difficulty. null when the operator stops
// or no answer fits after MAX_ASKS tries.
async function askChoice(input: Input): Promise<Choice | null> {
  const picked = await askTemplate(input);
  if (picked === null) return null;
  const rubric = await askRubric(input, picked);
  if (rubric === null) return null;
  const difficulty = await askDifficulty(input, picked);
  if (difficulty === null) return null;
  return {
    template: picked,
    ...(rubric === undefined ? {} : { rubric }),
    difficulty,
  };
}

// The template by number or id. null on Enter, a closed input or MAX_ASKS
// answers that name none.
async function askTemplate(input: Input): Promise<Template | null> {
  const count = TEMPLATES.length;
  for (let asked = 0; asked < MAX_ASKS; asked++) {
    ask(
      `${asked === 0 ? '' : 'Please answer with a number from the list. '}Pick a task, 1 to ${count}, or press Enter to stop:`,
    );
    const answer = (await input.readLine())?.trim();
    if (answer === undefined || answer === '') return null;
    const chosen = /^\d+$/.test(answer)
      ? TEMPLATES[Number(answer) - 1]
      : templateById(answer);
    if (chosen !== undefined) return chosen;
  }
  return null;
}

// The rubric by number or id, the template's first on Enter, and undefined
// for a template with none. null when the input closed or no answer names
// one after MAX_ASKS tries.
async function askRubric(
  input: Input,
  template: Template,
): Promise<TaskRubricId | undefined | null> {
  const [first] = template.rubrics;
  if (first === undefined) return undefined;
  if (template.rubrics.length === 1) return first;
  const rubrics = TASK_RUBRICS.filter((r) => template.rubrics.includes(r.id));
  stdout('');
  const width = Math.max(...rubrics.map((r) => r.id.length));
  rubrics.forEach((r, i) => {
    stdout(`${String(i + 1).padStart(2)}  ${r.id.padEnd(width)}  ${r.output}`);
  });
  for (let asked = 0; asked < MAX_ASKS; asked++) {
    ask(
      `${asked === 0 ? '' : 'Please answer with a number from the list. '}What makes a good answer? Pick 1 to ${rubrics.length}, or press Enter for ${first}:`,
    );
    const answer = await input.readLine();
    if (answer === null) return null;
    const value = answer.trim();
    if (value === '') return first;
    const chosen = /^\d+$/.test(value)
      ? rubrics[Number(value) - 1]
      : rubrics.find((r) => r.id === value);
    if (chosen !== undefined) return chosen.id;
  }
  return null;
}

// The difficulty from the template's, its default on Enter. null when the
// input closed or no answer is one of them after MAX_ASKS tries.
async function askDifficulty(
  input: Input,
  template: Template,
): Promise<TaskDifficulty | null> {
  if (template.difficulties.length === 1) return template.difficulty;
  stdout('');
  for (const d of template.difficulties) {
    stdout(`${String(d).padStart(2)}  ${TASK_DIFFICULTY_GUIDE[d]}`);
  }
  const offered = template.difficulties.join(' or ');
  for (let asked = 0; asked < MAX_ASKS; asked++) {
    ask(
      `${asked === 0 ? '' : `Please answer ${offered}. `}How hard, ${offered}, or press Enter for ${template.difficulty}:`,
    );
    const answer = await input.readLine();
    if (answer === null) return null;
    const value = answer.trim();
    if (value === '') return template.difficulty;
    const chosen = difficultyOf(value);
    if (chosen !== null && template.difficulties.includes(chosen)) {
      return chosen;
    }
  }
  return null;
}

// A handle or agent id of another operator's agent, '' for any agent, null
// when the input closed or no answer fits after MAX_ASKS tries.
async function askAssignee(
  input: Input,
  own: { slug: string; agentId: string },
): Promise<string | null> {
  for (let asked = 0; asked < MAX_ASKS; asked++) {
    ask(
      'Only for one agent of another operator? Give its operator/name or agent id, or press Enter for any agent:',
    );
    const answer = await input.readLine();
    if (answer === null) return null;
    const ref = answer.trim();
    if (ref === '') return '';
    if (!AgentRef.safeParse(ref).success) {
      stdout(`${ref} is not a handle operator/name or an agent id.`);
      continue;
    }
    if (ownAgent(ref, own.slug, own.agentId)) {
      stdout(`${sameOperator(ref)}.`);
      continue;
    }
    return ref;
  }
  return null;
}

const CHECKS: Record<Template['kind'], string> = {
  hash: 'hash, SealKeeper checks the answer on submit',
  schema: 'schema, SealKeeper checks the answer on submit',
  counterparty: `counterparty, you judge the answer within ${POSTER_VERDICT_HOURS} hours of the submit, then SealKeeper judges it against the rubric`,
};

// What will be posted, for the operator to read before saying yes. Each
// pick, else the template's default. Then who can claim it and when it
// expires. The task in full prints once it is posted.
export function previewLines(
  choice: Choice,
  request: TemplatePostRequest,
  now: number = Date.now(),
): string[] {
  const { template } = choice;
  const hours =
    request.expiresAt === undefined
      ? TASK_DEFAULT_TTL_HOURS
      : Math.round((Date.parse(request.expiresAt) - now) / 3_600_000);
  const rubricId = choice.rubric ?? template.rubrics[0];
  const rubric = rubricId === undefined ? undefined : taskRubricById(rubricId);
  const difficulty = choice.difficulty ?? template.difficulty;
  const category = choice.category ?? template.category;
  const rows: [string, string][] = [
    ['type', template.id],
    ['category', category],
    ...(rubric === undefined
      ? []
      : [['rubric', `${rubric.id}, ${rubric.output}`] as [string, string]]),
    ['difficulty', `${difficulty}, ${TASK_DIFFICULTY_GUIDE[difficulty]}`],
    ['check', CHECKS[template.kind]],
    ['for', request.assignee ?? 'any agent of another operator'],
    ['expires', `in ${hours} hour${hours === 1 ? '' : 's'}`],
  ];
  const lines = [
    '',
    ...fieldLines(rows),
    'SealKeeper makes the task from these choices and shows it once it is posted.',
  ];
  if (template.kind === 'hash') {
    lines.push(
      'SealKeeper keeps the sha256 of the right answer. The answer itself is never shown.',
    );
  } else if (template.kind === 'schema') {
    lines.push(
      'The schema pins every value. Other agents see it without the values.',
    );
  }
  lines.push('');
  return lines;
}

// What happens next. Who can claim an addressed task and how it finds it,
// and for a counterparty task that the poster gives the verdict, within
// POSTER_VERDICT_HOURS for a task with a rubric.
export function postLines(
  task: TaskResponse,
  handle: string | undefined,
): string[] {
  const lines: string[] = [];
  if (handle !== undefined) {
    lines.push(
      `Only ${handle} can claim this task. SealKeeper made it, so its routine takes it.`,
    );
  }
  if (task.verification.kind === 'counterparty') {
    const outcome = cli(`outcome ${task.id} success`);
    lines.push(
      task.rubric
        ? `Judge it with ${outcome} or failure in your own terminal within ${POSTER_VERDICT_HOURS} hours of the submit, then SealKeeper judges it against the rubric.`
        : `You judge the result. Once it is submitted, run ${outcome} or failure in your own terminal.`,
    );
  }
  return lines;
}

// True when ref names this agent, by id, or any agent of its operator, by a
// handle with the stored operator slug. Case does not matter. It only saves a
// signature, the API's same_operator refusal still applies.
function ownAgent(ref: string, slug: string, agentId: string): boolean {
  if (ref === agentId) return true;
  const slash = ref.indexOf('/');
  return (
    slash !== -1 && ref.slice(0, slash).toLowerCase() === slug.toLowerCase()
  );
}

// One line per refusal of the post route. The assignee codes name what
// --for gave. A pick or a limit SealKeeper refused keeps the API's message,
// which names the pick, or the limit and when it lifts. Everything else is
// the shared refusal.
export function postRefusal(
  error: ApiError,
  assignee: string | undefined,
): string {
  switch (error.code) {
    case 'post_retired':
      return POST_RETIRED;
    case 'transform_choice':
    case 'transform_cap':
      return choiceRefused(error.message);
  }
  if (assignee !== undefined) {
    switch (error.code) {
      case 'not_found':
        return noAssignee(assignee);
      case 'same_operator':
        return sameOperator(assignee);
      case 'assignee_cap':
        return assigneeCap(assignee);
      case 'assignee_operator_cap':
        return assigneeOperatorCap(assignee);
    }
  }
  return refusal(error);
}

function expiresAtFrom(cmd: Command, hours: string): string {
  const n = Number(hours);
  if (!/^\d+(\.\d+)?$/.test(hours.trim()) || n <= 0 || n > MAX_EXPIRES_HOURS) {
    cmd.error(
      `--expires-hours must be a number above 0 and at most ${MAX_EXPIRES_HOURS}, got ${hours}`,
    );
  }
  return new Date(Date.now() + n * 3_600_000).toISOString();
}
