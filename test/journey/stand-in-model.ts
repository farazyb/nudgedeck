/*
 * A local stand-in for the model service, so the real Claude Code can run without an account. It
 * asks for the given tool calls one after another, then says it is done. What is checked is what
 * those calls made happen, never what this said.
 */
import { createServer, type Server } from 'node:http';

export interface ToolCall {
  /** The end of the tool's name, as Claude Code lists it. */
  tool: string;
  input: object;
}

export async function standInModel(calls: ToolCall[]): Promise<{ url: string; server: Server }> {
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => (text += chunk));
    request.on('end', () => {
      const body = JSON.parse(text || '{}') as { tools?: { name: string }[]; messages?: { content: unknown }[]; stream?: boolean; model?: string };
      if (!request.url!.includes('/messages') || request.url!.includes('count_tokens')) {
        return void response.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":10}');
      }
      const results = (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => (b as { type: string }).type === 'tool_result').length;
      const next = calls[results];
      const name = next && body.tools?.find((t) => t.name.endsWith(next.tool))?.name;
      const block = name ? { type: 'tool_use', id: `toolu_${results + 1}`, name, input: {} } : { type: 'text', text: '' };
      const delta = name ? { type: 'input_json_delta', partial_json: JSON.stringify(next.input) } : { type: 'text_delta', text: 'Done.' };
      const message = { id: `msg_${results + 1}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } };
      const stop = name ? 'tool_use' : 'end_turn';
      if (!body.stream) {
        const content = [name ? { ...block, input: next.input } : { type: 'text', text: 'Done.' }];
        return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...message, content, stop_reason: stop }));
      }
      const events: [string, object][] = [
        ['message_start', { message }],
        ['content_block_start', { index: 0, content_block: block }],
        ['content_block_delta', { index: 0, delta }],
        ['content_block_stop', { index: 0 }],
        ['message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }],
        ['message_stop', {}],
      ];
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`).join(''));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, server };
}
