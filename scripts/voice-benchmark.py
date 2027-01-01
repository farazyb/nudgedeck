"""Compare local speech on held-out Persian and a public code-switching set."""
import csv
import gc
from importlib.metadata import version
import json
from pathlib import Path
import re
import sys
import tarfile
import time
import unicodedata
from urllib.request import urlopen

import av
from faster_whisper.audio import decode_audio
from huggingface_hub import snapshot_download
import numpy as np

ROOT = Path(sys.argv[1])
MODELS = json.loads(sys.argv[2])
ENGINE = {'__name__': 'nudgedeck_voice'}
exec(sys.argv[3], ENGINE)
FLEURS = 'https://huggingface.co/datasets/google/fleurs/resolve/70bb2e84b976b7e960aa89f1c648e09c59f894dd/data/fa_ir/'
MIXED = 'https://huggingface.co/datasets/Perle-ai/ASR_Code_Switch/resolve/1cc5950241e02500c43e39e8f37cce93c2dca5fb/data/persian_english/'
RATE = 16000


def fetch(url):
    with urlopen(url, timeout=60) as response:
        return response.read()


def fleurs():
    rows = list(csv.reader(fetch(FLEURS + 'test.tsv').decode().splitlines(), delimiter='\t', quoting=csv.QUOTE_NONE))
    # Avoid repeated reference sentences. Pick by filename, not by decoder output.
    refs, seen = {}, set()
    for row in sorted(rows, key=lambda row: row[1]):
        _, name, text, *_ = row
        if text not in seen:
            refs[name] = text
            seen.add(text)
        if len(refs) == 100:
            break
    folder = ROOT / 'fleurs'
    folder.mkdir(exist_ok=True)
    missing = {name for name in refs if not (folder / name).is_file()}
    if missing:
        # Stream the official archive and keep only the designated recordings.
        with urlopen(FLEURS + 'audio/test.tar.gz', timeout=60) as response:
            with tarfile.open(fileobj=response, mode='r|gz') as archive:
                for entry in archive:
                    name = Path(entry.name).name
                    if entry.isfile() and name in missing:
                        (folder / name).write_bytes(archive.extractfile(entry).read())
                        missing.remove(name)
                    if not missing:
                        break
    assert len(refs) == 100 and not missing
    return [(folder / name, ref) for name, ref in refs.items()]


def mixed():
    rows = [json.loads(line) for line in fetch(MIXED + 'metadata.jsonl').splitlines()]
    folder = ROOT / 'persian-english'
    folder.mkdir(exist_ok=True)
    selected = []
    for row in sorted(rows, key=lambda row: row['audio_file']):
        ref = row['transcript']
        if not re.search(r'[a-zA-Z]{2,}', ref):
            continue
        name = Path(row['audio_file']).name
        path = folder / name
        if not path.exists():
            path.write_bytes(fetch(MIXED + 'audio/' + name))
        selected.append((path, ref))
        if len(selected) == 20:
            break
    assert len(selected) == 20
    return selected


def tokens(text):
    text = unicodedata.normalize('NFKC', text).casefold().translate(str.maketrans('يك\u200c', 'یک '))
    text = re.sub(r'[\u064b-\u065f\u0670]', '', text)
    return re.findall(r'[^\W_]+', text)


def distance(left, right):
    row = list(range(len(right) + 1))
    for position, word in enumerate(left, 1):
        prev, row = row, [position]
        for i, other in enumerate(right, 1):
            row.append(min(row[-1] + 1, prev[i] + 1, prev[i - 1] + (word != other)))
    return row[-1]


def measure(engine, recordings):
    seconds = elapsed = errors = words = latin_words = latin_errors = 0
    rows = []
    for path, ref in recordings:
        seconds += len(decode_audio(str(path))) / RATE
        start = time.monotonic()
        out = ENGINE['transcribe'](engine, str(path))
        elapsed += time.monotonic() - start
        expected, actual = tokens(ref), tokens(out)
        latin = lambda terms: [term for term in terms if re.fullmatch(r'[a-z][a-z0-9]*', term)]
        errors += distance(expected, actual)
        words += len(expected)
        latin_words += len(latin(expected))
        latin_errors += distance(latin(expected), latin(actual))
        rows.append(dict(clip=path.name, reference=ref, hypothesis=out))
    result = dict(clips=len(rows), audio_seconds=round(seconds, 2), inference_seconds=round(elapsed, 2),
                  word_edits=errors, reference_words=words, wer=errors / words)
    if latin_words:
        result.update(latin_word_edits=latin_errors, latin_reference_words=latin_words,
                      latin_word_error_rate=latin_errors / latin_words)
    return result, rows


def make_long(recordings):
    path = ROOT / 'long-fa.ogg'
    frames = 0
    sources = []
    with av.open(str(path), mode='w', format='ogg') as audio:
        stream = audio.add_stream('libopus', rate=RATE)
        stream.layout = 'mono'
        for clip, ref in recordings:
            data = np.pad(decode_audio(str(clip)), (0, RATE // 4))
            frame = av.AudioFrame.from_ndarray(data.reshape(1, -1), format='flt', layout='mono')
            frame.sample_rate = RATE
            for packet in stream.encode(frame):
                audio.mux(packet)
            frames += len(data)
            sources.append(ref)
            if frames >= RATE * 610:
                break
        for packet in stream.encode(None):
            audio.mux(packet)
    duration = len(decode_audio(str(path))) / RATE
    assert duration > 600
    print('Long recording sources:', len(sources), 'duration:', duration, 'seconds', flush=True)
    (ROOT / 'long-fa-duration.txt').write_text(str(duration), encoding='utf8')
    (ROOT / 'long-fa-reference.txt').write_text('\n'.join(sources), encoding='utf8')


print({pkg: version(pkg) for pkg in ['faster-whisper', 'ctranslate2', 'av', 'numpy']}, flush=True)
fa = fleurs()
code_switch = mixed()
results = {}
for name, model in MODELS.items():
    repo, rev = model.split('@')
    folder = ROOT / 'voice' / 'model' if name == 'turbo' else ROOT / f'model-{name}'
    if not (folder / 'model.bin').exists():
        snapshot_download(repo, revision=rev, local_dir=folder, allow_patterns=['*.json', 'model.bin'])
    engine = ENGINE['load'](str(folder))
    results[name] = {}
    for label, recordings in [('fa', fa), ('fa-en', code_switch)]:
        result, rows = measure(engine, recordings)
        results[name][label] = result
        (ROOT / f'{name}-{label}.json').write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding='utf8')
        print(name, label, result, flush=True)
    del engine
    gc.collect()
(ROOT / 'voice-results.json').write_text(json.dumps(results, indent=2), encoding='utf8')
make_long(fa)
