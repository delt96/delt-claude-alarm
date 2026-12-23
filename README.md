# claude-alarm

> Multi-session monitoring dashboard for Claude Code via MCP Channels

Monitor and interact with multiple Claude Code sessions from a web dashboard. Get desktop notifications when tasks complete, send messages to Claude, and track session status.

## Architecture

<p align="center">
  <img src="https://raw.githubusercontent.com/delt96/delt-claude-alarm/main/docs/architecture.svg" alt="Architecture" width="800">
</p>

## Features

- **Multi-Session Monitoring** — Real-time session status (idle / working / waiting)
- **Two-way Messaging** — Text + markdown + image exchange with Claude
- **Desktop Notifications** — Windows / macOS / Linux toast alerts
- **Telegram Integration** — Two-way messaging via Telegram bot
- **Webhook Support** — Slack, Discord, or custom webhook endpoints
- **Token Auth** — Auto-generated secure access
- **Dark / Light Mode** — Theme toggle with persistence
- **Permission Relay** — Approve/deny tool calls from dashboard or phone
- **Multi-Machine** — Remote hub access support
- **Codex Sessions** — See and message OpenAI Codex conversations next to Claude sessions
- **agy Sessions** — See Antigravity CLI (`agy`) windows and their Gemini usage next to Claude sessions

## Quick Start

### 1. Install

```bash
npm install -g @delt/claude-alarm
```

### 2. Start the Hub

```bash
claude-alarm hub start
```

### 3. Initialize Project

```bash
cd your-project
claude-alarm init
```

### 4. Run Claude Code

```bash
claude --dangerously-load-development-channels server:claude-alarm
```

### 5. Open Dashboard

Open `http://127.0.0.1:7900` in your browser.

## Message Flow

<p align="center">
  <img src="https://raw.githubusercontent.com/delt96/delt-claude-alarm/main/docs/message-flow.svg" alt="Message Flow" width="700">
</p>

## Dashboard

<p align="center">
  <img src="https://raw.githubusercontent.com/delt96/delt-claude-alarm/main/docs/dashboard-preview.png" alt="Dashboard" width="800">
</p>

Session cards show each Claude session's context size in a chip next to its status, with the change since the last update (for example `312k +4k`; hover for the exact count). The channel server reads it from the session's transcript under `~/.claude/projects` every 30 seconds. The chip's color follows [claude-jev-advisor](https://www.npmjs.com/package/@delt/claude-jev-advisor)'s levels: gray below its `minTokens` (250k by default), green from there, yellow with `/compact` or `/clear` when the advisor suggests one, and red with the share left once the context is within its `redRemainingPct` (20% by default) of auto-compact. Red needs the claude-alarm mod (`claude-alarm mod install`), which reports Claude Code's auto-compact threshold; sessions started before the mod was installed or updated show no red. Links in session messages open in a new tab and show their title, or the decoded address for a bare URL.

### Settings

