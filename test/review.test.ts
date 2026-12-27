/* Intent: picks are seen before sending, a missing required answer is named, a default applies and a dangerous choice asks once more. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { OWNER } from './fake-telegram.ts';
import { world } from './helpers.ts';

test('review names what is missing, uses a default and asks once more before a dangerous choice', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', {
    title: 'Clean up',
    project: 'recipe-box',
    questions: [
      { name: 'branches', question: 'Which branches?', options: ['Merged ones', { label: 'All of them', danger: true }] },
      { name: 'backup', question: 'Back up first?', options: ['Yes', 'No'], default: 'Yes', required: false },
    ],
    wait_seconds: 0,
  });
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  const last = () => it.fake.texts().at(-1)!;

  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.texts().length, 'the review');
  assert.match(last(), /Missing: question 1 “Which branches\?” is required\./);
  assert.match(last(), /2\. Back up first\?\n→ \(default\) Yes/);
  assert.deepEqual(it.fake.buttons().filter((b) => b.data.startsWith('y:')), []);

  it.fake.tap('B · All of them');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'), 'Send to appear');
  it.fake.tap('Send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Yes, send'), 'the second question');
  assert.equal(it.service.core.ctx.store.get<{ status: string }>('SELECT status FROM cards WHERE id=?', asked.question_id)!.status, 'open');
  it.fake.tap('Yes, send');
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith('Sent at')), 'the sent note');

  const answered = await it.call(agent, 'collect', { question_id: asked.question_id });
  assert.deepEqual(answered.answers.branches.picked, ['All of them']);
  assert.deepEqual(answered.answers.backup, { question: 'Back up first?', answer: 'Yes', picked: ['Yes'], default_used: true });
});

/* Intent, from the review: several picks and written words are checked and sent together, and a default is used only for a question left alone. */
test('several picks and written words are reviewed, sent and collected as chosen', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', {
    title: 'Plan dinner',
    project: 'recipe-box',
    questions: [
      { name: 'sides', question: 'Which sides?', options: ['Soup', 'Salad', { label: 'Everything', danger: true }], multiple: true, default: 'Soup' },
      { name: 'when', question: 'When?', options: ['Today', 'Friday'], default: 'Today' },
    ],
    wait_seconds: 0,
  });
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  it.fake.tap('☐ B · Salad');
  it.fake.tap('☐ C · Everything');
  it.fake.tap('✎ Something else');
  await it.fake.until(() => it.fake.texts().some((t) => t.includes('Write your answer to question 2')), 'the writing prompt');
  const prompt = [...it.fake.chat.values()].find((m) => m.params.text?.includes('Write your answer to question 2'))!;
  it.fake.send(OWNER, { text: 'Saturday morning' }, prompt.id);
  await it.fake.until(
    () => it.service.core.ctx.store.get<{ draft: string }>('SELECT draft FROM cards WHERE id=?', asked.question_id)!.draft.includes('Saturday'),
    'the words to be kept',
  );

  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'), 'the review');
  const review = it.fake.texts().at(-1)!;
  assert.match(review, /1\. Which sides\?\n→ Salad; Everything\n/);
  assert.match(review, /2\. When\?\n→ written: Saturday morning/);
  assert.doesNotMatch(review, /\(default\)/);
  it.fake.tap('Send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Yes, send'), 'the second question');
  it.fake.tap('Yes, send');
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith('Sent at')), 'the sent note');

  const { answers } = await it.call(agent, 'collect', { question_id: asked.question_id });
  assert.deepEqual(answers.sides, { question: 'Which sides?', answer: 'Salad; Everything', picked: ['Salad', 'Everything'] });
  assert.deepEqual(answers.when, { question: 'When?', answer: 'written: Saturday morning', picked: [], written: 'Saturday morning' });
});

/* Intent: a replaced question can no longer be answered. */
test('a replaced card’s buttons answer nothing', async () => {
  const it = await world();
  after(() => it.close());
  const host = it.service.core.host('test-bridge');
  const spec = { origin: { tool: 'Infinitary' }, title: 'Merge it?', actions: [{ id: 'merge', label: 'Merge' }] };
  const card = host.ask(spec);
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  const old = it.fake.button('Merge');

  host.revise(card.id, { ...spec, title: 'Merge version 2?' });
  await it.fake.until(() => it.fake.buttons().some((b) => b.messageId !== old.messageId), 'the new card');
  it.fake.press(old.data, old.messageId);
  await it.fake.until(() => it.fake.sent('answerCallbackQuery').length, 'the answer to the press');

  assert.match(it.fake.sent('answerCallbackQuery')[0].params.text, /out of date/);
  assert.equal(host.card(card.id)!.status, 'open');
});
