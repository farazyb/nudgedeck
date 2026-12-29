import { request } from 'node:http';
import { resolve } from 'node:path';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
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

export function serviceCall(socketPath: string, key: string): Call {
  return (operation, input, _tool, signal) =>
    new Promise((done, fail) => {
      const body = JSON.stringify({ input: absolute(input) });
      // node:http rather than fetch, which gives up on an answer that takes minutes.
      const sent = request(
        { socketPath, path: `/api/${operation}`, method: 'POST', signal, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } },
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
        const stopped = error.code === 'ECONNREFUSED' || error.code === 'ENOENT';
        fail(stopped ? new Error('The NudgeDeck service is not running. Start it with "nudgedeck start".') : error);
      });
      sent.end(body);
    });
}

export function runStdio(version: string, socketPath: string, tool: string, key: string): void {
  serveStdio(serverFactory(version, serviceCall(socketPath, key), () => tool));
}
