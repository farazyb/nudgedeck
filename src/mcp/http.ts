/*
 * The MCP tools as an extension: an HTTP endpoint for tools that connect to the running service,
 * and plain endpoints for the stdio command, which keeps the key out of tool settings.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { Extension } from '../core/extension.ts';
import { readJson, refuse, reply } from '../core/http.ts';
import { errorText } from '../core/redact.ts';
import { operations } from './operations.ts';
import { INPUTS, type Operation } from './schema.ts';
import { serverFactory, type Call } from './server.ts';

/** A session id that carries the client's name, signed, so nothing has to be remembered. */
function session(key: string) {
  const sign = (name: string): string => createHmac('sha256', key).update(name).digest('base64url');
  return {
    issue(name: string): string {
      return `${Buffer.from(name).toString('base64url')}.${sign(name)}`;
    },
    read(value: string | null | undefined): string | undefined {
      const [encoded, mark] = (value ?? '').split('.');
      if (!encoded || !mark) return undefined;
      const name = Buffer.from(encoded, 'base64url').toString();
      const expected = sign(name);
      return mark.length === expected.length && timingSafeEqual(Buffer.from(mark), Buffer.from(expected)) ? name : undefined;
    },
  };
}

interface Initialize {
  method?: string;
  params?: { clientInfo?: { name?: string; title?: string } };
}

export function mcpExtension(version: string, key: string): Extension {
  return {
    name: 'mcp',
    async start(host) {
      const work = operations(host);
      const call: Call = (operation, input, tool, signal) => work[operation](input as never, tool, signal);
      const sessions = session(key);
      const agent = (request?: Request): string =>
        sessions.read(request?.headers.get('mcp-session-id')) ?? request?.headers.get('user-agent')?.split(/[/ ]/)[0] ?? 'An AI tool';
      const handler = createMcpHandler(serverFactory(version, call, agent), { legacy: 'stateless' });
      const node = toNodeHandler({
        async fetch(request, options) {
          const hello = request.method === 'POST' ? ((await request.clone().json().catch(() => undefined)) as Initialize | undefined) : undefined;
          const response = await handler.fetch(request, options);
          const client = hello?.method === 'initialize' ? hello.params?.clientInfo : undefined;
          const name = client?.title || client?.name;
          if (!name || !response.ok) return response;
          const headers = new Headers(response.headers);
          headers.set('mcp-session-id', sessions.issue(name));
          return new Response(response.body, { status: response.status, headers });
        },
      });
      host.route('/mcp', (request, response) => node(request, response));

      for (const operation of Object.keys(INPUTS) as Operation[]) {
        host.route(`/api/${operation}`, async (request, response) => {
          if (request.method !== 'POST') return refuse(response, 405, 'Send a POST.');
          const gone = new AbortController();
          response.once('close', () => response.writableFinished || gone.abort());
          try {
            const { input, tool } = await readJson<{ input: unknown; tool: string }>(request);
            reply(response, await call(operation, INPUTS[operation].parse(input), tool, gone.signal));
          } catch (error) {
            if (!response.destroyed) refuse(response, 400, errorText(error));
          }
        });
      }
      return { stop: () => handler.close() };
    },
  };
}
