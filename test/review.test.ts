/* Intent: picks are seen before sending, a missing required answer is named, a default applies and a dangerous choice asks once more. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { OWNER } from './fake-telegram.ts';
import { world, type World } from './helpers.ts';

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
  // It names the choice that is dangerous, not the button that sends: a rehearsal of the first release found it did.
  assert.ok(it.fake.texts().some((t) => t.startsWith('“All of them” is marked as dangerous. Send it anyway?')), last());
  assert.equal(it.service.core.ctx.store.get<{ status: string }>('SELECT status FROM cards WHERE id=?', asked.question_id)!.status, 'open');
  it.fake.tap('Yes, send');
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith('Sent at')), 'the sent note');

  const answered = await it.call(agent, 'collect', { question_id: asked.question_id });
  assert.deepEqual(answered.answers.branches.picked, ['All of them']);
  assert.deepEqual(answered.answers.backup, { question: 'Back up first?', answer: 'Yes', picked: ['Yes'], default_used: true });
});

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

const prompt = (it: World) => [...it.fake.chat.values()].filter((m) => m.params.reply_markup?.force_reply).at(-1)!.id;
const draftOf = (it: World, id: number) => JSON.parse(it.service.core.ctx.store.get<{ draft: string }>('SELECT draft FROM cards WHERE id=?', id)!.draft);
const fileOf = (it: World, bytes: string, name: string) => ({ document: { file_id: it.fake.stored(Buffer.from(bytes)), file_name: name, file_size: bytes.length } });

test('a file written as the answer is collected as that answer', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', { title: 'Which photo?', project: 'recipe-box', wait_seconds: 0 });
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  it.fake.tap('✎ Write your answer');
  await it.fake.until(() => it.fake.sent('sendMessage').length, 'the prompt');
  it.fake.send(OWNER, { ...fileOf(it, 'soup', 'soup.heic'), caption: 'This one' }, prompt(it));
  await it.fake.until(() => draftOf(it, asked.question_id).written.answer, 'the file to be kept');
  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'), 'the review');
  it.fake.tap('Send');
  const { answers } = await it.call(agent, 'collect', { question_id: asked.question_id, wait_seconds: 20 });
  assert.deepEqual([answers.answer.written, answers.answer.files.map((f: { name: string }) => f.name)], ['This one', ['soup.heic']]);
  assert.equal(readFileSync(answers.answer.files[0].path, 'utf8'), 'soup');
});

test('the caption of a file too large to receive replaces no answer', async () => {
  const it = await world();
  after(() => it.close());
  const card = it.service.core.host('test').ask({ origin: { tool: 'claude-code' }, title: 'Why?', questions: [{ name: 'why', label: 'Why?', kind: 'text' }] });
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  it.fake.tap('✎ Write your answer');
  await it.fake.until(() => it.fake.sent('sendMessage').length, 'the prompt');
  it.fake.send(OWNER, { text: 'Typed answer' }, prompt(it));
  await it.fake.until(() => draftOf(it, card.id).written.why, 'the typed words');
  it.fake.send(OWNER, { document: { file_id: 'large', file_name: 'backup.zip', file_size: 25 * 1024 * 1024 }, caption: 'The whole story' }, prompt(it));
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith('backup.zip is 25.0 MB')), 'the refusal');
  // A later message, so the refused one has been dealt with.
  it.fake.send(OWNER, { text: '/help' });
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith('NudgeDeck brings')), 'the help');
  assert.equal(draftOf(it, card.id).written.why.text, 'Typed answer');

  // In a plain reply the words still travel, saying the file did not.
  it.fake.send(OWNER, { document: { file_id: 'large', file_name: 'backup.zip', file_size: 25 * 1024 * 1024 }, caption: 'The whole story' }, it.fake.button('Review and send').messageId);
  await it.fake.until(() => it.service.core.host('test').card(card.id)!.replies.length, 'the reply');
  assert.equal(it.service.core.host('test').card(card.id)!.replies[0].text, 'About backup.zip, which was not received: The whole story');
});

test('a file that arrives after a later answer to its question is not added, and the owner is told', async () => {
  const it = await world();
  after(() => it.close());
  const card = it.service.core.host('test').ask({
    origin: { tool: 'claude-code' },
    title: 'Which store?',
    questions: [
      { name: 'why', label: 'Why?', kind: 'text' },
      { name: 'store', label: 'Where?', kind: 'one', writeIn: true, options: [{ value: 'phone', label: 'Phone' }] },
    ],
  });
  const host = () => it.service.core.host('test');
  const late = () => it.fake.texts().filter((t) => t === 'You answered that question again since, so this was not added.').length;
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  const writeTo = async (question: number) => {
    const before = it.fake.sent('sendMessage').length;
    it.fake.tap(question === 1 ? '✎ Write your answer' : '✎ Something else');
    await it.fake.until(() => it.fake.sent('sendMessage').length > before, 'the prompt');
    return prompt(it);
  };

  const first = await writeTo(1);
  it.fake.fail('getFile', 500, 'Internal Server Error');
  it.fake.send(OWNER, fileOf(it, 'old', 'old.txt'), first);
  await it.fake.until(() => it.fake.sent('getFile').length === 1, 'the first try');
  it.fake.send(OWNER, { text: 'Newer words' }, first);
  await it.fake.until(() => draftOf(it, card.id).written.why, 'the newer words');
  await it.restart();
  await it.fake.until(() => late() === 1, 'the word about the older file');
  assert.deepEqual(draftOf(it, card.id).written.why, { text: 'Newer words', files: [] });

  const second = await writeTo(2);
  it.fake.fail('getFile', 500, 'Internal Server Error');
  it.fake.send(OWNER, fileOf(it, 'old', 'old.txt'), second);
  await it.fake.until(() => it.fake.sent('getFile').length === 3, 'the first try');
  it.fake.tap('A · Phone');
  await it.fake.until(() => late() === 2, 'the word about the older file');
  assert.deepEqual([draftOf(it, card.id).picks.store, draftOf(it, card.id).written.store], [['phone'], undefined]);
  assert.equal(host().card(card.id)!.status, 'open');
});

test('repeated option words get values no other option uses', async () => {
  const it = await world();
  after(() => it.close());
  const agent = await it.client();
  const asked = await it.call(agent, 'ask', { title: 'Which one?', project: 'recipe-box', options: ['Go', 'Go (3)', 'Go'], wait_seconds: 0 });
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  it.fake.tap('C · Go');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === '✓ C · Go'), 'the pick');
  assert.deepEqual(it.fake.buttons().map((b) => b.text).slice(0, 3), ['A · Go', 'B · Go (3)', '✓ C · Go']);
  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'), 'the review');
  it.fake.tap('Send');
  const { answers } = await it.call(agent, 'collect', { question_id: asked.question_id, wait_seconds: 20 });
  assert.equal(answers.answer.answer, 'Go');
});

test('a long review becomes its short record although the first try fails and the question is revised', async () => {
  const it = await world();
  after(() => it.close());
  const host = it.service.core.host('test');
  const spec = {
    origin: { tool: 'claude-code' },
    title: 'Many things',
    questions: Array.from({ length: 4 }, (_, i) => ({
      name: `q${i}`,
      label: `Question ${i + 1} ${'about the importer '.repeat(60)}`,
      kind: 'one' as const,
      options: [{ value: 'yes', label: 'Yes' }],
      default: ['yes'],
    })),
  };
  const card = host.ask(spec);
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'), 'the review');
  const checks = () => [...it.fake.chat.values()].filter((m) => /Check your answers|\(continued\)/.test(m.params.text ?? ''));
  assert.ok(checks().length > 1, `${checks().length} page`);

  it.fake.fail('sendMessage', 500, 'Internal Server Error');
  const sends = it.fake.sent('sendMessage').length;
  it.fake.tap('Send');
  await it.fake.until(() => it.fake.sent('sendMessage').length > sends, 'the first try');
  host.revise(card.id, { ...spec, title: 'Many things, again' });
  await it.fake.until(() => it.fake.texts().some((t) => t.startsWith('Sent at')), 'the record');
  const [record] = it.fake.texts().filter((t) => t.startsWith('Sent at'));
  assert.match(record, /^Sent at \d\d:\d\d\nclaude-code: Many things\n1\. Yes \(default\)\n2\. Yes \(default\)/);
  assert.deepEqual(checks(), []);
});

test('a review Telegram will not delete loses its Send button when its question closes', async () => {
  const it = await world();
  after(() => it.close());
  const host = it.service.core.host('test-bridge');
  const card = host.ask({ origin: { tool: 'Infinitary' }, title: 'Which?', questions: [{ name: 'q', label: 'Which', kind: 'one', options: [{ value: 'a', label: 'One' }] }] });
  await it.fake.until(() => it.fake.buttons().length, 'the card');
  it.fake.tap(/One/);
  await it.fake.until(() => it.fake.buttons().some((b) => b.text.startsWith('✓')), 'the pick');
  it.fake.tap('Review and send');
  await it.fake.until(() => it.fake.buttons().some((b) => b.text === 'Send'), 'the review');
  it.fake.fail('deleteMessage', 400, 'Bad Request: message can\'t be deleted for everyone');

  host.close(card.id, 'Closed.');

  await it.fake.until(() => !it.fake.buttons().some((b) => b.text === 'Send'), 'the Send button to go');
});
