import { request } from 'node:http';
import type { Home } from '../core/config.ts';
import { BODY_LIMIT } from '../core/http.ts';
import { CLAUDE_CLOSE, HOOK_PATH, MODE_KEY, MODE_PATH, WAIT_SECONDS, hookKey, record, type Agent } from './protocol.ts';

function send(home: Home, path: string, key: string, body: Buffer | string, ms: number): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    const req = request({
      socketPath: home.socket, path, method: 'POST', signal: AbortSignal.timeout(ms),
      headers: { authorization: `Bearer ${home.toolKey(key)}`, 'content-length': Buffer.byteLength(body) },
    }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        text += chunk;
        if (text.length > BODY_LIMIT) response.destroy();
      });
      response.once('close', () => resolve(undefined));
      response.once('error', () => resolve(undefined));
      response.once('end', () => {
        try { resolve(response.statusCode === 200 ? record(JSON.parse(text)) : undefined); } catch { resolve(undefined); }
      });
    });
    req.once('error', () => resolve(undefined));
    req.end(body);
  });
}

export async function setCodexMode(home: Home, mode: 'away' | 'here'): Promise<string> {
  const result = await send(home, MODE_PATH, MODE_KEY, mode, 2000);
  if (typeof result?.message !== 'string') throw new Error('NudgeDeck is not responding. Run "nudgedeck start" first.');
  return result.message;
}

/** A hook never makes a decision on an error, broken pipe, timeout or stopped service. */
export async function runNativeHook(home: Home, agent: Agent, input = process.stdin, output = process.stdout): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of input) {
      const bytes = Buffer.from(chunk);
      if ((size += bytes.length) > BODY_LIMIT) return;
      chunks.push(bytes);
    }
    const body = Buffer.concat(chunks);
    const event = record(JSON.parse(body.toString()));
    if (!event) return;
    const type = event.hook_event_name;
    if (type !== 'PermissionRequest' && !(agent === 'claude-code' && CLAUDE_CLOSE.some((name) => type === name))) return;
    const result = await send(home, HOOK_PATH, hookKey(agent), body, type === 'PermissionRequest' ? (WAIT_SECONDS + 2) * 1000 : 1500);
    if (type === 'PermissionRequest' && record(result?.hookSpecificOutput)) output.write(`${JSON.stringify(result)}\n`);
  } catch { /* No stdout means no decision in either tool. */ }
}
