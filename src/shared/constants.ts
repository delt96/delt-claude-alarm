import path from 'node:path';
import os from 'node:os';
import { WORKFLOWS_FEATURE } from './workflows.js';

export const DEFAULT_HUB_HOST = '127.0.0.1';
export const DEFAULT_HUB_PORT = 7900;

export const CONFIG_DIR = path.join(os.homedir(), '.claude-alarm');
export const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
export const CONTROL_DIR = path.join(CONFIG_DIR, 'control');
export const PID_FILE = path.join(CONFIG_DIR, 'hub.pid');
export const LOG_FILE = path.join(CONFIG_DIR, 'hub.log');
export const UPLOADS_DIR = path.join(CONFIG_DIR, 'uploads');
export const CODEX_PID_FILE = path.join(CONFIG_DIR, 'codex.pid');
export const CODEX_LOG_FILE = path.join(CONFIG_DIR, 'codex.log');
export const CLAUDE_LIMITS_FILE = path.join(CONFIG_DIR, 'limits-claude.json');
export const STATUSLINE_ORIGINAL_FILE = path.join(CONFIG_DIR, 'statusline-original.json');
export const MOD_SETTINGS_BACKUP_FILE = path.join(CONFIG_DIR, 'settings-before-mod.json');
export const FLOW_DIR = path.join(CONFIG_DIR, 'flows');

export const WS_PATH_CHANNEL = '/ws/channel';
export const WS_PATH_DASHBOARD = '/ws/dashboard';
export const WS_PATH_CODEX = '/ws/codex';

export const HUB_FEATURES: readonly string[] = ['questions', 'context_tokens', 'session_control', WORKFLOWS_FEATURE, 'terminal_answers'];
// Sent only to local dashboard sockets while Flow is on, never to channels, so it stays out of HUB_FEATURES.
export const FLOW_FEATURE = 'flow';
// Goes with FLOW_FEATURE. A hub that was not restarted after an update serves the new pages without it:
// its lists have no cards, and it refuses a chat answer that names its visit.
export const FLOW_CARDS_FEATURE = 'flow_cards';
// Sent together with FLOW_CARDS_FEATURE. A hub of 1.24.0 that was not restarted has no address for questions.
export const FLOW_QUESTIONS_FEATURE = 'flow_questions';
// Sent together with FLOW_CARDS_FEATURE. A hub without it has no address for photos.
export const FLOW_PHOTOS_FEATURE = 'flow_photos';
// Sent only to dashboard sockets that may use /api/settings, so it stays out of HUB_FEATURES too.
export const FEATURE_SETTINGS = 'feature_settings';

export const CHANNEL_SERVER_NAME = 'claude-alarm';
export const CHANNEL_SERVER_VERSION = '0.1.0';

export const AGY_NO_MESSAGES = "agy sessions can't take messages yet — answer in the agy terminal";
