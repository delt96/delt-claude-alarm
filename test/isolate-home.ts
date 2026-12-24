import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { system } from '../src/shared/language.js';

// src/shared/constants.ts resolves ~/.claude-alarm at import time. The real
// directory can hold a live Telegram bot config and user uploads that
// HubServer.start() deletes, so every test process must get a throwaway home.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-alarm-test-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
// A set CODEX_HOME would lead past the throwaway home to the real Codex folder.
delete process.env.CODEX_HOME;

// Hub tests must never start the real agy: it spends Gemini quota.
process.env.CLAUDE_ALARM_AGY_COMMAND = path.join(home, 'no-agy.exe');

// The PC's own locale would decide the language of every text the tests read.
system.locale = () => 'en-US';
