import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startService, type ServiceOptions } from '../src/cli/service.ts';
import { Home } from '../src/core/config.ts';
import type { Renderer } from '../src/core/context.ts';
import { startPairing } from '../src/core/owner.ts';
import { FakeTelegram, OWNER, TOKEN } from './fake-telegram.ts';

const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==', 'base64');

/** For tests of what happens around drawing: one picture and a place for each question's buttons. */
export const plainRenderer: Renderer = {
  async draw(spec, folder) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, '1.png'), PIXEL);
    return [
      { t: 'picture', file: '1.png', width: 1, height: 1 },
      ...(spec.questions ?? []).map((q) => ({ t: 'question' as const, name: q.name })),
      { t: 'actions' as const },
    ];
  },
  async close() {},
};

export interface World {
  fake: FakeTelegram;
  home: Home;
  service: Awaited<ReturnType<typeof startService>>;
  logs: string[];
  restart(): Promise<void>;
  /** A tool connected with the key made for `name`; `claims` is what it says about itself. */
  client(name?: string, claims?: string): Promise<Client>;
  call(client: Client, tool: string, input: object): Promise<any>;
  close(): Promise<void>;
}

export async function world(options: ServiceOptions & { paired?: boolean } = {}): Promise<World> {
  const fake = await FakeTelegram.start();
  const home = new Home(mkdtempSync(join(tmpdir(), 'nudgedeck-test-')));
  home.saveConfig({ apiBase: fake.url, port: 0 });
  home.saveToken(TOKEN);
  const logs: string[] = [];
  const clients: Client[] = [];
  const settings: ServiceOptions = { renderer: plainRenderer, log: (line) => logs.push(line), pollSeconds: 1, ...options };
  const it: World = {
    fake,
    home,
    logs,
    service: await startService(home, settings),
    async restart() {
      await it.service.close();
      it.service = await startService(home, settings);
    },
    async client(name = 'claude-code', claims = name) {
      const client = new Client({ name: claims, version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${it.service.port}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${home.toolKey(name)}` } },
        }),
      );
      clients.push(client);
      return client;
    },
    async call(client, tool, input) {
      const result = await client.callTool({ name: tool, arguments: input as Record<string, unknown> }, { timeout: 30_000 });
      const text = (result.content as { text: string }[])[0].text;
      if (result.isError) throw new Error(text);
      return JSON.parse(text);
    },
    async close() {
      await Promise.all(clients.map((c) => c.close()));
      await it.service.close();
      await fake.stop();
      rmSync(home.dir, { recursive: true, force: true });
    },
  };
  if (options.paired !== false) {
    const { code } = startPairing(it.service.core.ctx.store, Date.now());
    fake.send(OWNER, { text: `/start ${code}` });
    await fake.until(() => fake.texts().some((t) => t.includes('You are now the owner')), 'the welcome');
    fake.calls.length = 0;
    fake.chat.clear();
  }
  return it;
}

/**
 * Answers the questions setup asks after the look. Browsers and agent tools differ across computers,
 * so any question without an answer in `answers` gets "n": a test installs nothing.
 */
export async function answerSetup(fake: FakeTelegram, screen: () => string, write: (text: string) => void, answers: [question: string, answer: string][]): Promise<void> {
  const asked = /Download a small Chromium[^?]*\?|Download the local speech engine[^?]*\?|Install the NudgeDeck [^?]*\?|Use Telegram’s local Bot API server\?|Connect your Infinitary cards[^?]*\?|Start NudgeDeck automatically when you log in\?/;
  for (let seen = 0; ;) {
    await fake.until(() => asked.test(screen().slice(seen)), 'the next setup question');
    const next = asked.exec(screen().slice(seen))!;
    seen += next.index + next[0].length;
    write(answers.find(([question]) => next[0].includes(question))?.[1] ?? 'n\n');
    if (next[0].includes('when you log in')) return;
  }
}
