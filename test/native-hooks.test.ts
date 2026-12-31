/* Intent: NUDG-4's native prompts use the owner chat, fall back without a decision, and stay isolated across tools. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setCodexMode } from '../src/hooks/client.ts';
import { HOOK_PATH, hookKey } from '../src/hooks/protocol.ts';
import { OWNER } from './fake-telegram.ts';
import { world, type World } from './helpers.ts';

const question = 'Which shape should the export take?';
// From the Claude Code stand-in model used to exercise the approved question flow.
const questions = [{ question, header: 'Export', options: [{ label: 'One file', description: 'Simple' }, { label: 'One per day', description: 'Split' }], multiSelect: false }];
const bash = { session_id: 'export-session', cwd: '/projects/recipe-box', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm run lint', description: 'Check the export code' } };
const call = async (it: World, tool: string, event: object, signal?: AbortSignal): Promise<unknown> => {
  const response = await fetch(`http://127.0.0.1:${it.service.port}${HOOK_PATH}`, {
    method: 'POST', headers: { authorization: `Bearer ${it.home.toolKey(tool)}` }, body: JSON.stringify(event), signal,
  });
  return response.json();
};
const claude = hookKey('claude-code');
const codex = hookKey('codex');
const output = (decision: object) => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } });
const button = async (it: World, text: string | RegExp) => {
  await it.fake.until(() => it.fake.buttons().some((b) => typeof text === 'string' ? b.text === text : text.test(b.text)), String(text));
  return it.fake.button(text);
};

test('Claude Code gets the owner’s native answer while Codex gets its own approval through the same chat', async (t) => {
  const it = await world({ hookWaitMs: 4000 });
  t.after(() => it.close());
  assert.deepEqual(await call(it, codex, bash), {}, 'Codex starts at here');
  assert.deepEqual(await call(it, 'claude-code', bash), {}, 'an MCP key is not a native hook key');
  assert.deepEqual(it.service.core.host('native-hooks').openCards(), []);
  it.fake.send(OWNER, { text: '/away' });
  await it.fake.until(() => it.fake.texts().includes('Codex approvals go to Telegram while you are away.'), 'away mode');
  const approval = call(it, codex, bash);
  const ask = call(it, claude, { ...bash, tool_name: 'AskUserQuestion', tool_input: { questions } });
  const choice = await button(it, /One per day/);
  it.fake.press(choice.data, choice.messageId);
  it.fake.tap((await button(it, 'Review and send')).text);
  it.fake.tap((await button(it, 'Send')).text);
  it.fake.tap((await button(it, 'Allow once')).text);
  assert.deepEqual(await ask, output({ behavior: 'allow', updatedInput: { questions, answers: { [question]: 'One per day' } } }));
  assert.deepEqual(await approval, output({ behavior: 'allow' }));
});

test('Claude Code returns only the selected supplied allow rule, and only after confirmation', async (t) => {
  const it = await world({ hookWaitMs: 4000 });
  t.after(() => it.close());
  const suggestion = { type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'npm run lint' }] };
  const asked = call(it, claude, { ...bash, permission_suggestions: [suggestion, { type: 'setMode', mode: 'auto', destination: 'session' }] });
  it.fake.tap((await button(it, 'Always allow')).text);
  await button(it, 'Yes, Always allow');
  assert.equal(it.service.core.host('native-hooks').openCards().length, 1);
  assert.equal(it.fake.buttons().filter((b) => b.text.startsWith('Always allow')).length, 1);
  it.fake.tap('Yes, Always allow');
  assert.deepEqual(await asked, output({ behavior: 'allow', updatedPermissions: [suggestion] }));
});

test('Claude Code completion and interruption close the matching card without deciding', async (t) => {
  const it = await world({ hookWaitMs: 4000 });
  t.after(() => it.close());
  for (const hook_event_name of ['PostToolUse', 'Interrupt', 'UserPromptSubmit', 'Stop']) {
    const request = call(it, claude, bash);
    const host = it.service.core.host('native-hooks');
    await it.fake.until(() => host.openCards().length, 'new approval');
    const [id] = host.openCards();
    await call(it, claude, { ...bash, hook_event_name });
    assert.deepEqual(await request, {});
    assert.equal(host.card(id)?.status, 'closed');
    assert.match(host.card(id)?.closedNote ?? '', /on the computer/);
  }
});

test('switching to here releases pending Codex requests and leaves Claude Code waiting', async (t) => {
  const it = await world({ hookWaitMs: 4000 });
  t.after(() => it.close());
  assert.match(await setCodexMode(it.home, 'away'), /while you are away/);
  const claudeResult = call(it, claude, bash);
  const codexResult = call(it, codex, bash);
  const host = it.service.core.host('native-hooks');
  await it.fake.until(() => host.openCards().length === 2, 'two pending requests');
  it.fake.send(OWNER, { text: '/here' });
  assert.deepEqual(await codexResult, {});
  assert.deepEqual(host.openCards().map((id) => host.card(id)?.spec.origin.tool), ['Claude Code']);
  await it.fake.until(() => it.fake.buttons().filter((b) => b.text === 'Deny').length === 1, 'only Claude Code buttons remain');
  const deny = await button(it, 'Deny');
  it.fake.press(deny.data, deny.messageId);
  assert.deepEqual(await claudeResult, output({ behavior: 'deny', message: 'Denied by the owner in Telegram.' }));
});

test('a lost hook connection, a timeout and a service restart leave no actionable native card', async (t) => {
  const it = await world({ hookWaitMs: 500 });
  t.after(() => it.close());
  const host = () => it.service.core.host('native-hooks');
  const abort = new AbortController();
  const lost = call(it, claude, bash, abort.signal);
  await it.fake.until(() => host().openCards().length, 'approval before disconnect');
  abort.abort();
  await assert.rejects(lost, { name: 'AbortError' });
  await it.fake.until(() => !host().openCards().length, 'lost connection to close the card');
  assert.deepEqual(await call(it, claude, bash), {});
  assert.deepEqual(host().openCards(), []);
  const stopped = call(it, claude, bash).then((value) => value, () => undefined);
  await it.fake.until(() => host().openCards().length, 'approval before shutdown');
  const [id] = host().openCards();
  await it.restart();
  const result = await stopped;
  assert.ok(result === undefined || JSON.stringify(result) === '{}');
  assert.equal(host().card(id)?.status, 'closed');
});

// Intent: a question Telegram refuses must leave the owner the real reason, not a timeout.
test('a request Telegram refuses returns no decision and keeps the refusal as its reason', async (t) => {
  const it = await world({ hookWaitMs: 4000 });
  t.after(() => it.close());
  const host = it.service.core.host('native-hooks');
  for (const method of ['sendRichMessage', 'sendPhoto', 'sendMessage']) it.fake.fail(method, 400, 'Bad Request: not today');
  const asked = call(it, claude, bash);
  await it.fake.until(() => host.openCards().length, 'new approval');
  const [id] = host.openCards();
  assert.deepEqual(await asked, {});
  assert.equal(host.card(id)?.status, 'closed');
  assert.match(host.card(id)?.closedNote ?? '', /^Telegram refused this question/);
});
