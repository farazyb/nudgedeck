// A subprocess stand-in for the official binary, using its loopback, path and credential options.
import { createHash } from 'node:crypto';
import { appendFileSync, createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const args = new Map(process.argv.slice(2).map((arg) => arg.split('=')));
const root = args.get('--dir');
if (!args.has('--local') || args.has('--api-id') || args.has('--api-hash') || !process.env.TELEGRAM_API_ID || !process.env.TELEGRAM_API_HASH) process.exit(1);
const peer = readFileSync(join(root, '..', 'local-peer'), 'utf8');
const log = (entry) => appendFileSync(join(root, '..', 'local-requests'), `${JSON.stringify(entry)}\n`);
const server = createServer(async (req, res) => {
  const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const method = req.url.split('/').pop();
  if (!method) return send(404, { ok: false, error_code: 404, description: 'Not Found' });
  if (method === 'getFile') {
    const path = join(args.get('--files-dir'), 'documents', 'incoming.img');
    return send(200, { ok: true, result: { file_id: 'incoming', file_path: path, file_size: statSync(path).size } });
  }
  if (method === 'sendDocument') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const file = fileURLToPath(body.document);
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(file)) hash.update(bytes);
    log({ method, name: basename(file), hash: hash.digest('hex'), size: statSync(file).size });
    return send(200, { ok: true, result: { message_id: 501 } });
  }
  if (method !== 'getUpdates') log({ method });
  const reply = await fetch(peer + req.url, { headers: { 'content-type': req.headers['content-type'] }, method: req.method, body: Readable.toWeb(req), duplex: 'half' });
  res.writeHead(reply.status, { 'content-type': 'application/json' });
  res.end(await reply.text());
});
server.listen(Number(args.get('--http-port')), args.get('--http-ip-address'), () => log({ method: 'start', host: server.address().address, port: server.address().port }));
process.once('SIGTERM', () => {
  log({ method: 'stop' });
  server.close();
  server.closeAllConnections();
});
