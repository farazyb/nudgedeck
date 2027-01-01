import { basename } from 'node:path';
import type { Answer, CardSpec } from '../core/model.ts';
import { redact } from '../core/redact.ts';
import { allowWords } from './rules.ts';

export const WAIT_SECONDS = 3600;
export const HOOK_PATH = '/native-hook';
export const MODE_PATH = '/codex-mode';
export const MODE_KEY = 'nudgedeck-codex-mode';
export const AGENTS = ['claude-code', 'codex'] as const;
export type Agent = typeof AGENTS[number];
export const hookKey = (agent: Agent): string => `nudgedeck-hook-${agent}`;
export const CLAUDE_CLOSE = ['PostToolUse', 'PostToolUseFailure', 'Interrupt', 'UserPromptSubmit', 'Stop', 'SessionEnd'] as const;

export function record(input: unknown): Record<string, unknown> | undefined {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
}

const escape = (text: string): string => redact(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const decision = (data: object): object => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: data } });

export interface NativeCard {
  spec: CardSpec;
  decide(answer: Answer): object | undefined;
}

export function nativeCard(agent: Agent, event: Record<string, unknown>): NativeCard | undefined {
  const name = event.tool_name;
  const input = event.tool_input;
  if (typeof name !== 'string' || !name || input === undefined) return;
  const origin = { tool: agent === 'claude-code' ? 'Claude Code' : 'Codex', project: typeof event.cwd === 'string' ? redact(basename(event.cwd)) : undefined };
  if (name === 'AskUserQuestion') {
    if (agent !== 'claude-code') return;
    const args = record(input);
    if (!args || !Array.isArray(args.questions) || !args.questions.length) return;
    const parsed = args.questions.map((q: unknown) => {
      const object = record(q);
      if (!object || typeof object.question !== 'string' || !object.question || !Array.isArray(object.options)) return;
      const choices = object.options.map((o: unknown) => record(o));
      if (choices.some((o) => !o || typeof o.label !== 'string' || !o.label)) return;
      return { text: object.question, header: typeof object.header === 'string' ? object.header : '', many: object.multiSelect === true, choices: choices as { label: string; description?: unknown }[] };
    });
    if (parsed.some((q) => !q)) return;
    const questions = parsed.flatMap((q) => q ? [q] : []);
    if (new Set(questions.map((q) => q.text)).size !== questions.length) return;
    return {
      spec: {
        origin, title: 'Claude Code question',
        body: `<p>You can also answer in Claude Code on the computer.</p>${questions.map((q, i) =>
          `${q.header ? `<p><strong>${escape(q.header)}</strong></p>` : ''}<nd-question name="q${i}"></nd-question>`,
        ).join('')}`,
        questions: questions.map((q, i) => ({
          name: `q${i}`, label: redact(q.text), kind: q.many ? 'many' : 'one', required: true, writeIn: true,
          options: q.choices.map((o, j) => ({ value: `${j}`, label: redact(o.label), description: typeof o.description === 'string' ? redact(o.description) : undefined })),
        })),
      },
      decide(answer) {
        if (answer.action !== 'send') return;
        const entries: [string, string][] = [];
        for (const [i, q] of questions.entries()) {
          const field = answer.fields[`q${i}`];
          if (!field || field.files?.length || (!q.many && field.values.length > 1)) return;
          const values = field.values.map((n) => /^(0|[1-9]\d*)$/.test(n) ? q.choices[Number(n)]?.label : undefined);
          if (values.some((v) => !v)) return;
          const text = [...values, field.text?.trim()].filter(Boolean).join(', ');
          if (!text) return;
          entries.push([q.text, text]);
        }
        return decision({ behavior: 'allow', updatedInput: { ...args, answers: Object.fromEntries(entries) } });
      },
    };
  }
  // These tools require special updated input. Don't send an approval we cannot encode.
  if (agent === 'claude-code' && ['ExitPlanMode', 'Monitor'].includes(name)) return;
  // Only what can be said in words is offered, so a tap never saves something the card did not show.
  const suggestions = (agent === 'claude-code' && Array.isArray(event.permission_suggestions) ? event.permission_suggestions.map(record) : []).flatMap((entry) => {
    const allows = allowWords(entry, escape);
    return entry && allows ? [{ entry, allows }] : [];
  });
  const always = (i: number): string => suggestions.length === 1 ? 'Always allow' : `Always allow: choice ${i + 1}`;
  // The card highlights its first bold words; among several choices that would favor one, so those are quoted.
  const named = (i: number): string => suggestions.length === 1 ? `<strong>${always(i)}</strong>` : `“${always(i)}”`;
  const args = record(input);
  const description = typeof args?.description === 'string' ? `<p>${escape(args.description)}</p>` : '';
  const command = name === 'Bash' && typeof args?.command === 'string' ? args.command : undefined;
  // Put the reason before the command, and retain every additional argument shown for approval.
  const data = args ? Object.fromEntries(Object.entries(args).filter(([key]) => !(description && key === 'description') && !(command !== undefined && key === 'command'))) : undefined;
  const code = command === undefined ? '' : `<pre>${escape(command)}</pre>`;
  const details = !data || Object.keys(data).length ? `<pre>${escape(JSON.stringify(data ?? input, null, 2))}</pre>` : '';
  const where = agent === 'claude-code'
    ? '<p>You can also answer in Claude Code on the computer.</p>'
    : '<p>Codex is waiting for Telegram. Send /here to answer on the computer instead.</p>';
  return {
    spec: {
      origin, title: command === undefined ? `Permission to use ${redact(name)}` : 'Allow this command?',
      body: `${description}${code}${details}${where}${suggestions.map(({ allows }, i) =>
        `<p>${named(i)} lets Claude Code do this without asking again:</p>${allows}`).join('')}`,
      actions: [
        { id: 'allow', label: 'Allow once' }, { id: 'deny', label: 'Deny' },
        ...suggestions.map((_, i) => ({ id: `rule-${i}`, label: always(i), danger: true })),
      ],
    },
    decide(answer) {
      if (answer.action === 'allow') return decision({ behavior: 'allow' });
      if (answer.action === 'deny') return decision({ behavior: 'deny', message: 'Denied by the owner in Telegram.' });
      const match = /^rule-(0|[1-9]\d*)$/.exec(answer.action);
      const rule = match && suggestions[Number(match[1])];
      if (rule) return decision({ behavior: 'allow', updatedPermissions: [rule.entry] });
    },
  };
}