Click **⚙** in the header to open the settings screen; click it again, or **← Dashboard**, to go back. It has three menus: **Features**, **Webhook** (see [Webhooks](#webhooks)) and **Telegram** (see [Telegram Bot](#telegram-bot)). Webhook and Telegram have a **Save** button. The switches in Features save to `~/.claude-alarm/config.json` (agy's own files for Gemini) and take effect at once, without restarting the hub:

- **Codex (GPT)**: starts or stops the hub's Codex adapter, which puts Codex conversations on the dashboard (see [Codex Sessions](#codex-sessions)).
- **Gemini (agy)**: adds claude-alarm to agy's settings or takes it out again (see [agy Sessions](#agy-sessions-antigravity-cli)). Restart open agy windows afterwards.
- **Flow**: adds a **Flow** button to the header, for running multi-step work (design, plan, implement, review) with Claude, Codex and Gemini. The button shows in a dashboard opened on the hub PC at `localhost` or `127.0.0.1`, not in one opened at the hub's own network address, from another PC or this one. A dashboard opened through a tunnel or proxy running on the hub PC does show it. Flow can't be turned off while a run is in progress. A run that waits for your input is kept and comes back when you turn Flow on again. While Flow is on, four more settings show:
  - **Models in Flow**: whether flows may use GPT and Gemini. Claude is always available. A flow that uses a model you turned off, or one that is not installed on this PC, does not start, and says why; the built-in flows use GPT.
  - **Pause before the limit**: for each AI, the 5-hour usage at which Flow stops calling its models (Claude 80%, GPT 80% and Gemini 85% to begin with; a week used to 100% also stops them, and a Gemini chat step stops once less than 30% of its week is left, whatever these say). On the Flow page, the stopped step can continue by itself after the limit resets, or you can go on at once with another model (**다른 모델로**), past the limit (**한도 무시하고**) or, for a review step, without that review (**이번 검토 건너뛰기**).
  - **Repositories**: the git repositories flows can work in. Enter the full path of a folder and click **Add**. If the folder is not a repository itself, the ones up to two levels inside it are listed, so you can pick several and add them at once. **Remove** only takes it off this list; a repository used by an unfinished run stays until that run ends.
  - **Allow implementation (full access)**: see below.

The line under Codex, Gemini and Models in Flow also shows whether you are signed in, and problems such as Codex not being found on this PC. On the Flow page, open any flow under **흐름 편집** and pick each step's models from the ones this PC can use; a changed built-in flow is saved under a new name. A review step can follow the design or the plan, not only the implementation: it reads that document with up to four reviewers, and either hands its findings to the next step or sends the work back to be redone. To use a model that is not in the list, add it to `flow.combos` in `config.json`. Document folders for Flow are still set in the `flow` section of `config.json`.

**Full access is off by default.** With it on, the AI that implements a step runs commands without asking and can change files outside the worktree made for the run, so the dashboard asks you to confirm. While it is off, flows with an implementation step, including all three built-in ones, do not start. Turning it off applies from the next AI call; a call already running is not cut off. If `config.json` already had a `flow` section without `allowFullAccessImplement`, full access counts as on, and the switch shows it.

**Features shows only in a dashboard opened on the hub PC itself**, at `http://localhost:7900` or `http://127.0.0.1:7900`. From another PC, or through a tunnel or proxy, the menu is hidden and the hub refuses the changes; Webhook and Telegram are still there. If `hub.host` is a specific address such as a Tailscale IP, the hub does not answer on `localhost`, so Features can't be opened. Use `claude-alarm codex enable` / `disable` (then restart the hub) and `claude-alarm agy install` / `uninstall` instead. Flow is not available on such a hub; it needs `hub.host` to be `127.0.0.1` or `0.0.0.0`. If `hub.host` is `::1` or `::`, Flow works too, and Features also opens at `http://[::1]:7900`.

If `config.json` can't be read (for example after a typo while editing it), the settings screen shows the reason and saves nothing to it until you fix the file. `claude-alarm hub start` and `claude-alarm token` stop with the same reason and leave the file as it is.

### Usage limits

A Usage card above the notifications shows how much of the 5-hour and weekly limits Claude, Codex and Gemini have used, with a bar and the reset time for each (on phones, a short line under the header).

- **Claude**: run `claude-alarm statusline install` once (needs a global install). Claude Code passes its limits to the status line, which saves them for the hub; the status line itself shows `5h 42% · 7d 18%`. Values refresh when a session on this PC gets a response, and appear only for subscription accounts. An existing status line is left alone unless you pass `--replace`.
- **Codex**: read from the newest session files in `~/.codex/sessions` (or `CODEX_HOME`); nothing to install.
- **Gemini**: read from `agy usage --json` at hub start, when an agy conversation starts or finishes its answer, and at most every 5 minutes while agy keeps calling the model (needs the hooks that [turning on agy](#agy-sessions-antigravity-cli) adds); needs `agy` installed and logged in.
- Values come from files on the PC running the hub. The card's last line says how old each reading is; hover a reset time for the full date.

### Workflows

A Workflows card under Usage lists the Claude Code workflows (multi-agent runs started with the Workflow tool) of connected sessions: running ones first with their current phase, finished/started agents, time so far, the agents running now and output tokens, then the ones that finished in the last 12 hours. A session card shows a `⚙` chip while one of its workflows runs. When a run completes or fails you get a notification like any other (desktop, webhooks, Telegram). A notice requires a 30-second scan to see the run running, so short runs or runs that end during a hub or channel restart may appear under finished runs without a notice. A run you stopped, or one cut off because its session disconnected, shows only on the dashboard.

- The session must run the claude-alarm MCP server (the channel server reads the run's files under `~/.claude/projects` every 30 seconds); the hub must be this version or newer.
- `claude-alarm workflows` prints the same list in the terminal (`--json` for the hub's raw list).
- The target repository after `→` is a guess from the files the agents edited.
- The files read are Claude Code's own private format, not a documented API. After a Claude Code update the card may stay empty or show blank values until claude-alarm catches up.

### /compact and /clear

The conversation header shows **/compact** and **/clear** buttons for a Claude Code session that runs the `alarm-control` mod. A channel message cannot run slash commands, so a small Claude Code mod that claude-alarm ships runs them inside the session.

- Run `claude-alarm mod install` once (needs a global install; `claude-alarm init` offers it). It adds the mod to `CLAUDE_CODE_PLUGIN_DIRS` in `~/.claude/settings.json` next to any other entries, and only sessions started afterwards load it.
- The buttons are greyed out while the session is answering; **/clear** asks for a second press. The result appears in the notifications.
- With [claude-jev-advisor](https://www.npmjs.com/package/@delt/claude-jev-advisor) writing its advice, the suggested button is outlined and the session card shows a dot.
- `claude-alarm mod uninstall` takes it out again; open sessions keep it until they restart.

## CLI Commands

| Command | Description |
|---------|-------------|
| `claude-alarm init` | Setup project and show next steps |
| `claude-alarm hub start [-d]` | Start hub server (`-d` for daemon) |
| `claude-alarm hub stop` | Stop hub daemon |
| `claude-alarm hub status` | Show hub status |
| `claude-alarm token` | Show auth token |
| `claude-alarm token new` | Replace the auth token with a new random one |
| `claude-alarm token set <token>` | Use your own token (16+ characters, no spaces) |
| `claude-alarm test` | Send test notification |
| `claude-alarm codex enable` / `disable` | Start (or stop starting) the Codex adapter with the hub |
| `claude-alarm codex start` / `stop` / `status` | Run the Codex adapter on its own, e.g. when Codex runs on another PC. `start` tells you whether the adapter reached Codex and whether the hub answers at the configured address; `stop` and `status` ask the running adapter itself |
| `claude-alarm codex run --brief <file\|->` | Hand a task to Codex through the shared daemon and print the result as JSON (`--cwd`, `--thread`, `--name`, `--output-schema`, `--effort`, `--model`, `--approval-timeout`, `--timeout`, `--yolo`; `claude-alarm codex run --help` explains each option, the result JSON and the exit codes) |
| `claude-alarm statusline install [--replace]` | Report Claude's 5-hour and weekly usage to the dashboard through Claude Code's status line (`--replace` replaces an existing status line) |
| `claude-alarm statusline uninstall` | Remove it, putting back a status line it replaced |
| `claude-alarm mod install` / `uninstall` | Add (or remove) the Claude Code mod that lets the dashboard run /compact and /clear |
| `claude-alarm agy install` / `uninstall` | Show agy (Antigravity CLI) windows on the dashboard (or take claude-alarm out of agy's settings again) |
| `claude-alarm gemini run --brief <file\|->` | Hand a task to agy headless and print the result as JSON (`--cwd`, `--conversation`, `--output-schema`, ...; `claude-alarm gemini run --help` explains each option, the result JSON and the exit codes) |
| `claude-alarm workflows [--json]` | List running and recently finished Claude Code workflows of connected sessions (`--json` prints the hub's list as JSON) |

## Tools Available to Claude

| Tool | Description |
|------|-------------|
| `notify` | Send a desktop notification (title, message, level) |
| `reply` | Send a message to the dashboard |
| `ask` | Ask the user with buttons; the answer arrives as a channel message |
| `status` | Update session status (idle, working, waiting_input) |

### Questions

A question from `ask` (or from Codex, below) appears as a card in the session's conversation on the dashboard and as a message with a button per option on Telegram.

- One question: click an option, or type your own answer and press **Enter**. Several questions: answer each one, then click **Send**.
- On Telegram, tap an option, or reply to the question message to type your own answer.
- Sending the session a plain message instead closes its open questions.
- A question counts as answered once the session confirms it took the answer; if it could not, the card opens again with the reason.
- `ask` sets the session to **waiting input**; once its last open question is answered, the hub sets it back to **working**.
- After updating claude-alarm, restart the hub (`claude-alarm hub stop`, then `claude-alarm hub start`) so the sessions and the hub run the same version. An older hub cannot show questions; `ask` then tells Claude to ask with `reply` instead.

## Configuration

Config stored at `~/.claude-alarm/config.json`:

```json
{
  "hub": {
    "host": "127.0.0.1",
    "port": 7900,
    "token": "auto-generated-uuid"
  },
  "notifications": {
    "desktop": true,
    "sound": true
  },
  "webhooks": [],
  "telegram": {
    "botToken": "",
    "chatId": "",
    "enabled": false
  }
}
```

### Custom Session Names

```json
{
  "mcpServers": {
    "claude-alarm": {
      "command": "npx",
      "args": ["-y", "@delt/claude-alarm", "serve"],
      "env": {
        "CLAUDE_ALARM_SESSION_NAME": "my-project"
      }
    }
  }
}
```

### Webhooks

Configure via dashboard (⚙ Settings → Webhook) or in config:

```json
{
  "webhooks": [
    {
      "url": "https://hooks.slack.com/services/...",
      "headers": { "Content-Type": "application/json" }
    }
  ]
}
```

### Telegram Bot

Two-way messaging with Claude sessions via Telegram — text and images.

**Setup (guided wizard in dashboard):**

1. Create a bot with [@BotFather](https://t.me/BotFather) on Telegram
2. Open dashboard → ⚙ Settings → Telegram
3. **Step 1:** Paste your Bot Token → Next
4. **Step 2:** Send any message to your bot, then click **Detect Chat ID** → select your chat → Next
5. **Step 3:** Send Test → Save

**Features:**
- Notifications forwarded to Telegram with session labels
- Reply to a notification → routed to the correct session
- Send a new message → auto-delivered if 1 session, or pick from a list
- Send photos from Telegram → downloaded and forwarded to Claude
- Photo captions included as text alongside the image
- Markdown links in session messages arrive as tappable links that show their title

```json
{
  "telegram": {
    "botToken": "123456:ABC-DEF...",
    "chatId": "your-chat-id",
    "enabled": true
  }
}
```

## Codex Sessions

claude-alarm can show OpenAI Codex conversations on the dashboard and in Telegram, next to your Claude sessions.

On the hub PC, open the dashboard and turn on **⚙ Settings → Features → Codex (GPT)**. The hub starts the Codex adapter right away (see [Settings](#settings)). Or use the CLI, which needs a hub restart:

```bash
claude-alarm codex enable
claude-alarm hub stop
claude-alarm hub start
```

`claude-alarm init` also offers this once when it finds `codex` (on `PATH`, or on Windows in the standard install locations below). Your answer is saved, and the switch or `codex enable` / `codex disable` change it later.

- Requires the Codex CLI with its app-server daemon. The Codex adapter runs `codex app-server daemon start` when it starts (with the hub, or with `claude-alarm codex start`), so the daemon comes up after a reboot too; if it stops later, run that command or restart the adapter. On Windows, when `codex` is not on `PATH`, the adapter also looks in the standard install locations (`%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`, then `%APPDATA%\npm\codex.cmd`). Anywhere else, set `"codex": { "command": "C:/path/to/codex.exe" }` in `~/.claude-alarm/config.json`.
- If `codex` cannot be found at all, the hub sends one `Codex not found` notification (desktop and webhooks) and the console keeps printing `Codex daemon connection failed: spawn codex ENOENT`. A terminal opened before Codex was installed still has the old `PATH`, so open a new terminal and restart the hub, or set `codex.command`.
- Every loaded Codex conversation appears as a session with a **Codex** badge. Replies, failures and approval requests are relayed to the dashboard and Telegram.
- Conversations started by `claude-alarm codex run` are the exception: the session that ran it already gets the result, so their replies and failures show only on the dashboard, with no desktop or Telegram notification. Approval requests still reach Telegram. If you message such a conversation from the dashboard or Telegram yourself, the answer to that message is relayed as usual. Both the hub and the Codex adapter need this version; `codex run` from an older version does not mark its conversations.
- Messages you send show up in Codex prefixed with `[claude-alarm · Dashboard]` or `[claude-alarm · Telegram]`. If Codex is idle they start a new task; if it is working they join the current task and Codex reads them after its current step (you get a **Queued** notice). While Codex waits for an approval or for your answer, messages are not delivered; answer that first.
- Images work the same way: paste, drag & drop or 📎 on the dashboard, or send a photo to the Telegram bot (PNG, JPEG, GIF or WebP). The Codex adapter must run on the same PC as the hub to read them.
- Approvals for commands, file changes and MCP tools can be answered from the dashboard or Telegram with the choices Codex offers (for example **Allow once**, **Always allow this command**, **Cancel task**). Whoever answers first wins, in Codex or here; the other buttons close as **Resolved**, which does not say what was chosen. Buttons from before a hub or adapter restart show **Expired**; if Codex is still waiting, a new request appears.
- After updating claude-alarm, reload open dashboard tabs so they pick up the changes.
- Questions Codex asks during a task (app-server 0.160) show as question cards on the dashboard and with buttons on Telegram (see [Questions](#questions)); the answer goes back into that task, or starts a new one if it has ended. Questions Codex asks through `requestUserInput` still have to be answered in Codex; claude-alarm tells you one is waiting.
- A conversation is followed only while Codex is working on it, so a closed Codex window drops off the dashboard about a minute later. If a reply could not be picked up, you get a **Reply not relayed** warning; read it in the Codex window. Conversations created from the dashboard are the exception (below).
- If Codex runs on another PC, run `claude-alarm codex start` there. It reads the hub address and token from that PC's `~/.claude-alarm/config.json` (`hub.host`, `hub.port`, `hub.token`) or from `CLAUDE_ALARM_HUB_HOST`, `CLAUDE_ALARM_HUB_PORT` and `CLAUDE_ALARM_HUB_TOKEN`; the remote-hub answers you give `claude-alarm init` go only into that project's `.mcp.json` and do not apply here. `codex start` says whether it reached Codex and the hub. Keep claude-alarm at the same version on both PCs; an older hub cannot show Codex's choices.
- Only one Codex adapter runs per user. A second one finds the first and stops (`codex start` says `already running`); an adapter the hub starts waits instead and takes over shortly after the other one stops. `claude-alarm codex stop` stops the adapter that is running now. If that was the hub's own adapter, it stays stopped until you turn **Codex (GPT)** off and on in Settings or restart the hub. To turn Codex off for good, turn that switch off, or use `codex disable` and restart the hub. claude-alarm 1.2.0 and earlier tracked the adapter in `~/.claude-alarm/codex.pid`; that file is no longer used, and `codex start` and `codex status` point it out if it names a running process.
- **New Codex conversation from the dashboard**: click **+** in the session list. The Codex part appears only when a Codex adapter is connected to a running Codex daemon. Pick the PC if more than one is connected, type a folder on that PC or pick one of its recent Codex folders, and click **Create**. The new session is selected; send the first instruction from the message box.
- Conversations created this way run with **full access and no approval prompts** (`danger-full-access`, approval policy `never`): Codex can run any command on that PC.
- They stay on the dashboard until you close them with the session's **×** button (tap it, then tap **Close?** again). Closing only lets go of the conversation: it stays in Codex's history and can be continued in Codex. If Codex is still working, the task finishes first and the session drops off about a minute later. When the hub restarts, an adapter started by the hub restarts with it and these conversations drop off about a minute later.

## agy Sessions (Antigravity CLI)

claude-alarm can show Antigravity CLI (`agy`) windows on the dashboard, next to your Claude and Codex sessions.

On the hub PC, open the dashboard and turn on **⚙ Settings → Features → Gemini (agy)** (see [Settings](#settings)). Or use the CLI:

```bash
claude-alarm agy install
```

Then restart open agy windows. Both do the same: they add claude-alarm to three files under `~/.gemini` and keep everything else in them (existing files are first copied to `.bak`; npx copies are refused; a file that is not valid JSON stops the change before anything is written):

- `config/mcp_config.json`: an MCP server `claude-alarm` that runs `node <claude-alarm>/dist/cli.js serve --agent agy`
- `config/hooks.json`: a hook named `claude-alarm` for `SessionStart`, `PreInvocation` and `Stop`
- `antigravity-cli/settings.json`: the permission rule `mcp(claude-alarm/*)`, so agy can call claude-alarm's tools without asking

The paths are absolute, and they include the Node that ran the install (the hub's Node when you use the switch). If claude-alarm or Node moves (for example npm reinstalls it elsewhere, or a different Node version manager path), run `claude-alarm agy install` again, or restart the hub and turn the switch off and on. If the claude-alarm Hub was started before this version, restart it (`claude-alarm hub stop`, then `claude-alarm hub start -d`); an older Hub shows agy cards without the badge, has no hook route and drops dashboard messages silently.

- Every agy window appears as a session named after its folder, with an **agy** badge. It shows as working while agy calls the model and as idle when the turn has fully ended (this comes from the hooks).
- agy can call `notify`, `reply` and `status`, so its notifications reach the dashboard, desktop and Telegram. A turn that ends with an error sends an **agy turn ended with an error** warning.
- The dashboard and Telegram cannot send messages or images to agy sessions yet; the input box is locked. Answer in the agy terminal.
- Gemini's 5-hour and weekly usage shows in the Usage card (see [Usage limits](#usage-limits)).
- `claude-alarm gemini run --brief <file|->` hands a task to agy headless and prints the result as JSON; `claude-alarm gemini run --help` explains each option, the result JSON and the exit codes. The run shows as a `gemini run` card on the dashboard, and its notices stay there instead of going to the desktop or Telegram.
- Turning the switch off, or `claude-alarm agy uninstall`, removes only claude-alarm's entries from the three files; restart open agy windows afterwards.

## Permission Relay

Approve or deny Claude's tool calls remotely — from the dashboard or your phone — without `--dangerously-skip-permissions`.

When Claude wants to run a tool (Bash, Write, Edit, etc.), a permission request appears on the dashboard with **Allow / Deny** buttons. Keyboard shortcuts: **Enter** = Allow, **Esc** = Deny.

- Works with Claude Code **v2.1.81+**
- No extra setup needed — automatically enabled
- Local terminal prompt stays open; whichever answer arrives first (local or dashboard) is applied
- Parsed previews: Bash commands show `$ command`, file operations show file paths

## Authentication

Every connection to the hub needs the hub token — including ones from the same machine.

- **Channel servers** read it from `~/.claude-alarm/config.json` automatically (or `CLAUDE_ALARM_HUB_TOKEN`).
- **Dashboard**: open the login link printed by `claude-alarm hub start` (`http://127.0.0.1:7900/?token=…`), or paste the token from `claude-alarm token` into the login form. The browser keeps an HttpOnly cookie for 30 days, and the token is removed from the URL.
- **CLI / scripts**: send `Authorization: Bearer <token>`.

### Changing the token

1. On the hub machine run `claude-alarm token new` (or `claude-alarm token set <token>`), then restart the hub: `claude-alarm hub stop`, `claude-alarm hub start -d`.
2. On every other machine that connects to this hub run `claude-alarm token set <the new token>`.
3. Open the dashboard with the new login link; the old cookie no longer works.

Running Claude sessions and Codex adapters that read the token from `config.json` pick up the new one when they reconnect, so they do not need a restart. Ones started with `CLAUDE_ALARM_HUB_TOKEN` (for example from a `.mcp.json` written by `claude-alarm init`) keep that value: update or remove it there and restart the session.

> Upgrading from 0.9.x: a local session that sets `CLAUDE_ALARM_HUB_TOKEN` to a different value than the hub's token no longer connects. Scripts that called the local API without a token now get `401`.

## Remote Access

> Anyone who can open the dashboard can start Codex conversations with full access on every PC that runs the Codex adapter. Keep the hub token private.

<p align="center">
  <img src="https://raw.githubusercontent.com/delt96/delt-claude-alarm/main/docs/remote-access.svg" alt="Remote Access" width="600">
</p>

Pick one:

1. **Tailscale (recommended)** — set `host` to the hub machine's Tailscale IP and use that address from other machines. Traffic is encrypted and never exposed to the internet.
2. **Cloudflare Tunnel / nginx with HTTPS** — keep `host: "127.0.0.1"` and point the tunnel or proxy at `http://127.0.0.1:7900`. The proxy must keep the browser's `Host` header (the hub rejects requests whose `Origin` doesn't match it), pass WebSocket upgrades, and forward `X-Forwarded-Proto` so the dashboard cookie is marked `Secure`. For nginx:

   ```nginx
   location / {
     proxy_pass http://127.0.0.1:7900;
     proxy_http_version 1.1;
     proxy_set_header Host $host;
     proxy_set_header Upgrade $http_upgrade;
     proxy_set_header Connection "upgrade";
     proxy_set_header X-Forwarded-Proto $scheme;
   }
   ```
3. **Direct `0.0.0.0`** — set `host` to `0.0.0.0` and open port 7900. Traffic, including the token, is plain HTTP: use only on networks you trust.

On the remote machine run `claude-alarm init` → select remote hub (Y), or configure:

```json
{
  "mcpServers": {
    "claude-alarm": {
      "command": "npx",
      "args": ["-y", "@delt/claude-alarm", "serve"],
      "env": {
        "CLAUDE_ALARM_HUB_HOST": "your-hub-address",
        "CLAUDE_ALARM_HUB_PORT": "7900",
        "CLAUDE_ALARM_HUB_TOKEN": "your-token"
      }
    }
  }
}
```

## Mentioning Other Sessions

In the dashboard input, type `@<session name>` to have the selected session send something to another session through Claude Code's built-in `SendMessage`:

```
@front The UserVo response gained a deptNm field — let them know
```

- Names are the ones shown in the dashboard (your custom name, or the folder name). Names with spaces are written `@[my name]`.
- The dashboard resolves each mention to the target's `SendMessage` name and appends a routing line. A mention that looks like a session name but doesn't resolve to exactly one local session blocks the send; other `@words` (e.g. `@Override`, code spans) are left alone.
- Only sessions on the hub's machine can be mentioned.
- Messages exchanged between sessions are not shown in the dashboard.
- Requires Claude Code with cross-session messaging (2.1.239+ on Windows).

## Image Support

**Dashboard (local sessions):**
- **Ctrl+V** — Paste from clipboard
- **Drag & Drop** — Drop image onto message area
- **Attach button** — Click 📎 to browse files
- Images + text sent together as one message

**Telegram:**
- Send photos to the bot → forwarded to the Claude or Codex session
- Photo captions included as text

> Dashboard images are only available for local sessions (same machine as Hub). Max 10MB, auto-deleted after 5 minutes.

## Platform Support

| Platform | Notifications | Engine |
|----------|:---:|--------|
| Windows | ✓ | SnoreToast |
| macOS | ✓ | terminal-notifier |
| Linux | ✓ | notify-send |

## Requirements

- Node.js >= 18
- Claude Code with MCP Channels support
- Optional, for Codex sessions: OpenAI Codex CLI with the app-server daemon (tested with 0.159.3; approvals, steering and images also with app-server 0.160.0)

## License

MIT
