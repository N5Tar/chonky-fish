"""Independent lexical replay for 008 and 009. Never initializes the embedding runtime."""
import json
import sqlite3
import sys
from pathlib import Path


def guard(event, args):
    if event == 'open' and str(args[0]).lower().endswith(('.onnx', 'tokenizer.json', 'vectors.npy')):
        raise RuntimeError('Model files are not part of this replay')
    if event == 'import' and args[0].split('.')[0] in ('onnxruntime', 'tokenizers'):
        raise RuntimeError('Embedding dependency in lexical replay')


sys.addaudithook(guard)
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'episodic-008'))
from search import ALIASES, SCOPES, ROOT, build, rank, resolve, terms

docs, _ = build()
db = sqlite3.connect(':memory:')
db.execute('CREATE VIRTUAL TABLE notes USING fts5(title,topic,scope)')
topics = {}
scopes = dict(SCOPES)
for i, d in docs.items():
    topics.setdefault(d['topic'], []).append(i)
    for w in d['scope']:
        scopes.setdefault(w, '')
    fields = (d['title'], d['topic'], ' '.join(sorted(d['scope'])))
    db.execute('INSERT INTO notes(rowid,title,topic,scope) VALUES(?,?,?,?)',
               [i] + [' '.join(terms(s)) for s in fields])
db.commit()
aliases = {t: ALIASES.get(t, '') for t in topics}


def find(text, removed=None, source=None, record_id=None):
    text = text[:160]
    _, named, context = resolve(text, aliases, scopes)
    # 008 rejects every out-of-topic item. Only these IDs can survive that check.
    pool = {i: 0.0 for t in named for i in topics[t] if i != removed
            and (not source or docs[i]['source'] == source)
            and (not record_id or record_id == f'm{i:04}')}
    expr = ' OR '.join('"' + word + '"' for word in terms(text))
    if expr and pool:
        for i, score in db.execute('SELECT rowid,-bm25(notes,2,2,1) FROM notes WHERE notes MATCH ?', (expr,)):
            if i in pool:
                pool[i] = score
    return rank(text, pool, docs, named, context)


bench = json.loads((ROOT.parent / 'episodic-008' / 'bench.json').read_bytes())
targets = {r['key']: r['target'] for r in bench}
assert len(targets) == len(bench) == 252
for row in bench:
    key = row['key']
    excluded = targets[key.removesuffix('/removed')] if row['group'] == 'removed' else None
    assert find(row['text'], excluded) == row['alias']['pick'], key
print('008 lexical branch: matched', len(bench))
for exp, expected in [('008', 24), ('009', 31)]:
    rows = (ROOT.parent / ('episodic-' + exp) / 'gpt.jsonl').read_text(encoding='utf8').splitlines()
    calls = [c for line in rows for r in [json.loads(line)] for t in r.get('turns', [r]) for c in t['calls']]
    assert len(calls) == expected
    same = 0
    for c in calls:
        pick = find(c['query'], source=c.get('source'), record_id=c.get('recordId'))
        same += c['result'] == ([] if pick is None else [f'm{pick:04}'])
    print(exp, 'matched live result IDs', same, '/', len(calls))
assert not {'onnxruntime', 'tokenizers'}.intersection(sys.modules)
print('No embedding runtime or tokenizer loaded')
