"""Measures the local speech engine on public English audio. Run through voice-benchmark.mjs."""
import csv
import hashlib
import html
from importlib.metadata import version
import io
import json
from pathlib import Path
import re
import sys
import tarfile
import time
import unicodedata
from urllib.request import urlopen
import zipfile

import av
from faster_whisper.audio import decode_audio
import numpy as np

ROOT = Path(sys.argv[1])
ENGINE = {'__name__': 'nudgedeck_voice'}
exec(sys.argv[2], ENGINE)
RATE = 16000
# FLEURS (CC BY 4.0): read sentences, many speakers.
FLEURS = 'https://huggingface.co/datasets/google/fleurs/resolve/70bb2e84b976b7e960aa89f1c648e09c59f894dd/data/'
# ACL 60/60: conference talks on language technology, with their technical terms marked.
ACL = 'https://aclanthology.org/attachments/2023.iwslt-1.2.dataset.zip'
ACL_SHA256 = '5f2a3855b5f442c83e6461c32e8a8deb6c2b053518b02b957eb4686bacfce7cc'
LONG_TALK = '2022.acl-long.410'
# Not English, to see that speech in another language is not turned into English unnoticed.
OTHERS = ['fa_ir', 'de_de', 'es_419', 'tr_tr', 'ar_eg']


def fleurs(language, count):
    base = f'{FLEURS}{language}/'
    folder = ROOT / 'data' / 'fleurs' / language
    folder.mkdir(parents=True, exist_ok=True)
    index = folder / 'test.tsv'
    if not index.exists():
        with urlopen(base + 'test.tsv', timeout=60) as response:
            index.write_bytes(response.read())
    refs, seen = {}, set()
    rows = csv.reader(index.read_text(encoding='utf8').splitlines(), delimiter='\t', quoting=csv.QUOTE_NONE)
    # One recording per sentence, chosen by file name, never by what the engine hears.
    for _, name, text, *_ in sorted(rows, key=lambda row: row[1]):
        if text not in seen and len(refs) < count:
            refs[name] = text
            seen.add(text)
    missing = {name for name in refs if not (folder / name).is_file()}
    if missing:
        with urlopen(base + 'audio/test.tar.gz', timeout=60) as response:
            with tarfile.open(fileobj=response, mode='r|gz') as archive:
                for entry in archive:
                    name = Path(entry.name).name
                    if entry.isfile() and name in missing:
                        (folder / name).write_bytes(archive.extractfile(entry).read())
                        missing.remove(name)
                    if not missing:
                        break
    assert len(refs) == count and not missing
    return [dict(set=language, clip=name, path=folder / name, ref=ref) for name, ref in refs.items()]


def acl_folder():
    folder = ROOT / 'data' / 'acl' / '2' / 'acl_6060'
    if not (folder / 'eval' / 'full_wavs').exists():
        archive = ROOT / 'data' / 'acl6060.zip'
        archive.parent.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha256()
        with urlopen(ACL, timeout=60) as response, archive.open('wb') as out:
            while block := response.read(1 << 20):
                digest.update(block)
                out.write(block)
        assert digest.hexdigest() == ACL_SHA256, 'the talk archive is not the one the numbers were measured on'
        with zipfile.ZipFile(archive) as z:
            wanted = re.compile(r'2/acl_6060/eval/(full_wavs/|segmented_wavs/gold/|text/)')
            z.extractall(ROOT / 'data' / 'acl', [n for n in z.namelist() if wanted.match(n)])
        archive.unlink()
    return folder / 'eval'


def acl_sentences():
    """Every fourth sentence of the evaluation talks."""
    folder = acl_folder()
    text = folder / 'text'
    refs = (text / 'txt' / 'ACL.6060.eval.en-xx.en.txt').read_text(encoding='utf8').splitlines()
    tagged = (text / 'tagged_terminology' / 'ACL.6060.eval.tagged.en-xx.en.txt').read_text(encoding='utf8').splitlines()
    assert len(refs) == len(tagged)
    return [dict(set='acl', clip=f'sent_{i + 1}.wav', path=folder / 'segmented_wavs' / 'gold' / f'sent_{i + 1}.wav',
                 ref=refs[i], terms=re.findall(r'\[([^\]]+)\]', tagged[i])) for i in range(0, len(refs), 4)]


def opus(source, target):
    """Telegram sends voice messages as mono Opus in Ogg, so that is what the engine is given."""
    data = decode_audio(str(source))
    with av.open(str(target) + '.part', mode='w', format='ogg') as audio:
        stream = audio.add_stream('libopus', rate=48000)
        stream.layout = 'mono'
        stream.bit_rate = 32000
        resample = av.AudioResampler(format='flt', layout='mono', rate=48000)
        frame = av.AudioFrame.from_ndarray(np.ascontiguousarray(data.reshape(1, -1)), format='flt', layout='mono')
        frame.sample_rate = RATE
        for part in [*resample.resample(frame), *resample.resample(None)]:
            for packet in stream.encode(part):
                audio.mux(packet)
        for packet in stream.encode(None):
            audio.mux(packet)
    Path(str(target) + '.part').rename(target)
    return len(data) / RATE


