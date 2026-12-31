import { isDeepStrictEqual } from 'node:util';
import type { Extension } from '../core/extension.ts';
import { readBody, reply } from '../core/http.ts';
import { AGENTS, CLAUDE_CLOSE, HOOK_PATH, MODE_KEY, MODE_PATH, WAIT_SECONDS, hookKey, nativeCard, record, type Agent } from './protocol.ts';

interface Waiting {
  id: number;
  agent: Agent;
  session: string;
  name: unknown;
  input: unknown;
}

export function nativeHooks(waitMs = WAIT_SECONDS * 1000): Extension {
  return {
    name: 'native-hooks',
    async start(host) {
      for (const id of host.openCards()) host.close(id, 'The service restarted. This request is no longer waiting.');
      const pending = new Set<Waiting>();
      let away = false;
      const close = (item: Waiting, note: string): void => {
        pending.delete(item);
        // Closing again would replace the reason the core gave, such as Telegram refusing the card.
        if (host.card(item.id)?.status === 'open') host.close(item.id, note);
      };
      const switchMode = (next: boolean): string => {
        away = next;
        if (!away) for (const item of pending) {
          if (item.agent === 'codex') close(item, 'Switched to here. Answer this request in Codex.');
        }
        return away ? 'Codex approvals go to Telegram while you are away.' : 'Codex approvals stay on the computer.';
      };
      host.command('away', 'Send Codex approvals to Telegram', async () => switchMode(true));
      host.command('here', 'Keep Codex approvals on the computer', async () => switchMode(false));
      host.route(MODE_PATH, async (request, response, tool) => {
        if (tool !== MODE_KEY || request.method !== 'POST') return reply(response, {});
        const mode = (await readBody(request))?.toString();
        if (host.stopping.aborted || (mode !== 'here' && mode !== 'away')) return reply(response, {});
        reply(response, { message: switchMode(mode === 'away') });
      });
      host.route(HOOK_PATH, async (request, response, tool) => {
        const agent = AGENTS.find((name) => tool === hookKey(name));
        if (!agent || request.method !== 'POST') return reply(response, {});
        const body = await readBody(request);
        let event: Record<string, unknown> | undefined;
        try { event = body && record(JSON.parse(body.toString())); } catch { return reply(response, {}); }
        const type = event?.hook_event_name;
        const session = event?.session_id;
        if (!event || !session || typeof session !== 'string' || host.stopping.aborted || response.destroyed) return reply(response, {});
        const sameSession = ({ agent: a, session: s }: Waiting): boolean => a === agent && s === session;
        const sameTool = (item: Waiting): boolean => sameSession(item) && item.name === event.tool_name && isDeepStrictEqual(item.input, event.tool_input);
        if (type !== 'PermissionRequest') {
          if (agent === 'claude-code' && CLAUDE_CLOSE.some((name) => name === type)) {
            for (const item of pending) if (sameSession(item) && (!String(type).startsWith('PostToolUse') || sameTool(item))) {
              close(item, 'This request ended in Claude Code on the computer.');
            }
          }
          return reply(response, {});
        }
        if (agent === 'codex' && !away) return reply(response, {});
        // Claude Code does not include a tool-use ID. Don't let indistinguishable parallel requests share an answer.
        const duplicates = agent === 'claude-code' ? [...pending].filter(sameTool) : [];
        if (duplicates.length) {
          for (const item of duplicates) close(item, 'Claude Code has identical pending requests. Answer them on the computer.');
          return reply(response, {});
        }
        const card = nativeCard(agent, event);
        if (!card) return reply(response, {});
        let id: number;
        try { id = host.ask(card.spec).id; } catch { return reply(response, {}); }
        const item = { id, agent, session, name: event.tool_name, input: event.tool_input };
        pending.add(item);
        const disconnected = new AbortController();
        const gone = (): void => disconnected.abort();
        response.once('close', gone);
        const deadline = performance.now() + waitMs;
        let result: object | undefined;
        let note = 'The request timed out. Answer it on the computer.';
        try {
          while (!disconnected.signal.aborted && !host.stopping.aborted && pending.has(item) && performance.now() < deadline) {
            const current = host.card(id);
            if (!current || current.status === 'closed') break;
            if (current.answer) {
              result = card.decide(current.answer);
              if (result) host.returned(id);
              break;
            }
            const remaining = deadline - performance.now();
            if (remaining <= 0) break;
            await host.changed(id, remaining, disconnected.signal);
          }
          if (host.stopping.aborted) note = 'NudgeDeck stopped. Answer this request on the computer.';
          else if (disconnected.signal.aborted) note = `The ${card.spec.origin.tool} hook stopped waiting. This request is no longer open in Telegram.`;
        } finally {
          if (pending.has(item)) close(item, note);
          response.off('close', gone);
        }
        if (!response.destroyed) reply(response, result ?? {});
      });
      return { async stop() {
        for (const item of pending) close(item, 'NudgeDeck stopped. Answer this request on the computer.');
      } };
    },
  };
}
