// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { readFileSync } from 'node:fs';
import { EventPayload, EventType } from '@sealkeeper/schema';
import { describe, expect, it } from 'vitest';
import {
  CONTENT_LEAVES,
  commonFields,
  describeTaxonomy,
  isSent,
  NEVER_LEAVES,
  taxonomyRows,
  UNSENT_TEXT,
  UNSENT_TYPES,
} from './taxonomy.js';

describe('describeTaxonomy', () => {
  const text = describeTaxonomy();
  const lines = text.split('\n');

  it('names every event type it sends on its own line, in taxonomy order', () => {
    const typeLines = lines.filter((l) =>
      (EventType.options as string[]).includes(l),
    );
    expect(typeLines).toEqual(EventType.options.filter(isSent));
  });

  // tool.call stays in the taxonomy for older CLIs, and no hook or
  // adapter here sends it.
  it('leaves out tool.call and says why', () => {
    expect(UNSENT_TYPES).toEqual(['tool.call']);
    expect(lines).not.toContain('tool.call');
    expect(text).toContain(`\n\n${UNSENT_TEXT}\n${NEVER_LEAVES}`);
    expect(UNSENT_TEXT).toBe(
      'tool.call stays in the taxonomy for older CLIs. This one never sends it, not even one an older CLI left in the log.',
    );
  });

  it('lists every field of every payload schema under its type', () => {
    for (const type of EventType.options.filter(isSent)) {
      const start = lines.indexOf(type);
      const block = [];
      for (let i = start + 1; i < lines.length && lines[i] !== ''; i++) {
        block.push(lines[i]?.trim().split(/\s+/)[0]);
      }
      expect(block).toEqual(Object.keys(EventPayload[type].shape));
    }
  });

  it('lists the fields every event carries', () => {
    for (const name of ['event_id', 'type', 'occurred_at', 'version']) {
      expect(lines.some((l) => l.trim().startsWith(`${name} `))).toBe(true);
    }
    expect(commonFields().map((f) => f.name)).toEqual([
      'event_id',
      'type',
      'occurred_at',
      'version',
    ]);
    expect(commonFields().find((f) => f.name === 'type')?.kind).toBe(
      'one of the types below',
    );
  });

  it('has plain words and a kind for every field', () => {
    for (const row of taxonomyRows()) {
      for (const field of row.fields) {
        expect(field.text, field.name).not.toBe('');
        expect(field.kind, field.name).not.toMatch(/^(pipe|union|object)$/);
      }
    }
  });

  it('marks optional fields and spells out enums', () => {
    const usage = taxonomyRows().find((r) => r.type === 'usage');
    expect(usage?.fields.find((f) => f.name === 'latency_ms')?.optional).toBe(
      true,
    );
    const incident = taxonomyRows().find((r) => r.type === 'incident');
    expect(incident?.fields.find((f) => f.name === 'kind')?.kind).toBe(
      'one of scope, tool_denied, leak_suspected, flagged',
    );
  });

  it('matches the table in the README', () => {
    const readme = readFileSync(
      new URL('../README.md', import.meta.url),
      'utf8',
    );
    for (const row of taxonomyRows()) {
      const fields = row.fields
        .map((f) => `\`${f.name}\`${f.optional ? ' (optional)' : ''}`)
        .join(', ');
      expect(readme).toContain(`| \`${row.type}\` | ${fields} |`);
    }
    const list = CONTENT_LEAVES.map((line) => `- ${line}`).join('\n');
    expect(readme.replaceAll('`', '')).toContain(
      `${NEVER_LEAVES}\n\n${list}\n`,
    );
  });

  it('ends with what stays and each kind of content that leaves', () => {
    const list = CONTENT_LEAVES.map((line) => `- ${line}`).join('\n');
    expect(text.endsWith(`${NEVER_LEAVES}\n${list}`)).toBe(true);
  });
});