def long_recording():
    """One whole talk of more than ten minutes, and what is said in it."""
    folder = acl_folder()
    target = ROOT / 'long.ogg'
    # Read as text: the published XML is not well formed.
    xml = (folder / 'text' / 'xml' / 'ACL.6060.eval.en-xx.en.xml').read_text(encoding='utf8')
    doc = re.search(f'<doc docid="{re.escape(LONG_TALK)}".*?</doc>', xml, re.S).group()
    sentences = [html.unescape(s).strip() for s in re.findall(r'<seg id="\d+">(.*?)</seg>', doc, re.S)]
    (ROOT / 'long-reference.txt').write_text('\n'.join(sentences), encoding='utf8')
    seconds = opus(folder / 'full_wavs' / f'{LONG_TALK}.wav', target)
    assert seconds > 600
    (ROOT / 'long-duration.txt').write_text(str(seconds), encoding='utf8')


def words(text):
    text = unicodedata.normalize('NFKC', text).casefold().replace('’', "'")
    text = re.sub(r"(?<=\w)'(?=\w)", '', text)
    text = re.sub(r'(?<=\d),(?=\d{3})', '', text)
    return re.findall(r'[^\W_]+', text)


def distance(left, right):
    row = list(range(len(right) + 1))
    for position, word in enumerate(left, 1):
        previous, row = row, [position]
        for i, other in enumerate(right, 1):
            row.append(min(row[-1] + 1, previous[i] + 1, previous[i - 1] + (word != other)))
    return row[-1]


def found(term, heard):
    term = words(term)
    return any(heard[i:i + len(term)] == term for i in range(len(heard) - len(term) + 1))


def other_language(windows):
    return [language for language, probability in windows if language != 'en' and probability > 0.5]


def measure(recordings, results):
    """Appends one line per clip as it finishes, so a computer that stops loses one clip at most."""
    done = set()
    if results.exists():
        lines = results.read_text(encoding='utf8').splitlines()
        done = {(row['set'], row['clip']) for row in map(json.loads, lines)}
    todo = [r for r in recordings if (r['set'], r['clip']) not in done]
    if not todo:
        return
    engine = ENGINE['load'](str(ROOT / 'voice' / 'model'))
    clips = ROOT / 'clips'
    for i, item in enumerate(todo, 1):
        target = clips / item['set'] / (Path(item['clip']).stem + '.ogg')
        target.parent.mkdir(parents=True, exist_ok=True)
        seconds = opus(item['path'], target)
        start = time.monotonic()
        reading = ENGINE['transcribe'](engine, str(target))
        row = {k: v for k, v in item.items() if k != 'path'}
        row.update(heard=reading['text'], windows=reading['windows'], audio_seconds=round(seconds, 2),
                   seconds=round(time.monotonic() - start, 2))
        with results.open('a', encoding='utf8') as out:
            out.write(json.dumps(row, ensure_ascii=False) + '\n')
        print(f"{i}/{len(todo)} {item['set']} {item['clip']} {row['seconds']} s", flush=True)


def rate(rows):
    errors = total = 0
    for row in rows:
        expected = words(row['ref'])
        errors += distance(expected, words(row['heard']))
        total += len(expected)
    return dict(clips=len(rows), word_errors=errors, reference_words=total, word_error_rate=round(errors / total, 4),
                audio_seconds=round(sum(r['audio_seconds'] for r in rows), 1),
                transcribe_seconds=round(sum(r['seconds'] for r in rows), 1))


def summary(results):
    rows = [json.loads(line) for line in results.read_text(encoding='utf8').splitlines()]
    english = [r for r in rows if r['set'] in ('en_us', 'acl')]
    terms = [(term, words(r['heard'])) for r in english for term in r.get('terms', [])]
    out = dict(
        engine={name: version(name) for name in ['faster-whisper', 'ctranslate2', 'av', 'numpy']},
        english=rate(english),
        read_sentences=rate([r for r in english if r['set'] == 'en_us']),
        conference_talks=rate([r for r in english if r['set'] == 'acl']),
        technical_terms=dict(marked=len(terms), heard=sum(found(t, h) for t, h in terms)),
        english_clips_taken_for_another_language=sum(bool(other_language(r['windows'])) for r in english),
        other_languages={code: dict(clips=len(group), noticed=sum(bool(other_language(r['windows'])) for r in group))
                         for code in OTHERS if (group := [r for r in rows if r['set'] == code])},
    )
    heard = ROOT / 'long-heard.txt'
    if heard.exists():
        expected = words((ROOT / 'long-reference.txt').read_text(encoding='utf8'))
        errors = distance(expected, words(heard.read_text(encoding='utf8')))
        out['long_recording'] = dict(
            audio_seconds=round(float((ROOT / 'long-duration.txt').read_text()), 1),
            transcribe_seconds=round(float((ROOT / 'long-seconds.txt').read_text()), 1),
            word_errors=errors, reference_words=len(expected), word_error_rate=round(errors / len(expected), 4))
    (ROOT / 'voice-results.json').write_text(json.dumps(out, indent=2) + '\n', encoding='utf8')
    print(json.dumps(out, indent=2))


results = ROOT / 'clips.jsonl'
if sys.argv[3:] != ['summary']:
    english = fleurs('en_us', 100) + acl_sentences()
    others = [r for code in OTHERS for r in fleurs(code, 10)]
    long_recording()
    measure(english + others, results)
summary(results)
