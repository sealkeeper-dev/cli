// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Command } from 'commander';
import type { Styled } from './style.js';

// The characters escaped in text output, all but tab and line feed. The
// Unicode categories control, format, private use, unassigned and lone
// surrogate, the line and paragraph separators, every default ignorable
// character, such as the zero width, tag and variation selector ones and the
// Hangul fillers, and the blank braille pattern. A text or emoji variation
// selector right after a pictograph is kept, since many emoji are written with
// one. Text from the API or from other agents' tasks reaches the terminal,
// where these could move the cursor, rewrite the clipboard (OSC 52), fake a
// link, reorder what a person reads or hide words from them.
const UNSAFE =
  /(?![\t\n])(?!(?<=\p{Extended_Pictographic})[\ufe0e\ufe0f])[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu;

// Each escape is the \uXXXX form of its UTF-16 units, which means the same
// inside a JSON string, so --json output stays valid.
const escaped = (text: string) =>
  Array.from(
    { length: text.length },
    (_, i) => `\\u${text.charCodeAt(i).toString(16).padStart(4, '0')}`,
  ).join('');

export function terminalSafe(text: string): string {
  return text.replace(UNSAFE, escaped);
}

// The characters of UNSAFE that end a line, a carriage return with no line feed
// after it and the line and paragraph separators.
const LINE_ENDS = /\r(?!\n)|[\u2028\u2029]/g;

const dropUnsafe = (text: string) =>
  text.replace(LINE_ENDS, ' ').replace(UNSAFE, '');

// A JSON value with the characters terminalSafe escapes left out of every
// text and key in it, and a space for one that ends a line, so no two words
// join. For an answer handed to a program, which would read an escape as the
// character.
export function withoutUnsafe(value: unknown): unknown {
  if (typeof value === 'string') return dropUnsafe(value);
  if (Array.isArray(value)) return value.map(withoutUnsafe);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [
      dropUnsafe(key),
      withoutUnsafe(v),
    ]),
  );
}

// Where every line written to the terminal is counted while init's
// pinned step list is live, see setup-list.ts. null, the usual, counts
// nothing. Only init sets it, and clears it when it ends.
export type OutputTracker = {
  wrote(text: string, lineFeed: boolean): void;
};

let tracker: OutputTracker | null = null;

export function trackOutput(next: OutputTracker | null): void {
  tracker = next;
}

export function stdout(text: string): void {
  const safe = terminalSafe(text);
  tracker?.wrote(safe, true);
  process.stdout.write(`${safe}\n`);
}

// The library entries run inside someone else's agent, whose stderr is not
// ours to write to. Work started inside quietly, including async work it
// kicks off, drops the warnings stderr would print. The CLI never uses it.
const quiet = new AsyncLocalStorage<true>();

export function quietly<T>(fn: () => T): T {
  return quiet.run(true, fn);
}

// Text for one line of a command's output, a line feed inside it escaped, so
// no value in the line can start a line of its own.
export const oneLine = (text: string) => text.replaceAll('\n', escaped);

export function stdoutLine(text: string): void {
  stdout(oneLine(text));
}

export function stderr(text: string): void {
  if (quiet.getStore()) return;
  const safe = terminalSafe(text);
  tracker?.wrote(safe, true);
  process.stderr.write(`${safe}\n`);
}

// A line built by style.ts, written as it is. Every part of it went
// through terminalSafe when it was built, so the only escape codes left are
// the colours style.ts added. Styled can only be made by style.ts, so raw
// text from the API cannot reach here. Only init uses these.
export function stdoutStyled(line: Styled): void {
  tracker?.wrote(line.text, true);
  process.stdout.write(`${line.text}\n`);
}

export function stderrStyled(line: Styled): void {
  if (quiet.getStore()) return;
  tracker?.wrote(line.text, true);
  process.stderr.write(`${line.text}\n`);
}

// A question on stderr, with no line feed so the answer is typed after it.
export function promptStyled(question: Styled): void {
  tracker?.wrote(question.text, false);
  process.stderr.write(question.text);
}

// --json is declared on the root program and on every leaf command, so it
// works before or after the command name. Any command reads it through its
// own options merged with those of its ancestors.
// The --json flag, which program.ts adds to every leaf command, and a
// command with subcommands that prints something itself adds on its own.
export const JSON_FLAG = '--json';
export const JSON_HELP =
  'print machine readable JSON where a command supports it';

export function wantsJson(command: Command): boolean {
  return command.optsWithGlobals().json === true;
}
