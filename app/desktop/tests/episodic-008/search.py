"""008: one mixed 10k library, in-memory FTS5. Run with --serve for GPT tool calls."""
import hashlib
import json
from pathlib import Path
import random
import runpy
import sqlite3
import sys
from time import perf_counter

from fixtures import ALIASES, SCOPES, EXTRA
from algorithms.rerank import resolve, rank

HERE = Path(__file__).resolve().parent
scale = runpy.run_path(str(HERE.parent / 'run-episodic-scale.py'))
ROOT = scale['ROOT']
OUT = ROOT.parent / 'episodic-008'
OLD = json.loads((ROOT / 'corpus.json').read_bytes())
ARMS = ('literal', 'alias', 'expand')
LIMIT, THRESHOLD = 12, 0.60
terms = scale['terms']
import numpy as np


def build():
    extra = [row.split('|') for row in EXTRA.splitlines()]
    assert len(extra) == 20
    entries = []
    for title, body in OLD['docs'][:-len(extra)]:
        purpose, topic, *_ = title.split('-')
        scope = ''
        if purpose == '经历对照':
            topic = '送伞'
            scope = ' '.join(s.split('「')[1].split('我')[0] for s in body.splitlines())
        entries.append([title, topic, scope, '有效', '主人亲述', '未标注', body])
    order = list(range(10000))
    random.Random(808).shuffle(order)
    docs = {}
    for idx, (title, topic, where, status, source, time, body) in enumerate(entries + extra):
        purpose = title.split('-')[0]
        # Mirrors 005's generated third-party material. The new cases have explicit metadata.
        subject = '他人' if purpose == '见闻' or source == '朋友转述' else '本人'
        i = order[idx]
        docs[i] = dict(title=title, topic=topic, purpose=purpose, status=status, source=source,
                       time=time, text=body, subject=subject, scope=set(where.split()),
                       name=topic.endswith('名') or topic == '盆栽')
    assert len(docs) == 10000
    return docs, order


class Index:
    def __init__(self):
        self.docs, self.order = build()
        self.db = sqlite3.connect(':memory:')
        self.db.execute('CREATE VIRTUAL TABLE notes USING fts5(title,topic,scope)')
        self.by_topic = {}
        self.scopes = dict(SCOPES)
        for i, d in self.docs.items():
            self.by_topic.setdefault(d['topic'], []).append(i)
            for w in d['scope']:
                self.scopes.setdefault(w, '')
            fields = (d['title'], d['topic'], ' '.join(sorted(d['scope'])))
            self.db.execute('INSERT INTO notes(rowid,title,topic,scope) VALUES(?,?,?,?)',
                            [i] + [' '.join(terms(s)) for s in fields])
        self.db.commit()
        self.topics = sorted(self.by_topic)
        self.aliases = {k: ALIASES.get(k, '') for k in self.topics}
        self.encode = scale['encoder']()
        self.concepts = self.encode([t + ' ' + self.aliases[t] for t in self.topics])
        assert np.isfinite(self.concepts).all()

    def search(self, text, removed=None, source=None, record_id=None):
        text = text[:160]
        start = perf_counter()
        literal, named, context = resolve(text, self.aliases, self.scopes)
        vec = self.encode(['为这个句子生成表示以用于检索相关文章：' + text])[0]
        scores = self.concepts @ vec
        added = {self.topics[j] for j in np.argsort(-scores, kind='stable')[:2] if scores[j] >= THRESHOLD}
        vector_ms = scale['ms'](start)
        def allowed(i):
            return (i != removed and (not source or self.docs[i]['source'] == source)
                    and (not record_id or record_id == f'm{i:04}'))
        expr = ' OR '.join('"' + word + '"' for word in terms(text))
        # Compute BM25 only for lexical matches. Structured-only hits keep score zero.
        hits = {}
        if expr:
            rows = self.db.execute('SELECT rowid,-bm25(notes,2,2,1) FROM notes WHERE notes MATCH ?', (expr,))
            hits = {i: score for i, score in rows if allowed(i)}
        primary = sorted(hits, key=lambda i: (-hits[i], i))[:LIMIT]
        results = {}
        for arm, topics in zip(ARMS, [literal, named, named | added]):
            ids = set(primary)
            for topic in sorted(topics):
                ids.update(i for i in self.by_topic[topic] if allowed(i))
            pool = {i: hits.get(i, 0.0) for i in ids}
            best = min(pool, key=lambda i: (-pool[i], i)) if pool else None
            pick = rank(text, pool, self.docs, topics, context)
            assert pick is None or pick in pool
            results[arm] = dict(pool=ids, bm=best, pick=pick)
        assert results['literal']['pool'] <= results['alias']['pool'] <= results['expand']['pool']
        return results, sorted(added - named), vector_ms, scale['ms'](start)

    def respond(self, request):
        results, added, _, ms = self.search(request['query'], source=request.get('source'), record_id=request.get('id'))
        pick = results['expand']['pick']
        records = []
        if pick is not None:
            d = self.docs[pick]
            records.append(dict(id=f'm{pick:04}', title=d['title'], source=d['source'], time=d['time'], text=d['text']))
        return dict(records=records, added=added, ms=ms)


