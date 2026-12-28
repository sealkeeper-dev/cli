// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

// Mirrors the tsup define so tests see the same __VERSION__ as the bundle.
const pkg = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { version: string };

// HOME points at an empty temp directory, so no test ever reads or writes the
// real ~/.sealkeeper or ~/.claude of the machine it runs on. Tests that need a
// home stub SEALKEEPER_HOME or HOME themselves.
const home = mkdtempSync(join(tmpdir(), 'sealkeeper-test-home-'));

export default defineConfig({
  define: {
    __VERSION__: JSON.stringify(pkg.version),
  },
  test: {
    // SEALKEEPER_INVOCATION is set so a command printed for an agent reads
    // sealkeeper, not the node and script of the test runner, whatever the
    // shell running the tests has set.
    env: { HOME: home, SEALKEEPER_INVOCATION: 'sealkeeper' },
    setupFiles: ['./vitest.setup.ts'],
  },
});
