// Use a disposable home filled by voice-benchmark.mjs. Sends the long recording through the real
// engine and the real service, against the local Telegram Bot API stand-in.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { Home } from '../src/core/config.ts';
import { localSpeech } from '../src/voice/local.ts';
import { OWNER } from '../test/fake-telegram.ts';
import { world } from '../test/helpers.ts';

const input = process.argv[2];
if (!input) throw new Error('Provide the disposable benchmark home.');
const dir = resolve(input);
const home = new Home(dir);
home.saveConfig({ voice: 'local' });
const clip = readFileSync(join(dir, 'long.ogg'));
const duration = Number(readFileSync(join(dir, 'long-duration.txt'), 'utf8'));
assert.ok(duration > 600 && clip.length < 20 * 1024 * 1024);
const transcribe = localSpeech(home);
let heard;
let seconds;
const received = [];
const it = await world({
  transcribe: async (...args) => {
    const started = Date.now();
    heard = await transcribe(...args);
    seconds = (Date.now() - started) / 1000;
    return heard;
  },
  extensions: [{ name: 'voice-validation', async start(host) {
    host.listen(async (event) => { received.push(event); }, { messages: true });
  } }],
});
try {
  const id = it.fake.send(OWNER, { voice: { file_id: it.fake.stored(clip), file_size: clip.length, mime_type: 'audio/ogg', duration: Math.floor(duration) } });
  await it.fake.until(() => received.length || it.fake.texts().some((text) => text.includes('recording was kept')), 'the long recording to settle', 2 * 60 * 60 * 1000);
  assert.ok(heard?.text, it.fake.texts().join('\n'));
  assert.equal(received[0]?.kind, 'message');
  assert.ok(received[0].text.endsWith(heard.text), 'the route omitted or changed words of the engine');
  const pages = () => it.fake.sent('sendMessage').filter((m) => m.params.reply_parameters?.message_id === id && m.params.text.startsWith('What I understood\n'));
  const words = (text) => text.split(/\s+/).filter(Boolean).join(' ');
  await it.fake.until(() => words(pages().map((m) => m.params.text.slice('What I understood\n'.length)).join(' ')) === words(received[0].text), 'the whole transcript under the recording');
  writeFileSync(join(dir, 'long-heard.txt'), heard.text);
  writeFileSync(join(dir, 'long-seconds.txt'), String(seconds));
  console.log(`${duration.toFixed(1)} s of audio, transcribed in ${seconds.toFixed(1)} s, ${words(heard.text).split(' ').length} words, ${pages().length} Telegram replies.`);
} finally {
  await it.close();
}
