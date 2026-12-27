/* The MCP face of the four tools, the same over HTTP and stdio. */
import { McpServer, type McpServerFactory } from '@modelcontextprotocol/server';
import type { z } from 'zod';
import { INPUTS, type Operation } from './schema.ts';

export type Call = (operation: Operation, input: unknown, tool: string, signal: AbortSignal) => Promise<unknown>;

const DESCRIPTIONS: Record<Operation, { title: string; description: string }> = {
  ask: {
    title: 'Ask on the phone',
    description:
      'Ask the person a question on their phone through Telegram and wait briefly for the answer. If it does not come in time you get a question_id: carry on with other work and call collect later. Use it when you need a decision and they may be away from the computer.',
  },
  collect: { title: 'Collect an answer', description: 'Get the answer to a question asked earlier, including files or voice messages sent with it.' },
  tell: { title: 'Tell on the phone', description: 'Send a short message to the phone that needs no answer, such as that a long job finished.' },
  send_file: { title: 'Send files to the phone', description: 'Send files from this computer to the phone, unchanged and with their names.' },
};

const CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';

interface Client {
  name?: string;
  title?: string;
}

export function serverFactory(version: string, call: Call, fallbackName: (request?: Request) => string): McpServerFactory {
  return (context) => {
    const server = new McpServer({ name: 'nudgedeck', version });
    for (const operation of Object.keys(INPUTS) as Operation[]) {
      server.registerTool(operation, { ...DESCRIPTIONS[operation], inputSchema: INPUTS[operation] as z.ZodObject }, async (input, extra) => {
        // Newer clients name themselves on every request; older ones once, when they connect.
        const client = (extra.mcpReq._meta?.[CLIENT_INFO] as Client | undefined) ?? server.server.getClientVersion();
        const tool = (client?.title || client?.name || fallbackName(context.requestInfo)).slice(0, 40);
        const value = await call(operation, input, tool, extra.mcpReq.signal);
        return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
      });
    }
    return server;
  };
}
