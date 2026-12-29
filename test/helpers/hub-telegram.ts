// Must stay the first import: it redirects the home directory before any src module reads it.
import { featureHub, gitRepo } from './hub-features-fixture.js';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { FlowDefinition, FlowRun } from '../../src/flow/types.js';
import type { HubServer } from '../../src/hub/server.js';
import { roleOf } from './flow-engine-fixture.js';
import { trackRemote } from './flow-job-fixture.js';
import { git } from './flow-multi-fixture.js';

export const CHAT = 1;
export const GROUP = -5;
export const WEBHOOK = 'http://webhook.invalid/';
export const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
export const telegramTo = (chatId = CHAT) => ({ enabled: true, botToken: '1:test', chatId: String(chatId) });

export type Call = { api: string; body: any; id?: number };

const chatOf = (id: number) => ({ id, type: id > 0 ? 'private' : 'group' });
export const buttonsOf = (body: any): string[] => body.reply_markup?.inline_keyboard.flat().map((b: any) => b.callback_data) ?? [];

/** The run once it is that far, also with real Git on a busy PC */
export async function waitFor<T>(read: () => T | Promise<T>, ready: (value: T) => unknown = Boolean): Promise<T> {
  const end = Date.now() + 60_000;
  let value: T;
  do {
    value = await read();
    if (ready(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < end);
  assert.fail(`timed out waiting: ${JSON.stringify(value)?.slice(0, 2000)}`);
}

/** Replaces fetch for the whole test file, so that nothing sent late by a stopping hub can leave the machine. */
export function fakeTelegram() {
  const calls: Call[] = [];
  const webhook: Array<{ title: string; message: string }> = [];
  // The getUpdates requests that are not answered yet, oldest first
  const polls: Array<(updates: object[]) => void> = [];
  let messageId = 100;

  globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
    const url = String(input);
    let body: any = {};
    if (init?.body instanceof FormData) {
      for (const [name, value] of init.body) body[name] = typeof value === 'string' ? value : { name: value.name, text: await value.text() };
    } else if (init?.body) body = JSON.parse(String(init.body));
    if (url === WEBHOOK) {
      webhook.push(body);
      return new Response('{}');
    }
    assert.ok(url.startsWith('https://api.telegram.org/'), url);
    if (url.startsWith('https://api.telegram.org/file/')) return new Response(PNG);
    const call: Call = { api: url.split('?')[0].split('/').pop()!, body };
    calls.push(call);
    const answer = (result: unknown) => new Response(JSON.stringify({ ok: true, result }));
    if (call.api === 'getUpdates') return new Promise<Response>((resolve) => { polls.push((updates) => resolve(answer(updates))); });
    if (call.api === 'getFile') return answer({ file_path: 'photos/file_1.png' });
    if (call.api !== 'sendMessage' && call.api !== 'sendDocument') return answer(true);
    call.id = ++messageId;
    return answer({ message_id: call.id, chat: chatOf(Number(body.chat_id)) });
  }) as typeof fetch;

  const bodies = (api: string) => calls.filter((c) => c.api === api).map((c) => c.body);
  /** What a message shows now */
  const shown = (id: number): any => {
    const call = calls.findLast((c) => (c.api === 'sendMessage' && c.id === id) || (c.api === 'editMessageText' && c.body.message_id === id));
    assert.ok(call, `no message ${id}`);
    return call.body;
  };
  const botOf = (hub: HubServer) => (hub as any).telegramBot;

  async function pressData(hub: HubServer, id: number, data: string, chat = CHAT): Promise<void> {
    await botOf(hub).handleCallbackQuery({ id: 'q', data, from: { id: chat }, message: { message_id: id, chat: chatOf(chat) } });
  }

  let incoming = 1000;
  return {
    calls, webhook, polls, bodies, shown, botOf, pressData,
    reset(): void {
      calls.length = 0;
      webhook.length = 0;
      polls.length = 0;
    },
    texts: (): string[] => bodies('sendMessage').map((b) => b.text),
    toasts: (): Array<string | undefined> => bodies('answerCallbackQuery').map((b) => b.text),
    /** The numbers of the messages sent with buttons of one kind, oldest first */
    screens: (kind: 'ra' | 'rc'): number[] =>
      calls.filter((c) => c.api === 'sendMessage' && buttonsOf(c.body)[0]?.startsWith(`${kind}:`)).map((c) => c.id!),
    /** Presses a button that the message shows now, named by the end of its callback data */
    async press(hub: HubServer, id: number, action: string, chat = CHAT): Promise<void> {
      const data = buttonsOf(shown(id)).find((d) => d.endsWith(`:${action}`));
      assert.ok(data, `no button "${action}" on: ${shown(id).text}`);
      await pressData(hub, id, data, chat);
    },
    async reply(hub: HubServer, to: number, content: { text?: string; caption?: string; photo?: boolean }, chat = CHAT): Promise<void> {
      const { photo, ...words } = content;
      await botOf(hub).handleIncomingMessage({
        message_id: ++incoming, chat: chatOf(chat), ...words,
        ...(photo && { photo: [{ file_id: 'sample', file_unique_id: 'sample', width: 1, height: 1, file_size: PNG.length }] }),
        reply_to_message: { message_id: to },
      });
    },
    /** Until no approval or conversation message is being worked on */
    idle: (hub: HubServer) => waitFor(() => (hub as any).approvals.lines.size + (hub as any).chats.lines.size, (n) => n === 0),
  };
}

