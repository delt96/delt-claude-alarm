import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { system } from '../src/shared/language.js';

// Everything a test process and its children put in the temp folder goes under
// one root, removed at exit. The first process owns the root: the test runner
// loads this file too, so the root also goes when a test process is killed.
if (!process.env.CLAUDE_ALARM_TEST_TEMP) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-test-'));
  process.env.CLAUDE_ALARM_TEST_TEMP = root;
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = root;
  process.on('exit', () => {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // A child that is still ending can hold a file; that must not fail the run.
    }
  });
}

// src/shared/constants.ts resolves ~/.claude-alarm at import time. The real
// directory can hold a live Telegram bot config and user uploads that
// HubServer.start() deletes, so every test process must get a throwaway home.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-alarm-test-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
// A set CODEX_HOME would lead past the throwaway home to the real Codex folder.
delete process.env.CODEX_HOME;
// An AI task of a routine can run these tests, and this would keep every channel server they start off its hub.
delete process.env.CLAUDE_ALARM_FLOW_JOB;

// Hub tests must never start the real agy: it spends Gemini quota.
process.env.CLAUDE_ALARM_AGY_COMMAND = path.join(home, 'no-agy.exe');

// The PC's own locale would decide the language of every text the tests read.
system.locale = () => 'en-US';
