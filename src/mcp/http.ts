/*
 * The MCP tools as an extension: an HTTP endpoint for tools that connect to the running service,
 * and plain endpoints for the stdio command, which keeps the key out of tool settings.
 */
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { Readable } from 'node:stream';
import type { Extension } from '../core/extension.ts';
import { BODY_LIMIT, readBody, readJson, refuse, reply } from '../core/http.ts';
import { errorText } from '../core/redact.ts';
import { operations } from './operations.ts';
import { INPUTS, type Operation } from './schema.ts';
import { serverFactory, type Call } from './server.ts';

/** How the route hands the tool its key named to the MCP handler, which sees only the request. */
const TOOL = 'x-nudgedeck-tool';

export function mcpExtension(version: string): Extension {
  return {
    name: 'mcp',
    async start(host) {
      const work = operations(host);
      const call: Call = (operation, input, tool, signal) => work[operation](input as never, tool, signal);
      const handler = createMcpHandler(
        serverFactory(version, call, (request) => request!.headers.get(TOOL)!),
        { legacy: 'stateless' },
      );
      const node = toNodeHandler(handler, { maxRequestBodySize: BODY_LIMIT });
      host.route('/mcp', async (request, response, tool) => {
        // Read here and not by the adapter, which answers as soon as a body passes its limit: see readBody.
        const body = await readBody(request);
        if (!body) return refuse(response, 413, 'The request is too large.');
        // The tool's name is set over anything the caller sent under that name.
        const headers = { ...request.headers, [TOOL]: tool };
        return node(Object.assign(Readable.from([body]), { method: request.method, url: request.url, headers }), response);
      });

      for (const operation of Object.keys(INPUTS) as Operation[]) {
        host.route(`/api/${operation}`, async (request, response, tool) => {
          if (request.method !== 'POST') return refuse(response, 405, 'Send a POST.');
          const gone = new AbortController();
          response.once('close', () => response.writableFinished || gone.abort());
          try {
            const { input } = await readJson<{ input: unknown }>(request);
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