/**
 * A hub with a real repository that follows a bare remote. Only the AI and Telegram are fake: an implementation writes a file,
 * and the AI task of the push step pushes.
 */
export function routineHub(t: TestContext, telegram: ReturnType<typeof fakeTelegram>, port: number, def: FlowDefinition) {
  telegram.reset();
  const fx = featureHub(t, port);
  gitRepo(fx.repo);
  for (const [key, value] of [['user.name', 'test'], ['user.email', 'test@example.invalid'], ['commit.gpgsign', 'false']]) {
    git(fx.repo, 'config', key, value);
  }
  const bare = trackRemote({ root: fx.dir, paths: { repo: fx.repo } }, 'repo');
  fs.writeFileSync(path.join(fx.dir, 'definitions.json'), JSON.stringify([def]));
  let built = 0;
  fx.agent.script = (req) => {
    if (roleOf(req) === 'implement') fs.writeFileSync(path.join(req.cwd, 'work.txt'), `work ${++built}\n`);
    if (roleOf(req) === 'job' && req.brief.includes('push 단계에서 할 일')) git(req.cwd, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    return undefined;
  };

  const start = (settings = telegramTo()) => fx.start({ config: {
    language: 'en', flow: { ...fx.flowConfig, allowAiWork: true }, webhooks: [{ url: WEBHOOK }], telegram: settings,
  } });
  /** The entries the hub has saved of the approval or conversation messages */
  const stored = (kind: 'approvals' | 'chats'): Array<Record<string, any>> => {
    const file = path.join(fx.dir, `telegram-${kind}.json`);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).messages : [];
  };
  const run = (id: string) => fx.run(id);
  /** The run once it waits at the step */
  const stopAt = (id: string, nodeId: string, after = 0): Promise<FlowRun> =>
    waitFor(() => run(id), (r) => (r.steps[nodeId].pause?.visit ?? 0) > after);
  const ended = (id: string): Promise<FlowRun> => waitFor(() => run(id), (r) => r.status === 'done');
  /** The number of the message of one kind, once it is saved and can take a press or a reply */
  async function sent(kind: 'approvals' | 'chats', nth = 0): Promise<number> {
    const screens = await waitFor(() => telegram.screens(kind === 'approvals' ? 'ra' : 'rc'), (list) => list.length > nth);
    await waitFor(() => stored(kind), (list) => list.some((m) => m.messageId === screens[nth]));
    return screens[nth];
  }
  /** Fails if a request to Telegram or a saved file of the messages names one of the folders, the bare remote among them. */
  function assertNotTold(...folders: string[]): void {
    const files = ['approvals', 'chats'].map((kind) => path.join(fx.dir, `telegram-${kind}.json`)).filter((file) => fs.existsSync(file));
    const told = [...telegram.calls.map((c) => JSON.stringify(c.body)), ...files.map((file) => fs.readFileSync(file, 'utf8'))]
      .join('\n').toLowerCase();
    const all = [fx.dir, bare, ...folders];
    for (const folder of [...all, ...all.filter((f) => fs.existsSync(f)).map((f) => fs.realpathSync.native(f))]) {
      // As it is, as JSON writes it and with the slashes Git uses
      for (const form of [folder, JSON.stringify(folder).slice(1, -1), folder.replaceAll('\\', '/')]) {
        assert.equal(told.includes(form.toLowerCase()), false, form);
      }
    }
  }
  return { fx, bare, start, stored, stopAt, ended, sent, assertNotTold };
}
