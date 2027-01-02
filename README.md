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
- **Routines** — Hand multi-step work (design, plan, implement, review, and pushing once you approve) to Claude, Codex and Gemini, and answer where it stops, in the dashboard or on Telegram
- **Webhook Support** — Slack, Discord, or custom webhook endpoints
- **Token Auth** — Auto-generated secure access
- **Dark / Light Mode** — Theme toggle with persistence
- **English / Korean** — Dashboard, notifications and Telegram messages in either language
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

### Updating

After installing a new version, restart both the hub and the open Claude sessions:

```bash
npm install -g @delt/claude-alarm
claude-alarm hub stop
claude-alarm hub start -d
```

Until a hub from 1.22 is restarted, routines do not show in the session list: you can edit them on the **Routines** page, but a run that waits for you can be answered only after the restart. A hub from before 1.22 only says that a new version is installed. A Claude session that is still open keeps the channel server it started with: an older one does not tell the hub what you answered in the terminal, so its requests stay on the dashboard until you click **Already answered**. Reload dashboard tabs that were open; in an old one the **Routines** page no longer works. A hub from 1.23 or 1.24 that was not restarted has no box for [questions about a finished run](#ask-about-a-finished-run); the rest of the routines works as before.

## Message Flow

<p align="center">
  <img src="https://raw.githubusercontent.com/delt96/delt-claude-alarm/main/docs/message-flow.svg" alt="Message Flow" width="700">
</p>

## Dashboard

<p align="center">
  <img src="https://raw.githubusercontent.com/delt96/delt-claude-alarm/main/docs/dashboard-preview.png" alt="Dashboard" width="800">
</p>

The list on the left has every session and, with [routines](#routines) turned on, every run. The conversation is in the middle, with the place to answer below it. The right column has usage, the context of the chosen session or the steps of the chosen run, workflows and notifications; on the **Routines** page it has the settings of the chosen step. The lamp next to the name is the connection to the hub: yellow while connected, an outline when not.

- **Yellow means something waits for you.** A session that asks for permission, asks a question or waits for input says so in its row, with how long it has waited. The same request is above the message box once you pick the session (see [Permission Relay](#permission-relay) and [Questions](#questions)). Replies you have not read yet are a number in the row. With routines turned on, what waits is gathered at the top under **Waiting for you**, the longest wait first, and goes back to its own place once answered. With routines off, every row stays in the order you gave it.
- **New** shows the commands that connect a Claude session, and starts a Codex conversation (see [Codex Sessions](#codex-sessions)). With routines turned on it has tabs, and the first one starts a [routine](#routines). **Routines** and **Settings** are at the bottom of the list. Each opens in the middle; **×** leads back to the conversation.
- **Notifications** collect what comes in from the sessions you are not looking at. A request or a question stays there until it is answered or you dismiss it: it is only hidden while you look at its conversation, and is back when you go elsewhere without an answer. Opening a session, from the list or by clicking one of its notifications, takes its other notifications away. Replies in the conversation in front of you do not become notifications. **Clear all** clears only what is shown. What is told only there, such as the result of **/compact**, stays at least until it has been on the screen.
- Double-click a name, in the list or above the conversation, to rename a session. Drag a row by its handle to reorder. Names, order, conversations and the theme are kept in the browser.
- What you type stays with its session when you go to another one, until you reload the page.
- In a narrow window the right column folds away; the button at the top right of the conversation and **Notifications** at the bottom of the list open it, and the usage moves below the list. On a phone the list and the conversation take turns.

A row shows a Claude session's context size (for example `312k`). The channel server reads it from the session's transcript under `~/.claude/projects` every 30 seconds. **Context** in the right column shows the exact count when you hover, the change since the last update, and how much is left until auto-compact. When [jev-advisor](https://www.npmjs.com/package/@delt/jev-advisor) suggests `/compact` or `/clear`, or the context is within its `redRemainingPct` (20% by default) of auto-compact, the row says so. The share left needs the claude-alarm mod (`claude-alarm mod install`), which reports Claude Code's auto-compact threshold; sessions started before the mod was installed or updated do not show it. Links in session messages open in a new tab and show their title, or the decoded address for a bare URL.

### Routines

A routine takes one request through several steps (design, plan, implement, review) with Claude, Codex and Gemini, and can go on to merge, test and push (see [AI tasks](#let-ai-tasks-merge-test-and-push)). Turn it on under **Settings → Routine**; until then nothing on the dashboard mentions it. It shows only in a dashboard opened on the hub PC (see [Settings](#settings)).

**Start one** with **New → Routine**: write the request, pick a routine and one or more repositories, and click **Start**. The first line of the request becomes the title. **Add a repository** takes the folder of a repository, or a folder above several to pick from. A routine that can't start says why. A run works in worktrees and on a branch of its own, so several runs can use the same repository at once: **Runs in progress** below the repositories links to the ones that already do, and does not keep you from starting. See [Several repositories in one run](#several-repositories-in-one-run) for work that spans more than one.

**Make your own** on the **Routines** page. The buttons at the top pick a routine to change. **New routine** begins with a chat, an implement and a report step, and **Duplicate** makes a copy of the routine that is open. A changed built-in routine is saved under a new name.

- **Steps** stand in rows, one row for each phase. **+** at the end of a row adds a step, and **Add a phase** a new row. Drag a step to another place, or choose it and use **Move earlier**, **Move later** and **Start a new phase here** (keys: Alt+← and Alt+→ move it, Delete removes it). Click the name of a phase to change it.
- **The settings of a step** open in the right column when you click it: its name, its models, an instruction and what happens if it fails, and what belongs to its kind. Pick the models from the ones this PC can use, up to five; when one is over its limit, the next one takes over. A review step can follow the design or the plan, not only the implementation: it reads that document with up to four reviewers, and either hands its findings to the next step or sends the work back to be redone. An implement step does the tasks of the plan in parallel or one by one, or loops until a goal is met; it can pick models by how hard a task is, have each task reviewed, and get help from other models.
- **Conductor**, below the steps, names a model that rules on what the reviewers found and decides what to do when a step fails or gets stuck. It goes on by itself and asks you only when it is unsure, or it gives an opinion and leaves the decision to you. Without one, every decision comes to you.
- **Save** keeps your changes, and nothing is kept before that. If something is wrong, the page says what and at which step. If a routine was saved in another window meanwhile, **Save** is refused; **Reload** reads the file again and asks before it drops your changes. Runs that have started go on with the routine they started with.

**In the list** a run has its title, the step it is at (or, during an implementation with several tasks, how many of them are done), a strip of all its steps and, when it waits for you, the reason in yellow. The implementation is the wide part of the strip, and with several tasks it fills up as they are done. A finished run stays until you close it with **×**; **Past runs** below the list keeps all of them.

**The conversation of a run** has your request, what the AIs answered, a line for every step that ended (who did it, how the review went, the document it made), what you or the conductor decided, a table of the tasks, and the report at the end. **Steps** in the right column shows how long each step took and which models really did the work. Under a step that is running, each AI call has the size of its context, updated every few seconds. Click a step for the table of its calls, where a finished call keeps its last context and the output tokens of the whole call.

**You answer below the conversation**, whatever the run waits for:

- **A talk**: write and press Enter (Shift+Enter for a new line). **Confirm** ends the talk and goes on to the next step.
- **An approval**: what there is to approve, with the rounds of its review. **Approve** it, or press **Request changes**, say what has to change and pick the step to go back to. When a review has no reworks left and such an approval follows (of the plan, or before the push), the run does not stop at the review but goes on, and the approval shows what was left unfixed. Before a push you first decide [the problems the AI asks you about](#let-ai-tasks-merge-test-and-push).
- **A usage limit**: wait and let it continue by itself after the reset, or go on at once with another model, past the limit or, for a review step, without that review.
- **Findings left for you**: choose **Fix** or **Keep** for each new one and send the rulings. The ones kept before are folded under **findings already kept** (see [below](#findings-kept-before)).
- **Something only you have**, such as an account or a permission: a worker that lacks it stops its task and the card says what is needed and what can't be done without it. **Tell it and go on** lets the worker go on where it was, with what you wrote; **Go on without it** tells every later AI, and the report lists what was not checked. Don't write passwords there: the text stays in the run history. This needs a routine with a conductor.
- **Changes outside the task**, in a run over several repositories: what changed where, to take in or to undo (see [below](#several-repositories-in-one-run)).
- **An AI task that stopped**: Claude asks something, and **Send and go on** gives it your answer. Or not everything was pushed: **Only check the remotes again**, **Try again** for the rest, or **Skip**, which first shows what stays unpushed. Or commits that nobody approved are on the target branch: **Go on as it is** counts them as approved, **Stop** ends the run. Or commits that were there before the step are gone from the remote: check again once they are back, go on without them, or stop.
- **A failure, a merge conflict, a restart of the hub, a changed source repository, or no reworks or rounds left**: the reason, and what can be done about it. A button that can't be used says why.

If several tasks of a run wait, their cards stand below each other while the other tasks go on. No single key answers a routine: Enter only sends what you wrote.

**Photos** go with four things you write: the request of a new run, a message in a talk, what has to change, and an answer to an AI task. Paste them (Ctrl+V), drop them on the page or click **Attach photos**: PNG, JPEG, GIF or WebP, up to 10 in one message and 10 MB each. They are numbered in the order you added them, so your text can point at "photo 2", and you can open or remove one before you send. A message in a talk can be photos alone; the other three need text, and a talk can't be confirmed while a photo is still unsent. The AIs of the steps that follow, reviewers, helpers and the conductor included, are given the files and told to open the ones that matter and not to guess at one they can't open. Sent photos stay in the run history. They are kept in `~/.claude-alarm/flows/photos`, outside your repository, and stay after **Clean up**. You can't add photos to decisions on a single task or to a question about a finished run, though the AI that answers such a question can open the ones sent before.

**Long texts open in a large window**: plans, reviews, reports and answers, with a table of contents, the earlier versions and the source. A document that waits for approval can be approved, or sent back, right there; only before a push you approve below the conversation. **Run details** opens the same window with the settings of each step, every AI call, the decisions of the conductor and the history. When a run has ended, its worktree and branch can be cleaned up there with **Clean up**, pressed twice; that also deletes commits you have not merged. There is no CLI command for it: it is done on the dashboard or with `POST /api/flows/runs/<runId>/cleanup`.

**Notices**: when a run waits for you, or finishes, a notice goes to the desktop, to webhooks and to Telegram, once for each wait. It names the situation, the routine, the repository (for several, their group or the first one and how many more) and the step, and never the request or an error text. A wait for a ruling on findings also tells the round (and the task, if it is the review of one) and how many findings are new and how many were already kept; desktop and webhook notices carry no title or reason of a finding, and Telegram gets a [message you can rule from](#rule-on-findings-from-telegram) instead. The notice of a finished run that pushes also tells how far it came and which deployments and restarts are left, such as "Pushed to the remote · Left to do: npm publish". A step where you talk with the AI goes to Telegram only, not to the desktop or webhooks, and you can answer it in the dashboard as well. An approval gets a [message you can act on](#approve-and-talk-on-telegram) on Telegram. Everything else is answered in the dashboard: a reply to another routine notice on Telegram is not passed on to any session, and the bot tells you to answer in the dashboard. A run that you cancel or stop yourself shows only on the dashboard. The answer to a [question about a finished run](#ask-about-a-finished-run) is also told only there: under **Notifications**, and as a number in the row of the run, unless you have its conversation open.

The AIs that a routine calls have no session of their own in the list; the run shows what they do.

#### Findings kept before

A review that can send work back remembers what was kept, and the next round of it is told so. With a **Conductor**, a finding that repeats one already kept, even in other words or with another severity, is kept again without asking; without one, only the reviewer is told. The run stops only for new findings. When nothing is new it goes on, and the record says how many findings were already kept.

- A finding comes back as new when the conductor names a new fact about it, which is shown with it. One that was to be fixed and was not is new too.
- When you rule, the repeats are folded under **findings already kept**. Unfold the list to see who kept each, in which rounds it was found and why; **Fix it instead** has one fixed after all.
- When a finding is fixed that the conductor suggested to fix, its reason goes to the AI that does the rework, and to the next reviewer, as the way to fix it.
- A review that has no reworks left goes on to the approval of the plan or before the push, where one follows, and what it could not get fixed is not kept but left for you to decide there.
- After the run has ended, the button **findings let be** below its conversation lists what was kept, by step and task. A routine with a report step puts the same list in the report.

#### Rule on findings from Telegram

With [Telegram](#telegram-bot) set up, a run that waits for a ruling on findings sends one message with each new finding: its number, severity and title, what the conductor suggests and why, and, for one kept before, the new fact. File paths and long descriptions are not sent, but a title or a reason may name your code, and it passes through Telegram's servers.

- **Go as suggested** sends the suggestions at once. When some findings are left to you, you pick those first. **Pick one by one** and **Keep all** are there too, and a single finding has just **Fix** and **Keep**. When the findings do not all fit in one message, you can only pick one by one.
- Repeats stay kept. To have one fixed, rule in the dashboard.
- Only presses in the configured chat count. **If that chat is a group, anyone in it can rule.**
- Once the findings are ruled on, here or in the dashboard, the message shows the result. The buttons keep working after a hub restart. A run that was already waiting before the update, or a message sent with another bot or chat, is answered in the dashboard.
- Choices at a usage limit and retries stay in the dashboard. Approvals and talks with the AI can also be done on Telegram, see [Approve and talk on Telegram](#approve-and-talk-on-telegram).

#### Approve and talk on Telegram

With [Telegram](#telegram-bot) set up, a private chat with the bot also takes the talks and the approvals of a routine. A group chat gets only a notice: it has no content and no buttons, and it says that the dashboard answers it. Rulings on findings are the exception and work in a group too, as above.

**Talks.** The message shows the AI's last answer, with **Confirm**. Reply to it with text, or with one photo, with or without a caption. The reply goes to the AI, and its answer comes as a new message. A long answer is cut: **Read all** shows the rest in pages, and **Get file** sends the whole text as a Markdown file. **Confirm** asks once more before the talk ends and the run goes on to the next step.

**Approvals of a plan or a document.** The message shows a summary of what there is to approve. **Approve** approves it at once. **Request changes** comes first with a choice of the step to go back to, if there are several; the default one is marked. Then reply to that message with what has to change. Your reply comes back with **Send back**, **Rewrite** and **Cancel**; only **Send back** sends it. A photo sent with the reply passes its caption only. **Read all** and **Get file** work as for talks.

**Approvals before a push.** The message begins with the problems to decide, each with what goes wrong and what the AI recommends. After them come the cautions, which is what speaks against the push, then the target branch of each repository, the number of commits, and what was checked: tests that failed or did not run and checks left for you are named, the ones that passed are only counted. **Details** shows the commits, the passed tests, the reviews and the documents in pages.

- With something to decide, **Go with the recommendations** takes them all, and **Choose one by one** shows one problem at a time with **Fix, then push** and **Push as it is**. Both ask once more before anything is sent. If at least one is to be fixed, the run goes back and nothing is pushed: **Fix 1 and check again**. If all stay as they are, it is **Yes, approve push**.
- With nothing to decide, **Approve push** asks once more, with **Yes, approve push**.
- What you have chosen is kept when the hub restarts, when you open another screen and when the contents change, as long as the same problems are asked about.

**Request changes** works as for a plan or a document, and sends only what you write, not the choices. The approval holds only for what the message showed. If a commit changed after the message was sent, or the address of a remote changed (even when its commits are the same), nothing is approved, and a new message with the new contents is sent. It needs its two taps again. If that new message can't be sent, the old one has **Send the new contents**, which sends it again.

An approval can't be given on Telegram in these cases, and the approve button is left out:

- What there is to decide, or something else the message has to show, does not fit in it. Many commits are no reason: the message only counts them. When the problems do not fit, **Go with the recommendations** is left out too, and **Choose one by one** shows each in full.
- A remote could not be read.
- The push target is not known. Telegram approves a push only when a repository has one read address and one push address, and they are the same. A separate push address, or several addresses, means approve it in the dashboard.
- A repository has uncommitted changes or a merge in progress. The dashboard can't approve these either.

When the approval is blocked, the message keeps **Request changes** and adds **Read again**, which reads the repositories again. Only when the problems themselves are too long for one message and you leave them all as they are, there is just **Back**: reading again would not help, so approve it in the dashboard. Choices with at least one problem to fix can still be sent, since going back pushes nothing. If the routine has an AI task before the approval, **Merge latest main and test** stays in both cases. The message names each repository it applies to, with a short reason. The error text and the names of uncommitted files are shown in the dashboard only. This holds for why an approval can't be given; a note that an approval was withdrawn can still name a file.

**Merge latest main and test** goes back to the AI task before the approval, after a second confirmation, if the routine has one.

Long texts pass through Telegram's servers, and so do talks, plan summaries, the problems to decide, commit titles and test results. A long text is sent only when you press a button for it.

**After a restart or a change.** The buttons keep working after a hub restart. A change request that you had not sent yet is lost, so write it again. A talk or an approval that was waiting before the update, a talk or an approval that started while the bot was off (it is not sent once the bot is back), and a message sent with another bot or another chat are answered in the dashboard. A new token for the same bot keeps the old messages working. A message that could not be sent is tried again by itself, after 10 seconds at first and later every 15 minutes, for as long as the run waits. If a connection drops or the hub restarts, the same message can arrive twice; then only the newest one's buttons work.

#### Let AI tasks merge, test and push

An **AI task** is a step in which Claude does what its instruction says, with git, the network and your own tools. It is for what is left after the review: merging the latest main, building and testing, pushing, and finishing the work documents. The built-in routines have none. Add them to a routine of your own, for example as implement, review, **AI task** (merge and test), approval, **AI task** (push), report.

- **It is off by default.** Turn on **Allow AI tasks** under **Settings → Routine**. While it is off, a routine with an AI task does not start and says why.
- **Claude runs with your own setup and full rights.** Only Claude models can be picked for this step. It uses the Claude Code settings, hooks, skills, plugins and MCP servers you have, including MCP servers set for the folder of a repository or a folder above it. It runs commands without asking, and nothing keeps it inside the worktree. It is also told to read the `CLAUDE.md` and `CLAUDE.local.md` files of those folders first. One call can take up to two hours.
- **The instruction** is yours to write. **Fill in a default text** puts in one for **Merge and test** or one for **Push and finish** to start from.
- **This step pushes** has the hub check at the end of the step that everything is on the remote. Such a step needs an approval before it, with no implement step or other AI task in between, and no chat, write or implement step can follow it. A routine can have one, and when it fails it always asks you.
- **Where it pushes to**: the remote branch that the branch checked out in the repository's folder follows when the run starts, usually `main` on `origin`. If it follows none, or a bare URL instead of a named remote, the run does not start.
- **Conflicts** are solved by Claude. In a step that does not push, what it solved or changed besides merging is reviewed by the last step before it that reviews the code, and findings go back to Claude up to twice before the run asks you. Without such a review step, the approval says that it was not reviewed. A failed test that Claude reports does not stop the run by itself; the approval names it.

**The hub cannot prevent a push in advance.** Claude has the rights to push at any time and is only told to wait for your approval. The hub checks after every call instead: it reads the target branch of each repository, compares it with what was there before the step, and looks whether the files, commits or branch of the source folders have changed. The run stops and tells you when commits that you have not approved are there (also ones of yours from before the run, in a repository that the run did not change), when commits that were there are gone, as after a forced push, or when a source folder has changed. It can't tell who did it, so a push of your own in the meantime looks the same, and nothing is undone. What the step that pushes commits or changes by itself after your approval does not stop the run: the result and the report list it as not reviewed. Only the target branch is read, not other branches or tags. The step that pushes is done only when every repository in which the run made commits is on its remote, whatever Claude says, or when you skip it. A remote that can't be read is shown as not known, never as pushed. To have a push refused beforehand, use the rules of your git server, such as branch protection.

**An approval before a push** has the same order everywhere. From top to bottom it shows what keeps it locked, what there is to decide, what speaks against the push (such as new commits on the target branch, commits that were removed from the remote and would come back, or a merge that was not reviewed), and what was checked. A test that failed or did not run and a check left for you are always named. **Details** unfolds the rest: the commits that would go up (also those you had not pushed before the run), the reviews, the tests that passed and the documents.

**You decide before you push.** The AI task before the approval names the problems that need your decision, each with what goes wrong, a recommendation and the reason. If a review of the changes had already let the problem be, it says who did and why. **Fix, then push** or **Push as it is** is preselected as recommended.

- If at least one is to be fixed, the button is **Fix 1 and check again**: the run goes back to the step set in the approval (or, if that step comes after the AI task that named the problems, to the last implement step before the task) with what to fix and what to leave, and asks you again afterwards. Nothing is pushed.
- If all stay as they are, or nothing is to be decided, the button is **Approve push**. The hub refuses an approval that leaves a problem out.
- If you skipped that AI task after it had named problems, they are listed with what speaks against the push, as **Problems the AI named**. There is nothing to choose for them, and they do not lock the approval.
- What you decided is told to the AI tasks that follow, so that they do not ask again without a new fact.

**It holds only for what you saw.**

- If a worktree of the run or a target branch changed after you opened it, **Approve** is refused and you look again. It is locked while a worktree has something uncommitted.
- If a worktree has changed by the time the push is about to begin, or between two calls of that step, the approval is taken back and asked for again, with the reason.
- If others push after you approved, Claude is told to stop and ask instead of pushing. The hub does not hold it back.
- **Merge the latest main and test again** goes back to the AI task before the approval, if there is one.

**Documents**: the result of each AI task (what it did, the tests, what is left for you to check, what the hub found on the remotes) is kept with the other documents of the run, in `~/.claude-alarm/flow-docs` unless you set another folder in `flow.docDirs`. What Claude writes itself goes where the instruction and the rules of your project say. The default texts ask for one work document for the whole run, which both AI tasks keep up to date, with how to check what is left, instead of a test document of its own. Markdown files that it names in its answer and wrote during the step, up to 1 MB each, are also copied to the documents of the run, so that you can open them there; of others you see the path. A report step lists what was pushed where. Your source folders are not updated: run `git pull` there afterwards.

**When the run has ended**, the place below its conversation says how far it came instead of just that it finished: merged, tested, pushed, and then the deployments and restarts that are left **for you to do**. A routine ends with the push and does neither. The state of the push is what the hub read from the remotes; the tests are what the AI reports. A stage that failed, was skipped or is not known is not shown as done, and tests that failed or did not run are named. If commits that nobody approved are on a target branch, the title says so, the push is not shown as done, and each repository has their number. Below that, one list has all that is left: what is still to be done, problems the AI found while pushing, checks with how to do them, and problems you let be. The report begins with the same two parts. A cancelled run and a routine without a push look as before.

#### Several repositories in one run

Check more than one repository when the work belongs together, such as an API and the screens that use it, or a fix that two products need. The run then has one design, one plan, one final review and one report for all of them.

- **Groups**: a repository group is a selection you use often. Make them under **Settings → Routine → Repository groups**, or check the repositories in **New → Routine** and click **Save this selection as a group**. Clicking a group checks its repositories, and you can still change the selection; a run started with exactly the repositories of the group you clicked carries its name.
- **Where it works**: every repository you checked gets its own worktree and its own branch `flow/<runId>`, side by side in one folder. The AIs that design, plan and review read all of them. A repository in which nothing had to change stays without a commit.
- **The plan** names one repository for each task. Tasks of different repositories run at the same time even if they touch the same path, and a task can wait for one in another repository and then read what that one made. Without a plan, one call may change all of the repositories, and so may the rework after the final review; each repository that changed gets its own commit.
- **Changes outside the task**: an AI that implements a task is told to change only the repository of the task, but with full access nothing stops it from writing elsewhere. When the hub finds something in the run worktrees that is not from a task, the run stops and shows the files and commits; nothing is undone by itself. **Commit and go on** takes in exactly what is shown, and asks again if it changed meanwhile. **Check again** goes on once you have undone or moved the changes yourself. **Stop** ends the run. In a parallel step the other tasks go on, and only merges into that repository wait.
- **Cleaning up**: **Run details → Worktree** lists the repositories with their branch and their commits. **Clean up** removes the worktree and the branch of one of them, **Clean up all** those that are left. Over HTTP, `{"repoId": "<id>"}` in the body names one; without it, all of them go. If a folder is in use or can't be confirmed as the one the hub made, it stays, and the page shows its path and the reason; the rest is cleaned up all the same. Close the program that uses the folder, or move the folder away yourself, and clean up again. The button also stays when only the folder around the repositories is left.
- **What it can't do**: a routine with a step that loops until a goal is met, wherever it stands, starts with one repository only. Two entries for the same git repository, or two whose names differ only in case, can't be in one run.

A repository can't be removed from the list while an unfinished run uses it. Once it is removed, it also leaves its groups, and a group with no repository left is deleted.

#### Ask about a finished run

Below the conversation of a run that has ended there is a box for questions, such as why something was done one way or what is still open. It is there for a run that is done and for one you cancelled or stopped, but not for one that failed or was cut off and still waits for your decision. Write, pick the model that answers and press Enter (Shift+Enter for a new line).

- **It only reads.** The model is called without the right to write, and the result of the run and the time it took stay as they are. Another run can work in the same repository meanwhile.
- **What it sees.** The model can read the photos attached to the run, its record (the request, the documents, the talk, the decisions and errors, the report, the changes in the code and the earlier questions with their answers), shortened where it is long, and the code. That is the worktree of the run while it exists, and after the cleanup the present code of the repository, which may have changed since. If the repository was removed from the list, moved or deleted, the model can still read the record and any available photos. In a run over several repositories, one can be read in its worktree while another is cleaned up or gone, and the question is answered from what is left. Gemini takes in less text than the others, so its record is shortened more, and a question of much more than 50,000 Korean or 150,000 English letters is refused. A line above each answer says what was read (for each repository if there are several), and whether the changes could be shown only in part or not recovered.
- **Codex cannot read the code.** It answers from the record and the photos of the run, with only the first part of a long change.
- **One question at a time.** **Stop** ends the one that is being answered, and after 20 minutes it ends by itself. A question that got no answer, also because the hub was restarted, stays in the conversation with the reason; **Ask again** sends it once more to the model picked now. The worktree can't be cleaned up while a question is being answered.
- **Limits**: a model whose AI has reached its **Pause before the limit** (see [Settings](#settings)), or has used its week, is not called. The box says why; pick a model of another AI. A question does not wait for the reset.
- **A run whose card you closed** can still be asked: open it from **Past runs** and click **Open the conversation**. Its answer comes only as a notification, and the card stays closed.

### Settings

Click **Settings** at the bottom of the list. It has four tabs: **General**, **Routine**, **Webhook** (see [Webhooks](#webhooks)) and **Telegram** (see [Telegram Bot](#telegram-bot)). Webhook and Telegram have a **Save** button. The language and the switches save to `~/.claude-alarm/config.json` (agy's own files for Gemini) and take effect at once, without restarting the hub.

**General**

- **Language**: English, Korean or Auto, for menus, buttons, messages and notifications. With Auto, the dashboard follows your browser, and desktop, webhook and Telegram notifications follow the hub PC.
- **Codex (GPT)**: starts or stops the hub's Codex adapter, which puts Codex conversations on the dashboard (see [Codex Sessions](#codex-sessions)).
- **Gemini (agy)**: adds claude-alarm to agy's settings or takes it out again (see [agy Sessions](#agy-sessions-antigravity-cli)). Restart open agy windows afterwards.

**Routine**

- **Use Routine**: turns on [routines](#routines) for multi-step work (design, plan, implement, review) with Claude, Codex and Gemini: runs in the list, **Past runs**, a tab in **New**, and **Routines** at the bottom of the list, where you edit them. It shows in a dashboard opened on the hub PC at `localhost` or `127.0.0.1`, not in one opened at the hub's own network address, from another PC or this one. A dashboard opened through a tunnel or proxy running on the hub PC does show it. Routine can't be turned off while a run is in progress or a question about a finished one is being answered. A run that waits for your input is kept and comes back when you turn Routine on again. While it is on, six more settings show:
  - **AIs to use**: whether routines may use GPT and Gemini. Claude is always available. A routine that uses a model you turned off, or one that is not installed on this PC, does not start, and says why; the built-in routines use GPT.
  - **Pause before the limit**: for each AI, the 5-hour usage at which a routine stops calling its models (Claude 80%, GPT 80% and Gemini 85% to begin with; a week used to 100% also stops them, and a Gemini chat step stops once less than 30% of its week is left, whatever these say). The 5-hour value under **Usage** turns red at the same percentage. The run waits in the list, and you choose below its conversation: continue by itself after the reset, go on at once **With another model** or **Past the limit** or, for a review step, **Without this review**.
  - **Repositories**: the git repositories routines can work in. Enter the full path of a folder and click **Add**. If the folder is not a repository itself, the ones up to two levels inside it are listed, so you can pick several and add them at once. **Remove** only takes it off this list; a repository used by an unfinished run stays until that run ends.
  - **Repository groups**: selections of repositories to start a run with (see [Several repositories in one run](#several-repositories-in-one-run)). **Add group** asks for a name and the repositories; **Edit** and **Delete** change it later. Runs that have started keep the name they started with.
  - **Allow implementation (full access)**: see below.
  - **Allow AI tasks**: see below.

The line under Codex, Gemini and AIs to use also shows whether you are signed in, and problems such as Codex not being found on this PC. The models of each step are picked on the **Routines** page (see [Routines](#routines)). In `config.json` the settings of routines are in the `flow` section: to use a model that is not in the list, add it to `flow.combos`; document folders are set there too. A group in `flow.repoGroups` that names a repository which is not in the list is left out and reported as a problem; the hub does not change or delete it.

**Full access is off by default.** With it on, the AI that implements a step runs commands without asking and can change files outside the worktree made for the run, so the dashboard asks you to confirm. While it is off, routines with an implementation step, including all three built-in ones, do not start. Turning it off applies from the next AI call; a call already running is not cut off. If `config.json` already had a `flow` section without `allowFullAccessImplement`, full access counts as on, and the switch shows it.

**AI tasks are off by default**, with a switch apart from the one for full access. With it on, Claude does the [AI tasks](#let-ai-tasks-merge-test-and-push) of a routine with your own settings and connected tools, and can merge and push without asking, so the dashboard asks you to confirm. Turning it off applies from the next AI call; a call already running is not cut off. In `config.json` it is `flow.allowAiWork`, and without that it is off.

**The Routine tab and the Codex and Gemini switches show only in a dashboard opened on the hub PC itself**, at `http://localhost:7900` or `http://127.0.0.1:7900`. From another PC, or through a tunnel or proxy, they are hidden and the hub refuses the changes; Language, Webhook and Telegram are still there. If `hub.host` is a specific address such as a Tailscale IP, the hub does not answer on `localhost`, so they can't be opened. Use `claude-alarm codex enable` / `disable` (then restart the hub) and `claude-alarm agy install` / `uninstall` instead. Routine is not available on such a hub; it needs `hub.host` to be `127.0.0.1` or `0.0.0.0`. If `hub.host` is `::1` or `::`, Routine works too, and the switches also show at `http://[::1]:7900`.

If `config.json` can't be read (for example after a typo while editing it), the settings show the reason and save nothing to it until you fix the file. `claude-alarm hub start` and `claude-alarm token` stop with the same reason and leave the file as it is.

### Usage limits

**Usage** at the top of the right column (below the list in a narrow window or on a phone) shows how much of the 5-hour and weekly limits Claude, Codex and Gemini have used, and when the 5-hour limit resets. A value turns red at 90%. Where routines show, the 5-hour value turns red where they pause (see **Pause before the limit** in [Settings](#settings)); hover it for the percentage.

- **Claude**: run `claude-alarm statusline install` once (needs a global install). Claude Code passes its limits to the status line, which saves them for the hub; the status line itself shows `5h 42% · 7d 18%`. Values refresh when a session on this PC gets a response, and appear only for subscription accounts. An existing status line is left alone unless you pass `--replace`.
- **Codex**: read from the newest session files in `~/.codex/sessions` (or `CODEX_HOME`); nothing to install.
- **Gemini**: read from `agy usage --json` at hub start, when an agy conversation starts or finishes its answer, and at most every 5 minutes while agy keeps calling the model (needs the hooks that [turning on agy](#agy-sessions-antigravity-cli) adds); needs `agy` installed and logged in.
- Values come from files on the PC running the hub. When one was read more than 10 minutes ago, the line below says how long ago. Hover a value for the full date of its reset.

### Workflows

**Workflows** in the right column lists the Claude Code workflows (multi-agent runs started with the Workflow tool) of connected sessions: running ones first with their current phase, finished/started agents, time so far, the agents running now and output tokens, then up to five that finished in the last 12 hours. Click one to open its session. The row of a session says how many of its workflows are running. When a run completes or fails you get a notification like any other (desktop, webhooks, Telegram). A notice requires a 30-second scan to see the run running, so short runs or runs that end during a hub or channel restart may appear under finished runs without a notice. A run you stopped, or one cut off because its session disconnected, shows only on the dashboard.

- The session must run the claude-alarm MCP server (the channel server reads the run's files under `~/.claude/projects` every 30 seconds); the hub must be this version or newer.
- `claude-alarm workflows` prints the same list in the terminal (`--json` for the hub's raw list).
- The target repository after `→` is a guess from the files the agents edited.
- The files read are Claude Code's own private format, not a documented API. After a Claude Code update the list may stay empty or show blank values until claude-alarm catches up.

### /compact and /clear

**/compact** and **/clear** are above the conversation of a Claude Code session that runs the `alarm-control` mod. A channel message cannot run slash commands, so a small Claude Code mod that claude-alarm ships runs them inside the session.

- Run `claude-alarm mod install` once (needs a global install; `claude-alarm init` offers it). It adds the mod to `CLAUDE_CODE_PLUGIN_DIRS` in `~/.claude/settings.json` next to any other entries, and only sessions started afterwards load it.
- The buttons are greyed out while the session is answering; **/clear** turns into **Clear?** and runs on the second press. The result appears in the notifications.
- While Claude answers, the session's row says **Working** even if Claude did not report its status.
- With [jev-advisor](https://www.npmjs.com/package/@delt/jev-advisor) writing its advice, the suggested button is highlighted and the session's row says `/compact suggested` or `/clear suggested`.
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
| `claude-alarm flow start --flow <id> --task <text\|-> --repo <id> --docs <id>` | Start a run of a [routine](#routines) and print its id. Repeat `--repo` for a run over several repositories, or name a saved group with `--group <groupId>`; both together add up. `--from chat\|write\|implement` begins at a later step, with `--prior <file\|->` as the document it goes on from; the file has to be inside the document folder given with `--docs` (`-` reads it from standard input). `--flow` takes `design-then-implement`, `sdd` or `flow` (Orchestration) for the built-in routines, or the `id` of one of your own in `~/.claude-alarm/flows/definitions.json`. The ids for `--repo`, `--group` and `--docs` are in the `flow` section of `config.json`, under `repos`, `repoGroups` and `docDirs` |
| `claude-alarm flow list` / `flow status <runId>` | List the runs, or show one, with their repositories (also while the hub is off) |
| `claude-alarm workflows [--json]` | List running and recently finished Claude Code workflows of connected sessions (`--json` prints the hub's list as JSON) |
| `claude-alarm --version` (`-v`, `version`) | Show the installed version |

## Tools Available to Claude

| Tool | Description |
|------|-------------|
| `notify` | Send a desktop notification (title, message, level) |
| `reply` | Send a message to the dashboard |
| `ask` | Ask the user with buttons; the answer arrives as a channel message |
| `status` | Update session status (idle, working, waiting_input) |

### Questions

A question from `ask` (or from Codex, below) appears above the message box of its session on the dashboard and as a message with a button per option on Telegram. Once it is answered or closed it moves into the conversation.

- One question: click an option, or type your own answer and press **Enter**. Several questions: answer each one, then click **Send answers**.
- On Telegram, tap an option, or reply to the question message to type your own answer.
- Sending the session a plain message instead closes its open questions. So does answering Claude in its terminal. **Already answered** takes a question off the dashboard without sending anything.
- A question counts as answered once the session confirms it took the answer; if it could not, the question opens again with the reason.
- `ask` sets the session to **waiting input**; once its last open question is answered, the hub sets it back to **working**.
- After updating claude-alarm, restart the hub and the sessions (see [Updating](#updating)) so they run the same version. An older hub cannot show questions; `ask` then tells Claude to ask with `reply` instead.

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
  },
  "language": "auto"
}
```

`language` is `auto`, `en` or `ko` (see [Settings](#settings)).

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

Configure via dashboard (**Settings → Webhook**) or in config:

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
2. Open dashboard → **Settings → Telegram**
3. **Step 1:** Paste your bot token → **Next**
4. **Step 2:** Send any message to your bot, then click **Detect** → select your chat → **Next**
5. **Step 3:** **Send a test** → **Save**

**Features:**
- Notifications forwarded to Telegram with session labels
- Reply to a notification → routed to the correct session. A notice of a [routine](#routines) is not passed on to a session: answer it with its buttons, by replying to a talk or to a change request, or in the dashboard
- [Rule on the findings of a routine](#rule-on-findings-from-telegram) with buttons
- [Approve and talk with a routine](#approve-and-talk-on-telegram) with buttons, in a private chat only; a group chat gets a notice without content
- [Allow or deny Claude's permission requests](#permission-relay) with buttons. If the dashboard or the terminal answers first, or the session ends, the buttons disappear and the message shows the result: **Allowed**, **Denied**, **Resolved** (answered in the terminal, without saying which choice), or **Expired**. Buttons from before a hub restart are not changed automatically; pressing one shows **Expired** and removes the buttons. If Claude is still waiting, a new request message arrives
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

On the hub PC, open the dashboard and turn on **Settings → General → Codex (GPT)**. The hub starts the Codex adapter right away (see [Settings](#settings)). Or use the CLI, which needs a hub restart:

```bash
claude-alarm codex enable
claude-alarm hub stop
claude-alarm hub start
```

`claude-alarm init` also offers this once when it finds `codex` (on `PATH`, or on Windows in the standard install locations below). Your answer is saved, and the switch or `codex enable` / `codex disable` change it later.

- Requires the Codex CLI with its app-server daemon. The Codex adapter runs `codex app-server daemon start` when it starts (with the hub, or with `claude-alarm codex start`), so the daemon comes up after a reboot too; if it stops later, run that command or restart the adapter. On Windows, when `codex` is not on `PATH`, the adapter also looks in the standard install locations (`%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`, then `%APPDATA%\npm\codex.cmd`). Anywhere else, set `"codex": { "command": "C:/path/to/codex.exe" }` in `~/.claude-alarm/config.json`.
- If `codex` cannot be found at all, the hub sends one `Codex not found` notification (desktop and webhooks) and the console keeps printing `Codex daemon connection failed: spawn codex ENOENT`. A terminal opened before Codex was installed still has the old `PATH`, so open a new terminal and restart the hub, or set `codex.command`.
- Every loaded Codex conversation appears as a session marked **Codex**. Replies, failures and approval requests are relayed to the dashboard and Telegram.
- Conversations started by `claude-alarm codex run` are the exception: the session that ran it already gets the result, so their replies and failures show only on the dashboard, with no desktop or Telegram notification. Approval requests still reach Telegram. If you message such a conversation from the dashboard or Telegram yourself, the answer to that message is relayed as usual. Both the hub and the Codex adapter need this version; `codex run` from an older version does not mark its conversations. A conversation started by a [routine](#routines) does not show at all; its run in the list tells how it goes.
- Messages you send show up in Codex prefixed with `[claude-alarm · Dashboard]` or `[claude-alarm · Telegram]`. If Codex is idle they start a new task; if it is working they join the current task and Codex reads them after its current step (you get a **Queued** notice). While Codex waits for an approval or for your answer, messages are not delivered; answer that first.
- Images work the same way: paste, drag & drop or 📎 on the dashboard, or send a photo to the Telegram bot (PNG, JPEG, GIF or WebP). The Codex adapter must run on the same PC as the hub to read them.
- Approvals for commands, file changes and MCP tools can be answered from the dashboard or Telegram with the choices Codex offers (for example **Allow once**, **Always allow this command**, **Cancel task**). Whoever answers first wins, in Codex or here; the other buttons close as **Resolved**, which does not say what was chosen. Buttons from before a hub or adapter restart show **Expired**; if Codex is still waiting, a new request appears.
- After updating claude-alarm, reload open dashboard tabs so they pick up the changes.
- Questions Codex asks during a task (app-server 0.160) show as questions on the dashboard and with buttons on Telegram (see [Questions](#questions)); the answer goes back into that task, or starts a new one if it has ended. Questions Codex asks through `requestUserInput` still have to be answered in Codex; claude-alarm tells you one is waiting.
- A conversation is followed only while Codex is working on it, so a closed Codex window drops off the dashboard about a minute later. If a reply could not be picked up, you get a **Reply not relayed** warning; read it in the Codex window. Conversations created from the dashboard are the exception (below).
- If Codex runs on another PC, run `claude-alarm codex start` there. It reads the hub address and token from that PC's `~/.claude-alarm/config.json` (`hub.host`, `hub.port`, `hub.token`) or from `CLAUDE_ALARM_HUB_HOST`, `CLAUDE_ALARM_HUB_PORT` and `CLAUDE_ALARM_HUB_TOKEN`; the remote-hub answers you give `claude-alarm init` go only into that project's `.mcp.json` and do not apply here. `codex start` says whether it reached Codex and the hub. Keep claude-alarm at the same version on both PCs; an older hub cannot show Codex's choices.
- Only one Codex adapter runs per user. A second one finds the first and stops (`codex start` says `already running`); an adapter the hub starts waits instead and takes over shortly after the other one stops. `claude-alarm codex stop` stops the adapter that is running now. If that was the hub's own adapter, it stays stopped until you turn **Codex (GPT)** off and on in Settings or restart the hub. To turn Codex off for good, turn that switch off, or use `codex disable` and restart the hub. claude-alarm 1.2.0 and earlier tracked the adapter in `~/.claude-alarm/codex.pid`; that file is no longer used, and `codex start` and `codex status` point it out if it names a running process.
- **New Codex conversation from the dashboard**: click **New**. The Codex part appears only when a Codex adapter is connected to a running Codex daemon. Pick the PC if more than one is connected, type a folder on that PC or pick one of its recent Codex folders, and click **Create**. The new session is selected; send the first instruction from the message box.
- Conversations created this way run with **full access and no approval prompts** (`danger-full-access`, approval policy `never`): Codex can run any command on that PC.
- They stay on the dashboard until you close them with the session's **×** button (tap it, then tap **Close?** again). Closing only lets go of the conversation: it stays in Codex's history and can be continued in Codex. If Codex is still working, the task finishes first and the session drops off about a minute later. When the hub restarts, an adapter started by the hub restarts with it and these conversations drop off about a minute later.

## agy Sessions (Antigravity CLI)

claude-alarm can show Antigravity CLI (`agy`) windows on the dashboard, next to your Claude and Codex sessions.

On the hub PC, open the dashboard and turn on **Settings → General → Gemini (agy)** (see [Settings](#settings)). Or use the CLI:

```bash
claude-alarm agy install
```

Then restart open agy windows. Both do the same: they add claude-alarm to three files under `~/.gemini` and keep everything else in them (existing files are first copied to `.bak`; npx copies are refused; a file that is not valid JSON stops the change before anything is written):

- `config/mcp_config.json`: an MCP server `claude-alarm` that runs `node <claude-alarm>/dist/cli.js serve --agent agy`
- `config/hooks.json`: a hook named `claude-alarm` for `SessionStart`, `PreInvocation` and `Stop`
- `antigravity-cli/settings.json`: the permission rule `mcp(claude-alarm/*)`, so agy can call claude-alarm's tools without asking

The paths are absolute, and they include the Node that ran the install (the hub's Node when you use the switch). If claude-alarm or Node moves (for example npm reinstalls it elsewhere, or a different Node version manager path), run `claude-alarm agy install` again, or restart the hub and turn the switch off and on. If the claude-alarm Hub was started before this version, restart it (`claude-alarm hub stop`, then `claude-alarm hub start -d`); an older Hub shows agy sessions without the mark, has no hook route and drops dashboard messages silently.

- Every agy window appears as a session named after its folder, marked **agy**. It shows as working while agy calls the model and as idle when the turn has fully ended (this comes from the hooks).
- agy can call `notify`, `reply` and `status`, so its notifications reach the dashboard, desktop and Telegram. A turn that ends with an error sends an **agy turn ended with an error** warning.
- The dashboard and Telegram cannot send messages or images to agy sessions yet; the input box is locked. Answer in the agy terminal.
- Gemini's 5-hour and weekly usage shows under Usage (see [Usage limits](#usage-limits)).
- `claude-alarm gemini run --brief <file|->` hands a task to agy headless and prints the result as JSON; `claude-alarm gemini run --help` explains each option, the result JSON and the exit codes. The run shows as a `gemini run` session on the dashboard, and its notices stay there instead of going to the desktop or Telegram. When a [routine](#routines) calls Gemini this way, no session shows; its run in the list tells how it goes.
- Turning the switch off, or `claude-alarm agy uninstall`, removes only claude-alarm's entries from the three files; restart open agy windows afterwards.

## Permission Relay

Approve or deny Claude's tool calls remotely — from the dashboard or your phone — without `--dangerously-skip-permissions`.

When Claude wants to run a tool (Bash, Write, Edit, etc.), a permission request appears above the message box of its session with **Allow / Deny** buttons, and in the notifications while you are not looking at that session.

- **Enter** allows and **Esc** denies the oldest request of the session you are looking at, but only while the message box is empty and has no image, the focus is not on another button, link or list, and the buttons of that request are in view. With text in the box, **Enter** sends it. The buttons show **(Enter)** and **(Esc)** while the keys work.
- A request you answered in Claude's terminal goes away by itself. With several requests open at once, one that you answered there stays until you have answered all of them, or until you click **Already answered** on it. If a single request stays (for example because the session runs an older claude-alarm), **Already answered** clears it and sends nothing to the session.
- Works with Claude Code **v2.1.81+**
- No extra setup needed — automatically enabled
- Local terminal prompt stays open; whichever answer arrives first (local or dashboard) is applied
- The preview shows every argument Claude Code passes on: Bash commands as `$ command`, edits with `-` and `+`. Claude Code itself (2.1.211 and later) shortens every run of spaces to a single one, so indentation is not shown as it is, and leaves out the middle of an argument that is longer than 3,500 characters. In a request that was cut this way, line breaks and backslashes show as `\n` and `\\`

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
- A photo that replies to a routine's talk goes to that routine; in an approval, only its caption is used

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
