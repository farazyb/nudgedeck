/*
 * The service's two local listeners. The port is for tools that connect by address; the socket in the
 * private folder is for this copy's own commands. A tool route answers only a key made for a tool.
 */
import { chmodSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Route } from './extension.ts';
import { errorText, type Log } from './redact.ts';

export const ADDRESS = '127.0.0.1';

export interface HttpOptions {
  port: number;
  socket: string;
  toolOf(key: string): string | undefined;
  /** Looked up per request, so extensions may add routes after the server starts. */
  routes: Map<string, Route>;
  /** What `nudgedeck status` shows; answered on the socket alone. */
  status(): object;
  log: Log;
}

export function refuse(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: message }));
}

/**
 * A web page can make a browser send requests to the port: it is stopped by the Host check (a name that
 * resolves to this computer), the Origin check and the key it cannot know. No CORS is ever granted.
 */
export function foreign(request: IncomingMessage, port: number): string | undefined {
  const hosts = [`${ADDRESS}:${port}`, `localhost:${port}`];
  if (!hosts.includes(request.headers.host ?? '')) return 'Wrong Host.';
  const origin = request.headers.origin;
  if (origin !== undefined && !hosts.some((h) => origin === `http://${h}`)) return 'Wrong Origin.';
  return undefined;
}

export const bearer = (authorization: string | null | undefined): string => /^Bearer (.+)$/.exec(authorization ?? '')?.[1] ?? '';

export async function serve(options: HttpOptions): Promise<{ port: number; close(): Promise<void> }> {
  const answer = (request: IncomingMessage, response: ServerResponse, local: boolean): void => {
    // Not parsed as a URL: a malformed target must get a refusal, not throw.
    const path = (request.url ?? '/').split('?')[0];
    if (local && path === '/status') return reply(response, options.status());
    const tool = options.toolOf(bearer(request.headers.authorization));
    if (!tool) return refuse(response, 401, 'A tool key is needed. "nudgedeck connect" shows how to connect a tool.');
    const route = options.routes.get(path);
    if (!route) return refuse(response, 404, 'There is nothing here.');
    Promise.resolve()
      .then(() => route(request, response, tool))
      .catch((error) => {
        options.log(`${path}: ${errorText(error)}`);
        if (!response.headersSent) refuse(response, 500, errorText(error));
        else response.end();
      });
  };
  const listen = async (server: Server, where: { path: string } | { port: number; host: string }): Promise<Server> => {
    // A tool may wait several minutes for an answer.
    server.requestTimeout = 0;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(where, () => {
        server.off('error', reject);
        resolve();
      });
    });
    return server;
  };

  let port = 0;
  const web = await listen(
    createServer((request, response) => {
      const why = foreign(request, port);
      if (why) return refuse(response, 403, why);
      answer(request, response, false);
    }),
    { port: options.port, host: ADDRESS },
  );
  port = (web.address() as { port: number }).port;
  const own = createServer((request, response) => answer(request, response, true));
  try {
    // The caller holds the lock, so a socket already there was left by a process that died.
    rmSync(options.socket, { force: true });
    await listen(own, { path: options.socket });
    chmodSync(options.socket, 0o600);
  } catch (error) {
    web.close();
    own.close();
    throw error;
  }

  return {
    port,
    async close() {
      const closed = [web, own].map((server) => new Promise<void>((resolve) => server.close(() => resolve())));
      // Lets calls that were just woken to finish send their answers.
      await new Promise((resolve) => setImmediate(resolve));
      web.closeAllConnections();
      own.closeAllConnections();
      await Promise.all(closed);
    },
  };
}

/** The most a request body may hold, in bytes. */
export const BODY_LIMIT = 4 * 1024 * 1024;

/*
 * A body over the limit is read to its end, and dropped, before it is refused: answering sooner closes
 * the connection while it is still being written to, and macOS then discards the unread answer.
 */
export async function readJson<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size <= BODY_LIMIT) chunks.push(chunk as Buffer);
  }
  if (size > BODY_LIMIT) throw new Error('The request is too large.');
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as T;
}

export function reply(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
}
