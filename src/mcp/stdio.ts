/* `nudgedeck mcp`: a stdio MCP server that passes each call to the running service. */
import { request } from 'node:http';
import { resolve } from 'node:path';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { ADDRESS } from '../core/http.ts';
import { serverFactory, type Call } from './server.ts';

interface Paths {
  paths?: string[];
  pictures?: { path: string }[];
}

/** The service runs elsewhere, so paths are made whole against the folder the agent works in. */
export function absolute(input: unknown, folder = process.cwd()): unknown {
  const value = input as Paths;
  return {
    ...value,
    ...(value.paths ? { paths: value.paths.map((p) => resolve(folder, p)) } : {}),
    ...(value.pictures ? { pictures: value.pictures.map((p) => ({ ...p, path: resolve(folder, p.path) })) } : {}),
  };
}

export function serviceCall(port: number, key: string): Call {
  return (operation, input, tool, signal) =>
    new Promise((done, fail) => {
      const body = JSON.stringify({ input: absolute(input), tool });
      // node:http rather than fetch, which gives up on an answer that takes minutes.
      const sent = request(
        { host: ADDRESS, port, path: `/api/${operation}`, method: 'POST', signal, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } },
        (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => (text += chunk));
          response.on('end', () => {
            try {
              const value = JSON.parse(text) as { error?: string };
              if (response.statusCode === 200) done(value);
              else fail(new Error(value.error ?? `The service answered ${response.statusCode}.`));
            } catch {
              fail(new Error('The service gave an unreadable answer.'));
            }
          });
          response.on('error', fail);
        },
      );
      sent.on('error', (error: NodeJS.ErrnoException) => {
        fail(error.code === 'ECONNREFUSED' ? new Error('The NudgeDeck service is not running. Start it with "nudgedeck start".') : error);
      });
      sent.end(body);
    });
}

export function runStdio(version: string, port: number, key: string): void {
  serveStdio(serverFactory(version, serviceCall(port, key), () => 'An AI tool'));
}
