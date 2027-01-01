/* Intent: a person with their own new bot gets a question from an MCP tool and answers it from the phone. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { OwnerEvent } from '../src/core/extension.ts';
import { OWNER } from './fake-telegram.ts';
import { world } from './helpers.ts';

test('a question asked over MCP is answered from Telegram and collected', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', {
    title: 'Ship it?',
    project: 'recipe-box',
    options: [{ label: 'Yes', recommended: true }, 'No'],
    wait_seconds: 0,
  });
  assert.equal(asked.status, 'waiting');
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  assert.deepEqual(
    it.fake.buttons().map((b) => b.text),
    ['A · Yes', 'B · No', '✎ Something else', 'Review and send'],
  );

  it.fake.tap('A · Yes');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === '✓ A · Yes'), 'the pick to show');
  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'), 'the review');
  assert.match(it.fake.texts().at(-1)!, /Check your answers\nrecipe-box · claude-code: Ship it\?\n\n1\. Choose one\n→ Yes/);
  it.fake.tap('Send');
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith('Sent at')), 'the sent note');

  const answered = await it.call(agent, 'collect', { question_id: asked.question_id });
  assert.equal(answered.status, 'answered');
  assert.deepEqual(answered.answers.answer.picked, ['Yes']);
  // Nothing confirms that the reply carrying the answer arrived, so the card claims only that it was sent.
  const note = () => JSON.stringify([...it.fake.chat.values()].find((m) => m.params.rich_message)!.params);
  await it.fake.until(() => note().includes(' at ') && note().includes('claude-code at'), 'the note under the card');
  assert.match(note(), /Answered from Telegram at \d\d:\d\d\. Sent back to claude-code at \d\d:\d\d\./);
});

// AGENTS.md: anything specific to one tool stays behind the extension interface.
test('a button that only works on the computer names the tool that asked, and answers nothing', async (t) => {
  const events: OwnerEvent[] = [];
  const it = await world({ extensions: [{ name: 'night-desk', async start(host) {
    host.listen(async (event) => { events.push(event); });
    host.command('shift', 'Show the shift change', async () => {
      host.ask({ origin: { tool: 'Night desk', project: 'Harbour' }, title: 'The shift change is ready', actions: [{ id: 'open', label: 'Open the plan', requiresDesktop: true }] });
    });
  } }] });
  t.after(() => it.close());
  it.fake.send(OWNER, { text: '/shift' });
  await it.fake.until(() => it.fake.buttons().length, 'the shift card');
  it.fake.tap('Open the plan');
  await it.fake.until(() => it.fake.sent('answerCallbackQuery').length, 'the notice');
  assert.equal(it.fake.sent('answerCallbackQuery')[0].params.text, 'Use this button in Night desk’s window. Nothing was sent.');
  assert.deepEqual(events, []);
  assert.equal(it.fake.buttons().length, 1);
});