def benchmark(index):
    by_key = {q['key']:q['id'] for q in OLD['queries']}
    def legacy(q):
        return index.order[by_key[q]]
    questions = json.loads((HERE / 'questions.json').read_text(encoding='utf-8-sig'))
    assert len(questions) == len(set(q[0] for q in questions)) == 20
    rows = []
    def test(key, group, text, target=None, removed=None):
        res, added, vec_ms, ms = index.search(text, removed)
        record = dict(key=key, group=group, text=text, target=target, added=added, vecMs=vec_ms, ms=ms)
        for arm, entry in res.items():
            ids = entry.pop('pool')
            assert removed not in ids
            record[arm] = dict(size=len(ids), hit=target in ids, **entry)
        rows.append(record)
    for q in OLD['queries']:
        for field in ('original','variant'):
            key = q['key'] + '/' + field
            test(key, field, q[field], legacy(q['key']))
            test(key + '/removed', 'removed', q[field], removed=legacy(q['key']))
    for q in json.loads((ROOT.parent / 'episodic-006' / 'gate.json').read_bytes())['rows']:
        if q['kind'] in ('detail', 'ambiguous', 'chat'):
            test(q['key'], q['kind'], q['text'])
    live = []
    for key, message, ref, goal in questions:
        target = None if ref is None else legacy(ref) if isinstance(ref, str) else index.order[9980 + ref]
        group = 'repeat' if isinstance(ref, str) else 'new' if ref is not None else 'control'
        test('gpt/' + key, group, message, target)
        live.append(dict(id=key, message=message, goal=goal, target=None if target is None else f'm{target:04}'))
    assert len(rows) == len(set(r['key'] for r in rows)) == 252
    print('concepts', len(index.topics), 'groups: n, literal / alias / expand (coverage, BM25, rerank, return)')
    for group in dict.fromkeys(r['group'] for r in rows):
        sample = [r for r in rows if r['group'] == group]
        print(group, len(sample), end=' ')
        for arm in ARMS:
            print([sum(r[arm]['hit'] for r in sample),
                   *[sum(r['target'] is not None and r[arm][k] == r['target'] for r in sample) for k in ('bm','pick')],
                   sum(r[arm]['pick'] is not None for r in sample)], end=' ')
        print()
    OUT.mkdir(exist_ok=True)
    for name, data in [('bench',rows),('cases',live)]:
        (OUT / (name + '.json')).write_text(json.dumps(data, ensure_ascii=False), encoding='utf8')


if __name__ == '__main__':
    engine = Index()
    if '--serve' in sys.argv:
        print(json.dumps(dict(size=len(engine.docs))), flush=True)
        for line in sys.stdin:
            print(json.dumps(engine.respond(json.loads(line))), flush=True)
    else:
        benchmark(engine)
