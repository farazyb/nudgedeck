#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Owner command output envelopes and the channels here follow docs/axi-commands.md and docs/contract.json, protocol 16.
const dir = dirname(fileURLToPath(import.meta.url));
const file = join(dir, 'replay.json');
const state = JSON.parse(readFileSync(file, 'utf8'));
const [verb, channel, output, input, path] = process.argv.slice(2);
if (verb !== 'api' || output !== '--json' || (input !== undefined && input !== '--input')) process.exit(2);
if (state.problem === 'closed') {
  process.stdout.write('error: Infinitary is not open, so infinitary-axi cannot reach it\ncode: NO_CHANNEL\n');
  process.exit(1);
}
if (state.problem === 'off') {
  process.stdout.write('error: Infinitary command is off in Settings → Integrations.\ncode: REFUSED\nhelp[1]: Turn it on in Settings → Integrations; your saved notes stay\n');
  process.exit(1);
}
const args = path ? JSON.parse(readFileSync(path, 'utf8')) : [];
let value;
const append = (entry) => appendFileSync(join(dir, 'requests.jsonl'), `${JSON.stringify(entry)}\n`);
async function pause() {
  if (state.pause !== channel) return;
  const end = Date.now() + 8000;
  while (!existsSync(join(dir, 'release-media')) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
}
const card = state.cards.find((one) => one.id === args[0]);
switch (channel) {
  case 'inf:cards:places': value = { places: state.cards.map((one) => ({ id: one.id, place: { place: one.place } })), rows: [] }; break;
  case 'inf:cards:list': value = state.cards.filter((one) => one.place !== 'ended'); break;
  case 'inf:cards:past':
    append({ channel, args });
    await pause();
    value = card?.place === 'ended' ? { ...card, ending: { how: 'chose', by: 'captain', label: 'Keep the updated map', at: 1798391980606 } } : null;
    break;
  case 'inf:cards:picture':
    append({ channel, args });
    if (!/^[a-f0-9]+-[a-f0-9]{32}\.png$/.test(args[0]) || !state.pictures?.[args[0]]) {
      process.stdout.write(JSON.stringify({ error: 'That is not the name of a card picture.' }));
      process.exit(1);
    }
    await pause();
    value = state.pictures[args[0]];
    break;
  case 'inf:cards:thread': value = { cardId: args[0], messages: state.threads?.[args[0]] ?? [] }; break;
  case 'inf:cards:file': {
    const desc = card.files.find((one) => one.id === args[1]);
    const bytes = readFileSync(join(dir, 'route-file.pdf'));
    const offset = args[2];
    const data = bytes.subarray(offset, offset + 1048576).toString('base64');
    append({ channel, args });
    value = { name: desc.name, bytes: desc.bytes, sha256: desc.sha256, offset, data };
    break;
  }
  case 'inf:conversation:thread': value = { rounds: state.rounds ?? [], more: false }; break;
  case 'inf:tasks:board': value = { seq: 12, at: 1798391980606, projects: state.projects, tasks: state.tasks, links: [] }; break;
  case 'inf:cards:act':
    append({ channel, args });
    if (!card || card.place !== 'on_stack' || args[4]?.offerId !== card.offerId || args[4]?.lifecycleId !== card.lifecycleId) {
      value = { refusal: 'The card changed since you saw it. Read it again before choosing.' };
    } else {
      card.place = 'ended';
      writeFileSync(file, JSON.stringify(state));
      value = {};
    }
    break;
  case 'inf:cards:note-done':
    append({ channel, args });
    card.place = 'ended';
    writeFileSync(file, JSON.stringify(state));
    value = { ok: true };
    break;
  case 'inf:cards:reply':
    append({ channel, args });
    value = { cardId: args[0], messages: [{ id: 'reply-13', cardId: args[0], who: 'captain', text: args[1].text, at: 1798391980606 }] };
    break;
  case 'inf:converse':
  case 'inf:task:steer':
  case 'inf:task:run':
    append({ channel, args });
    value = channel === 'inf:task:run' && state.refuseTask ? { ok: false, text: 'That task has already finished.' } : { ok: true };
    if (state.holdReply) await new Promise((resolve) => setTimeout(resolve, 120_000));
    break;
  default: process.exit(2);
}
process.stdout.write(JSON.stringify({ channel, value }));
