/* The service's local address. Only programs on this computer that hold a key get anything from it. */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Keys } from './config.ts';
import type { Route } from './extension.ts';
import { errorText, type Log } from './redact.ts';

export const ADDRESS = '127.0.0.1';

export interface HttpOptions {
  port: number;
  keys: Keys;
  /** Looked up per request, so extensions may add routes after the server starts. */
  routes: Map<string, Route>;
  /** Routes that change who owns the bot; they take the admin key. */
  admin?: Map<string, Route>;
  log: Log;
}

export function refuse(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: message }));
}

const same = (a: string, b: string): boolean => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

/**
 * A web page can make a browser send requests here: it is stopped by the Host check (a name that
 * resolves to this computer), the Origin check and the key it cannot know. No CORS is ever granted.
 */
export function allowed(request: IncomingMessage, port: number, key: string): { status: number; message: string } | undefined {
  const hosts = [`${ADDRESS}:${port}`, `localhost:${port}`];
  if (!hosts.includes(request.headers.host ?? '')) return { status: 403, message: 'Wrong Host.' };
  const origin = request.headers.origin;
  if (origin !== undefined && !hosts.some((h) => origin === `http://${h}`)) return { status: 403, message: 'Wrong Origin.' };
  const given = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
  if (!given || !same(given, key)) return { status: 401, message: 'A key is needed. "nudgedeck setup" shows how to connect a tool.' };
  return undefined;
}

export async function serve(options: HttpOptions): Promise<{ server: Server; close(): Promise<void> }> {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://local').pathname;
    const admin = path.startsWith('/admin/');
    const port = (server.address() as { port: number }).port;
    const refused = allowed(request, port, admin ? options.keys.admin : options.keys.install);
    if (refused) return refuse(response, refused.status, refused.message);
    const route = (admin ? options.admin : options.routes)?.get(path);
    if (!route) return refuse(response, 404, 'There is nothing here.');
    Promise.resolve()
      .then(() => route(request, response))
      .catch((error) => {
        options.log(`${path}: ${errorText(error)}`);
        if (!response.headersSent) refuse(response, 500, errorText(error));
        else response.end();
      });
  });
  // A tool may wait several minutes for an answer.
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, ADDRESS, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export async function readJson<T>(request: IncomingMessage, limit = 8 * 1024 * 1024): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error('The request is too large.');
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as T;
}

export function reply(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
}
