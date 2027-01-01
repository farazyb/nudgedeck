import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Home } from '../core/config.ts';
import type { Heard, Transcribe } from '../core/inbound.ts';
import { privateDir } from '../core/paths.ts';

const exec = promisify(execFile);
const UV_VERSION = '0.9.30';
const UV_HASHES: Record<string, string> = {
  'uv-aarch64-apple-darwin': '03a5d9ec7f7d588446b2ec226d13ff6300055e55365eca8f3fab39f342b0e805',
  'uv-aarch64-unknown-linux-gnu': '6aadf3c71600d594e16dabf382cc15282ead4c5ca768599b6bcb43c5004d9aa8',
  'uv-x86_64-apple-darwin': 'ce069bf750567e9a4a31d6e285d1eae75d444d8a281409b641235903943b7681',
  'uv-x86_64-unknown-linux-gnu': '8b3762374972daa7a74bbc6896cc73229ca69a07403dd9f9ea3805a51ffd7582',
};
// faster-whisper 1.2.1 passes metadata_errors to PyAV, which PyAV 19 removed.
const ENGINE = ['faster-whisper==1.2.1', 'av==16.1.0'];
const PYTHON = '3.12';
const TIMEOUT = 2 * 60 * 60 * 1000;

// Model weights and tokenizer come from the same immutable revision.
export const MODEL = 'mobiuslabsgmbh/faster-whisper-large-v3-turbo@0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf';

/*
 * The words are always decoded as English. Asking the engine to also detect the language of every
 * 30 second window makes it say what each one sounds like, from the work it has already done; `Watch`
 * notes that and answers English. Both rely on how faster-whisper 1.2.1 is built, which is pinned.
 * The benchmark imports this, so it measures the same decoder and settings.
 */
export const WORKER = String.raw`
from faster_whisper import WhisperModel
import json, sys

class Watch:
    def __init__(self, model):
        self.model, self.windows = model, []

    def __getattr__(self, name):
        return getattr(self.model, name)

    def detect_language(self, features):
        token, probability = self.model.detect_language(features)[0][0]
        self.windows.append([token[2:-2], round(probability, 3)])
        return [[('<|en|>', 1.0)]]

def load(model_path):
    model = WhisperModel(model_path, device='cpu', compute_type='int8', cpu_threads=4, local_files_only=True)
    model.model = Watch(model.model)
    return model

def transcribe(model, path):
    model.model.windows = []
    segments, _ = model.transcribe(path, beam_size=5, vad_filter=True, task='transcribe', language='en', multilingual=True)
    text = ' '.join(segment.text.strip() for segment in segments if segment.text.strip())
    return {'text': text, 'windows': model.model.windows}

if __name__ == '__main__':
    print(json.dumps(transcribe(load(sys.argv[1]), sys.argv[2])))
`;

/** What the worker prints: the words, and the language each window sounded like with how sure the engine was. */
export interface Reading {
  text: string;
  windows: [language: string, probability: number][];
}

/**
 * A window counts as another language when the engine is more sure than not of it. When every window
 * does, the English words would be made up, so none are kept.
 */
export function understood({ text, windows }: Reading): Heard {
  const others = windows.filter(([language, probability]) => language !== 'en' && probability > 0.5).map(([language]) => language);
  if (!others.length) return { text };
  const times = (language: string): number => others.filter((other) => other === language).length;
  const language = others.reduce((most, next) => (times(next) > times(most) ? next : most));
  return { text: others.length === windows.length ? '' : text, language };
}

export function supported(): boolean {
  return ['linux', 'darwin'].includes(process.platform) && ['x64', 'arm64'].includes(process.arch);
}

const root = (home: Home): string => join(home.dir, 'voice');
const python = (dir: string): string => join(dir, 'env', 'bin', 'python');

/** Does not install, update or make a network request on the recording path. */
export function localSpeech(home: Home): Transcribe {
  return async (recording, signal) => {
    if (home.config().voice !== 'local') return undefined;
    const dir = root(home);
    const { stdout } = await exec(python(dir), ['-I', '-c', WORKER, join(dir, 'model'), recording], {
      env: { PATH: '/usr/bin:/bin', HF_HOME: dir, HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
      signal,
      timeout: TIMEOUT,
      maxBuffer: 8 * 1024 * 1024,
    });
    const reading = JSON.parse(stdout) as Reading;
    if (typeof reading?.text !== 'string' || !Array.isArray(reading.windows)) throw new Error('The local speech engine did not return text.');
    return understood(reading);
  };
}

/** Only called after explicit consent. A partial runtime never becomes enabled. */
export async function installLocalSpeech(home: Home): Promise<void> {
  if (!supported()) throw new Error('Local voice is available on Linux and macOS with x64 or arm64.');
  const dir = privateDir(root(home));
  const model = join(dir, 'model');
  const ready = join(dir, 'faster-whisper-1.2.1-av-16.1.0');
  if (existsSync(ready) && existsSync(python(dir)) && existsSync(join(model, 'model.bin'))) return;
  const install = mkdtempSync(join(dir, 'install-'));
  try {
    const cpu = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const platform = process.platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-gnu';
    const asset = `uv-${cpu}-${platform}`;
    const response = await fetch(`https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${asset}.tar.gz`, {
      signal: AbortSignal.timeout(300_000),
    });
    if (!response.ok) throw new Error('The local speech runtime download failed.');
    const archive = join(install, 'uv.tar.gz');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== UV_HASHES[asset]) throw new Error('The local speech runtime did not match its checksum.');
    writeFileSync(archive, bytes, { mode: 0o600 });
    await exec('tar', ['-xzf', archive, '-C', install, `${asset}/uv`], { timeout: 60_000 });
    const uv = join(install, asset, 'uv');
    const env = {
      PATH: '/usr/bin:/bin', HOME: dir, UV_NO_CONFIG: '1', UV_CACHE_DIR: join(install, 'cache'),
      UV_PYTHON_INSTALL_DIR: join(dir, 'python'), HF_HUB_DISABLE_TELEMETRY: '1', HF_HOME: join(install, 'hf'),
    };
    await exec(uv, ['venv', '--clear', '--managed-python', '--python', PYTHON, join(dir, 'env')], { env, timeout: TIMEOUT });
    await exec(uv, ['pip', 'install', '--python', python(dir), ...ENGINE], { env, timeout: TIMEOUT });
    if (!existsSync(join(model, 'model.bin'))) {
      const [repo, revision] = MODEL.split('@');
      const download = `from huggingface_hub import snapshot_download\nimport sys\nsnapshot_download(sys.argv[1], revision=sys.argv[2], local_dir=sys.argv[3], allow_patterns=['*.json', 'model.bin'])`;
      const staged = join(install, 'model');
      await exec(python(dir), ['-I', '-c', download, repo, revision, staged], { env, timeout: TIMEOUT });
      renameSync(staged, model);
    }
    writeFileSync(ready, '', { mode: 0o600 });
  } finally {
    rmSync(install, { recursive: true, force: true });
  }
}
