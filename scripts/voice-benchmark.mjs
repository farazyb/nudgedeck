// Run with Node's TypeScript stripping. Takes a private, disposable NudgeDeck
// home and writes the comparison, references and hypotheses there. Downloads
// models and public datasets; run only after consenting to the downloads.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { Home } from '../src/core/config.ts';
import { installLocalSpeech, MODELS, WORKER } from '../src/voice/local.ts';

const input = process.argv[2];
if (!input) throw new Error('Provide a disposable, private NudgeDeck home directory.');
const dir = resolve(input);
await installLocalSpeech(new Home(dir));
const script = readFileSync(new URL('./voice-benchmark.py', import.meta.url), 'utf8');
const run = spawn(join(dir, 'voice', 'env', 'bin', 'python'), [
  '-I', '-u', '-c', script, dir, JSON.stringify(MODELS), WORKER,
], { env: { ...process.env, HF_HUB_DISABLE_TELEMETRY: '1', HF_HOME: join(dir, 'huggingface') }, stdio: 'inherit' });
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => run.kill(signal));
process.exitCode = await new Promise((resolve, reject) => {
  run.once('error', reject);
  run.once('exit', (code) => resolve(code ?? 1));
});
