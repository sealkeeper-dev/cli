// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  promptStyled,
  quietly,
  stderr,
  stderrStyled,
  stdout,
  stdoutLine,
  stdoutStyled,
  terminalSafe,
} from './output.js';
import { createStyle } from './style.js';

const ESC = String.fromCharCode(27);

describe('terminalSafe', () => {
  it('escapes terminal controls and bidi overrides, keeping tab and line feed', () => {
    expect(terminalSafe('a\tb\nc')).toBe('a\tb\nc');
    expect(terminalSafe('\u001b]52;c;aGk=\u0007')).toBe(
      '\\u001b]52;c;aGk=\\u0007',
    );
    expect(terminalSafe('x\u009by\r\u007f')).toBe('x\\u009by\\u000d\\u007f');
    expect(terminalSafe('abc‮def')).toBe('abc\\u202edef');
  });

  it.each([
    ['a zero width space', '\u200b', '\\u200b'],
    ['a left to right mark', '\u200e', '\\u200e'],
    ['a line separator', '\u2028', '\\u2028'],
    ['a byte order mark', '\ufeff', '\\ufeff'],
    ['a tag character', '\u{e0041}', '\\udb40\\udc41'],
    ['a supplementary variation selector', '\u{e0100}', '\\udb40\\udd00'],
    ['a variation selector', '\ufe00', '\\ufe00'],
    ['an emoji variation selector after a letter', '\ufe0f', '\\ufe0f'],
    ['a Hangul initial filler', '\u115f', '\\u115f'],
    ['a Hangul vowel filler', '\u1160', '\\u1160'],
    ['a Hangul filler', '\u3164', '\\u3164'],
    ['a half width Hangul filler', '\uffa0', '\\uffa0'],
    ['a grapheme joiner', '\u034f', '\\u034f'],
    ['a Khmer inherent vowel', '\u17b4', '\\u17b4'],
    ['a Mongolian variation selector', '\u180b', '\\u180b'],
    ['the last Mongolian variation selector', '\u180f', '\\u180f'],
    ['a blank braille pattern', '\u2800', '\\u2800'],
  ])('escapes %s, and JSON still reads it back', (_name, char, shown) => {
    expect(terminalSafe(`a${char}b`)).toBe(`a${shown}b`);
    expect(JSON.parse(terminalSafe(JSON.stringify(char)))).toBe(char);
  });

  it('keeps the letters, marks and emoji a reader sees', () => {
    const text = 'Café 東京 שלום ✓ ⭐️ 🦭';
    expect(terminalSafe(text)).toBe(text);
  });

  it('keeps one variation selector after an emoji and escapes the next', () => {
    expect(terminalSafe('⭐\ufe0f\ufe0f')).toBe('⭐\ufe0f\\ufe0f');
  });

  it('keeps JSON valid and meaning the same', () => {
    const value = { message: 'hi\u009b‮\u0007' };
    const json = terminalSafe(JSON.stringify(value));
    expect(JSON.parse(json)).toEqual(value);
  });
});

describe('stdoutLine', () => {
  it('writes one line, a line feed inside it escaped', () => {
    const write = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    try {
      stdoutLine('fail  sums  no\npass  sums');
      expect(write.mock.calls).toEqual([['fail  sums  no\\u000apass  sums\n']]);
    } finally {
      write.mockRestore();
    }
  });
});

describe('styled writers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function capture(stream: NodeJS.WriteStream): { text: string } {
    const seen = { text: '' };
    vi.spyOn(stream, 'write').mockImplementation((chunk) => {
      seen.text += String(chunk);
      return true;
    });
    return seen;
  }

  it('keep the colour codes of a styled line when styling is on', () => {
    const s = createStyle({ isTTY: true }, { env: {} });
    const line = s.line`Signed in as ${s.bold('alice')}`;
    const out = capture(process.stdout);
    const err = capture(process.stderr);
    stdoutStyled(line);
    stderrStyled(line);
    promptStyled(line);
    const expected = `Signed in as ${ESC}[1malice${ESC}[22m`;
    expect(out.text).toBe(`${expected}\n`);
    expect(err.text).toBe(`${expected}\n${expected}`);
  });

  it('write untrusted text inside a styled line escaped, never raw', () => {
    const s = createStyle({ isTTY: true }, { env: {} });
    const login = `x${ESC}]52;c;aGk=\u0007‮`;
    const out = capture(process.stdout);
    stdoutStyled(s.line`Signed in as ${s.bold(login)} ${login}`);
    expect(out.text).toBe(
      `Signed in as ${ESC}[1mx\\u001b]52;c;aGk=\\u0007\\u202e${ESC}[22m x\\u001b]52;c;aGk=\\u0007\\u202e\n`,
    );
  });

  it('write no escape codes at all in plain mode', () => {
    const s = createStyle({ isTTY: false }, { env: {} });
    const out = capture(process.stdout);
    stdoutStyled(s.line`${s.tick()} Signed in as ${s.bold(`x${ESC}[31m`)}`);
    expect(out.text).toBe('✓ Signed in as x\\u001b[31m\n');
    expect(out.text).not.toContain(ESC);
  });

  it('leave the plain writers escaping a styled string passed as text', () => {
    const s = createStyle({ isTTY: true }, { env: {} });
    const out = capture(process.stdout);
    stdout(String(s.bold('x')));
    expect(out.text).toBe('\\u001b[1mx\\u001b[22m\n');
  });
});

describe('quietly', () => {
  it('drops stderr inside the scope, including work it starts, and only there', async () => {
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      let later: Promise<void> = Promise.resolve();
      quietly(() => {
        stderr('now');
        stderrStyled(createStyle({ isTTY: false }, { env: {} }).bold('styled'));
        later = new Promise<void>((resolve) => setTimeout(resolve, 1)).then(
          () => stderr('later'),
        );
      });
      await later;
      expect(write).not.toHaveBeenCalled();
      stderr('outside');
      expect(write).toHaveBeenCalledWith('outside\n');
    } finally {
      write.mockRestore();
    }
  });
});
