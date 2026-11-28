// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Options } from 'tsup';

// The version is read here at build time and injected as __VERSION__, so the
// bundle never embeds package.json.
//
// Four entries. index is the bin. lib is the importable API ("." in the package
// exports), mastra is the Mastra adapter ("./mastra") and openclaw is the
// OpenClaw plugin entry ("./openclaw"). Without splitting each is one
// self-contained file. The banner lands on all four, which is harmless for the
// modules since Node skips a leading #! line in a module. Their types are in
// types/lib.d.ts, types/mastra.d.ts and types/openclaw.d.ts.
//
// Every package is bundled, so the published package has no runtime
// dependencies and only node builtins stay imports. bundle.test.ts checks both.
const pkg = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { version: string };

export const options: Options = {
  entry: {
    index: 'src/index.ts',
    lib: 'src/lib.ts',
    mastra: 'src/mastra.ts',
    openclaw: 'src/openclaw.ts',
  },
  outDir: 'dist',
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  splitting: false,
  clean: true,
  noExternal: [/.*/],
  banner: { js: '#!/usr/bin/env node' },
  define: {
    __VERSION__: JSON.stringify(pkg.version),
  },
  // yaml's build for Node is CommonJS and requires process at load, which
  // an ES module bundle cannot do. Its other build, plain ES modules with
  // the same parser and no Node built-ins, is bundled in its place. The path
  // is read from this file, so a build started at the repo root finds it.
  esbuildOptions(options) {
    options.alias = {
      ...options.alias,
      yaml: fileURLToPath(
        new URL('./node_modules/yaml/browser/index.js', import.meta.url),
      ),
    };
  },
};

export default defineConfig(options);
