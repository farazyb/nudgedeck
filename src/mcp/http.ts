/*
 * The MCP tools as an extension: an HTTP endpoint for tools that connect to the running service,
 * and plain endpoints for the stdio command, which keeps the key out of tool settings.
 */
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { finished } from 'node:stream/promises';
import type { Extension } from '../core/extension.ts';
import { BODY_LIMIT, readJson, refuse, reply } from '../core/http.ts';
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
        // The adapter refuses a declared size over the limit without reading it; readJson says why it is read first.
        if (Number(request.headers['content-length']) > BODY_LIMIT) await finished(request.resume());
        // Set over anything the caller sent under that name.
        request.headers[TOOL] = tool;
        const given = request.rawHeaders;
        for (let i = given.length - 2; i >= 0; i -= 2) if (given[i].toLowerCase() === TOOL) given.splice(i, 2);
        given.push(TOOL, tool);
        return node(request, response);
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
