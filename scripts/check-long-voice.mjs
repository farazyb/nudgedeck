// Use a disposable home populated by voice-benchmark.mjs. Exercises the real
// decoder, the real service, and the local Telegram Bot API stand-in.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
const clip = readFileSync(join(dir, 'long-fa.ogg'));
const duration = Number(readFileSync(join(dir, 'long-fa-duration.txt'), 'utf8'));
assert.ok(duration > 600 && clip.length < 20 * 1024 * 1024);
const transcribe = localSpeech(home);
let decoded;
const received = [];
const it = await world({
  transcribe: async (...args) => (decoded = await transcribe(...args)),
  extensions: [{ name: 'voice-validation', async start(host) {
    host.listen(async (event) => { received.push(event); }, { messages: true });
  } }],
});
try {
  const id = it.fake.send(OWNER, { voice: { file_id: it.fake.stored(clip), file_size: clip.length, mime_type: 'audio/ogg', duration: Math.floor(duration) } });
  await it.fake.until(() => received.length || it.fake.texts().some((text) => text.includes('recording was kept')), 'the long recording to settle', 2 * 60 * 60 * 1000);
  assert.ok(decoded, it.fake.texts().join('\n'));
  assert.equal(received[0]?.kind, 'message');
  assert.equal(received[0]?.text, decoded, 'the route omitted or changed decoder output');
  const expectedTail = readFileSync(join(dir, 'long-fa-reference.txt'), 'utf8').trim().split('\n').at(-1);
  const normalize = (words) => words.normalize('NFKC').replaceAll('ي', 'ی').replaceAll('ك', 'ک').match(/[\p{L}\p{N}]+/gu) ?? [];
  const tail = new Set(normalize(decoded).slice(-40));
  const markers = [...new Set(normalize(expectedTail).filter((word) => word.length >= 5))];
  assert.ok(markers.filter((word) => tail.has(word)).length >= 2, 'the decoder did not reach the last recorded sentence');
  await it.fake.until(() => it.fake.sent('sendMessage').filter((m) => m.params.reply_parameters?.message_id === id && m.params.text.startsWith('What I understood\n')).length >= 2, 'the transcript pages');
  const pages = it.fake.sent('sendMessage').filter((m) => m.params.reply_parameters?.message_id === id && m.params.text.startsWith('What I understood\n'));
  assert.deepEqual(normalize(pages.map((m) => m.params.text.slice('What I understood\n'.length)).join(' ')), normalize(decoded));
  console.log(`${duration.toFixed(2)} seconds, ${normalize(decoded).length} words, ${pages.length} Telegram replies. The listener received the full transcript and the last sentence was checked.`);
} finally {
  await it.close();
}
