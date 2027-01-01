/* Intent: a first-time reader saw rule data on a Claude Code permission card and could not tell what Always allow would
   permit. The card must say it in plain words. Rules and their meaning are from Claude Code's permissions documentation. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlToText } from '../src/core/render/text.ts';
import { nativeCard } from '../src/hooks/protocol.ts';

type Rule = { toolName: string; ruleContent?: unknown };
const suggest = (rules: Rule[], destination = 'localSettings') => ({ type: 'addRules', behavior: 'allow', destination, rules });
const card = (...permission_suggestions: object[]) => {
  const made = nativeCard('claude-code', {
    hook_event_name: 'PermissionRequest', cwd: '/projects/recipe-box', tool_name: 'Bash',
    tool_input: { command: 'npm run lint', description: 'Check the export code' }, permission_suggestions,
  });
  assert.ok(made);
  return { ...made, text: htmlToText(made.spec.body ?? '', () => '', () => ''), labels: made.spec.actions?.map((a) => a.label) };
};

test('each kind of allow rule reads as what Claude Code may do from then on', () => {
  const said: [tool: string, content: string | undefined, words: string, destination?: string][] = [
    ['Bash', 'npm run lint', 'Run exactly this command: npm run lint'],
    ['Bash', 'npm run *', 'Run npm run with anything after it, or nothing'],
    ['Bash', 'npm run:*', 'Run npm run with anything after it, or nothing'],
    ['Bash', 'ls*', 'Run any command that starts with ls'],
    ['Bash', 'git * main', 'Run any command of this form, where each * can be any text: git * main'],
    ['Bash', '* --help *', 'Run any command of this form, where each * can be any text: * --help *'],
    ['Bash', undefined, 'Run any command'],
    ['Bash', '*', 'Run any command'],
    ['PowerShell', 'Get-ChildItem *', 'Run Get-ChildItem with anything after it, or nothing'],
    ['Read', '//home/sam/photos/**', 'Read any file in the folder /home/sam/photos, and in the folders inside it'],
    ['Read', '//**', 'Read any file'],
    ['Read', '~/.zshrc', 'Read ~/.zshrc, and everything inside it if it is a folder'],
    ['Edit', '/src/**', 'Change any file in the folder src in this project, and in the folders inside it'],
    ['Edit', '/src/**', 'Change any file in the folder ~/.claude/src, and in the folders inside it', 'userSettings'],
    ['Read', '*.env', 'Read any file or folder that matches *.env in the folder Claude Code is working in'],
    ['WebFetch', 'domain:example.com', 'Fetch pages from example.com, and let commands in the sandbox connect there'],
    ['WebFetch', 'domain:*.example.com', 'Fetch pages from any site under example.com, and let commands in the sandbox connect there'],
    ['WebSearch', undefined, 'Search the web for anything'],
    ['mcp__github__get_issue', undefined, 'Use the tool get_issue of the MCP server github, for anything'],
    ['mcp__reports__v2__*', undefined, 'Use every tool of the MCP server reports__v2'],
    ['mcp__puppeteer', undefined, 'Use every tool of the MCP server puppeteer'],
    ['Skill', 'commit', 'Use the skill commit'],
    ['Skill', 'deploy *', 'Use the skill deploy with anything after it, and every skill grouped under that name'],
    ['FutureTool', 'mode:fast', 'Use FutureTool when it matches this rule: mode:fast'],
  ];
  for (const [toolName, ruleContent, words, destination] of said) {
    const lines = card(suggest([{ toolName, ruleContent }], destination)).text.split('\n').map((line) => line.replace(/^\W*(?=[A-Z])/, '').trim());
    assert.ok(lines.includes(words), `${toolName}(${ruleContent}): ${JSON.stringify(lines)}`);
  }
});

test('the card says where the permission is kept and shows no rule data', () => {
  const saved = { localSettings: /for this project, for you only/, projectSettings: /everyone who works on it/, userSettings: /all your projects/ };
  for (const [destination, words] of Object.entries(saved)) {
    const { text } = card(suggest([{ toolName: 'Bash', ruleContent: 'npm run lint' }], destination));
    assert.match(text, words);
    assert.doesNotMatch(text, /addRules|ruleContent|toolName|[{}]/);
  }
});

test('with several suggestions each button names its own words and sends back its own rule unchanged', () => {
  const first = suggest([{ toolName: 'Bash', ruleContent: 'npm test' }, { toolName: 'Read', ruleContent: '//srv/menus/**' }]);
  const second = suggest([{ toolName: 'Bash', ruleContent: 'npm *' }], 'userSettings');
  const { labels, text, decide } = card(first, second);
  assert.deepEqual(labels?.slice(2), ['Always allow: choice 1', 'Always allow: choice 2']);
  const at = ['Always allow: choice 1', 'exactly this command: npm test', '/srv/menus', 'Always allow: choice 2', 'Run npm with anything'].map((words) => text.indexOf(words));
  assert.ok(at.every((place, i) => place > (at[i - 1] ?? -1)), text);
  assert.deepEqual(decide({ action: 'rule-1', fields: {}, version: 1, at: 0 }), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedPermissions: [second] } } });
});

test('a rule the card cannot put in words is not offered', () => {
  assert.deepEqual(card(suggest([{ toolName: 'Bash', ruleContent: { command: 'npm test' } }])).labels, ['Allow once', 'Deny']);
});

test('markup in a rule is shown, not obeyed', () => {
  const { spec, text } = card(suggest([{ toolName: 'Bash', ruleContent: 'echo "<b>done</b>"' }]));
  assert.ok(text.includes('echo "<b>done</b>"'));
  assert.ok(!spec.body?.includes('<b>'));
});
