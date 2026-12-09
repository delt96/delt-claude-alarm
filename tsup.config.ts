import { defineConfig } from 'tsup';

export default defineConfig([
  // Library entry
  {
    entry: {
      'index': 'src/index.ts',
    },
    format: ['esm'],
    target: 'node18',
    platform: 'node',
    dts: true,
    sourcemap: true,
    clean: true,
    splitting: false,
  },
  // CLI + Channel server (executable entries)
  {
    entry: {
      'cli': 'src/cli.ts',
      'channel/server': 'src/channel/server.ts',
      'statusline': 'src/statusline/main.ts',
      'agy/hook': 'src/agy/hook-main.ts',
    },
    format: ['esm'],
    target: 'node18',
    platform: 'node',
    dts: false,
    sourcemap: true,
    splitting: false,
    external: ['zod'],
    banner: {
      js: '#!/usr/bin/env node',
    },
  },
  // Hub server (needs to be runnable standalone for daemon mode)
  {
    entry: {
      'hub/server': 'src/hub/server.ts',
      'codex/main': 'src/codex/main.ts',
    },
    format: ['esm'],
    target: 'node18',
    platform: 'node',
    dts: false,
    sourcemap: true,
    splitting: false,
    banner: {
      js: '#!/usr/bin/env node',
    },
  },
  // Claude Code mod: runs inside Claude Code without Node, built next to its manifest
  {
    entry: { register: 'src/mod/register.ts' },
    outDir: 'mod/hooks',
    format: ['esm'],
    target: 'es2022',
    platform: 'neutral',
    clean: false,
    splitting: false,
    sourcemap: false,
  },
]);
