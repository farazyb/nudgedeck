/* Intent: a person with their own new bot gets a question from an MCP tool and answers it from the phone. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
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
