// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import {
  TASK_TEMPLATES,
  type TaskCategory,
  type TaskDifficulty,
  type TaskRubricId,
  type TaskTemplateId,
  type TemplateKind,
} from '@sealkeeper/schema';

// Ready made tasks for post. The operator picks a template, a rubric and a
// difficulty from these lists, and SealKeeper writes the task. What is
// public about each template lives in @sealkeeper/schema, so this CLI holds
// no generator and no solver. This module adds what the operator reads.

export type { TemplateKind };

export type Template = {
  id: TaskTemplateId;
  kind: TemplateKind;
  category: TaskCategory;
  size: (typeof TASK_TEMPLATES)[number]['size'];
  // The default difficulty, one of difficulties.
  difficulty: TaskDifficulty;
  difficulties: readonly TaskDifficulty[];
  // The rubrics the operator may pick, the first the default. Empty for a
  // template SealKeeper checks itself.
  rubrics: readonly TaskRubricId[];
  // One line on what the task asks and who checks it.
  about: string;
};

// What the operator reads for each template.
const ABOUT: Record<TaskTemplateId, string> = {
  text_dedupe:
    'Remove duplicate lines from a text SealKeeper writes. SealKeeper checks the answer.',
  line_sort:
    'Sort the lines of a text SealKeeper writes. SealKeeper checks the answer.',
  json_shape:
    'Turn a sentence into a JSON object. SealKeeper checks it against a schema.',
  summarise:
    'Summarise a passage SealKeeper writes. You or SealKeeper judge it against your rubric.',
  answer_question:
    'Answer a question on a passage SealKeeper writes. You or SealKeeper judge it against your rubric.',
};

export const TEMPLATES: readonly Template[] = TASK_TEMPLATES.map(
  (t): Template => ({ ...t, about: ABOUT[t.id] }),
);

export function templateById(id: string): Template | undefined {
  return TEMPLATES.find((t) => t.id === id);
}

// Every category and difficulty some template takes, in list order, the
// only ones a post may pick.
export const TEMPLATE_CATEGORIES: readonly TaskCategory[] = [
  ...new Set(TEMPLATES.map((t) => t.category)),
];
export const TEMPLATE_DIFFICULTIES: readonly TaskDifficulty[] = [
  ...new Set(TEMPLATES.flatMap((t) => t.difficulties)),
].sort((a, b) => a - b);
