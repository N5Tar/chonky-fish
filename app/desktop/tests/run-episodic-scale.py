"""005 offline retrieval benchmark. Run episodic-scale.mjs first."""
import hashlib
import json
import os
from pathlib import Path
import random
import sqlite3
import subprocess
import sys
from time import perf_counter

import psutil

ROOT = Path(__file__).resolve().parents[3] / '.ai' / 'episodic-005'
SIZES = (10, 100, 1000, 10000)
METHODS = ('title', 'body', 'vector', 'hybrid')
os.environ.update(OPENBLAS_NUM_THREADS='1', MKL_NUM_THREADS='1', OMP_NUM_THREADS='1',
                  RAYON_NUM_THREADS='1')
process = psutil.Process()


def memory():
    info = process.memory_info()
    return [round(x / 1e6, 2) for x in (info.rss, info.private, info.peak_wset)]


def ms(start):
    return round((perf_counter() - start) * 1000, 3)


def encoder():
    import numpy as np
    import onnxruntime as ort
    from tokenizers import Tokenizer
    tok = Tokenizer.from_file(str(ROOT / 'tokenizer.json'))
    tok.enable_padding()
    tok.enable_truncation(max_length=512)
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    options.inter_op_num_threads = 1
    session = ort.InferenceSession(str(ROOT / 'model_int8.onnx'), options,
                                   providers=['CPUExecutionProvider'])

    def encode(texts):
        tokens = tok.encode_batch(texts)
        inputs = {key: np.array([getattr(t, attr) for t in tokens], dtype=np.int64)
                  for key, attr in [('input_ids', 'ids'), ('attention_mask', 'attention_mask'),
                                    ('token_type_ids', 'type_ids')]}
        cls = session.run(None, inputs)[0][:, 0].copy()
        return cls / np.linalg.norm(cls, axis=1, keepdims=True)
    return encode


def terms(text):
    chars = ''.join(c for c in text if c.isalnum())
    return list(dict.fromkeys([chars[i:i+2] for i in range(len(chars)-1)] + list(chars)))


def prepare(data, digest):
    begin = perf_counter()
    encode = encoder()
    import numpy as np
    loaded = ms(begin)
    docs = data['docs']
    start = perf_counter()
    # 一次生成嵌套语料库的正文向量。查询在每次计时时独立编码。
    matrix = np.empty((len(docs), 512), dtype=np.float32)
    for i in range(0, len(docs), 16):
        matrix[i:i+16] = encode([d[1] for d in docs[i:i+16]])
    assert np.isfinite(matrix).all()
    elapsed = ms(start)
    np.save(ROOT / 'vectors.npy', matrix)
    (ROOT / 'build.json').write_text(json.dumps(dict(digest=digest, loadMs=loaded,
        encodeMs=elapsed, memoryMB=memory(), bytes=matrix.nbytes)))


def benchmark(data, size, method):
    before = memory()
    start = perf_counter()
    use_vector = method in ('vector', 'hybrid')
    use_fts = method != 'vector'
    docs = data['docs']
    queries = data['queries']
    # 10 条无法容纳 43 个不同答案。每组 10 题共用一个小库，尾组循环补足。
    pools = {}
    for q in queries:
        group = q['id'] // 10 if size == 10 else 0
        if group not in pools:
            ids = [(group * 10 + j) % len(queries) for j in range(10)] if size == 10 else list(range(size))
            random.Random(510 + group).shuffle(ids)
            pools[group] = ids
        q['pool'] = group
    databases, vectors = {}, {}
    if use_fts:
        for group, ids in pools.items():
            db = sqlite3.connect(':memory:')
            db.execute('CREATE VIRTUAL TABLE notes USING fts5(words)')
            col = 0 if method == 'title' else 1
            db.executemany('INSERT INTO notes(rowid,words) VALUES(?,?)',
                           ((j+1, ' '.join(terms(docs[k][col]))) for j, k in enumerate(ids)))
            db.commit()
            databases[group] = db
    index_ms = ms(start)
    if use_vector:
        encode = encoder()
        import numpy as np
        saved = np.load(ROOT / 'vectors.npy', mmap_mode='r')
        for group, ids in pools.items():
            vectors[group] = saved[ids]
        del saved
    setup_ms = ms(start)

    def search(group, text):
        ranks = []
        if use_fts:
            match = ' OR '.join('"' + word + '"' for word in terms(text))
            rows = databases[group].execute(
                'SELECT rowid FROM notes WHERE notes MATCH ? ORDER BY rank,rowid LIMIT 10', (match,))
            ranks.append([r[0]-1 for r in rows])
        if use_vector:
            query = encode(['为这个句子生成表示以用于检索相关文章：' + text])[0]
            scores = vectors[group] @ query
            ranks.append(np.argsort(-scores, kind='stable')[:10].tolist())
        if len(ranks) == 1:
            order = ranks[0]
        else:
            fused = {}
            for ranking in ranks:
                for pos, k in enumerate(ranking, 1):
                    fused[k] = fused.get(k, 0) + 1 / (60 + pos)
            order = sorted(fused, key=lambda k: (-fused[k], k))
        return [pools[group][k] for k in order[:3]]

    work = [(q, kind) for q in queries for kind in ('original', 'variant')]
    random.Random(42).shuffle(work)
    start = perf_counter()
    search(0, queries[0]['original'])
    first_ms = ms(start)
    for q, kind in work[:10]:
        search(q['pool'], q[kind])
    records = []
    for q, kind in work * 2:
        start = perf_counter()
        top = search(q['pool'], q[kind])
        records.append([q['key'], kind, top.index(q['id'])+1 if q['id'] in top else 0, ms(start)])
    assert [r[:3] for r in records[:86]] == [r[:3] for r in records[86:]]
    report = dict(size=size, method=method, before=before, after=memory(),
                  ftsMs=index_ms, setupMs=setup_ms, firstMs=first_ms, records=records)
    (ROOT / f'{size}-{method}.json').write_text(json.dumps(report))


def main():
    corpus = (ROOT / 'corpus.json').read_bytes()
    data = json.loads(corpus)
    digest = hashlib.sha256(corpus).hexdigest()
    if len(sys.argv) == 1:
        jobs = [['prepare']] + [[str(size), method] for size in SIZES for method in METHODS]
        for job in jobs:
            subprocess.run([sys.executable, __file__, *job], check=True)
            print(*job, 'OK', flush=True)
    elif sys.argv[1] == 'prepare':
        prepare(data, digest)
    else:
        assert json.loads((ROOT / 'build.json').read_text())['digest'] == digest
        benchmark(data, int(sys.argv[1]), sys.argv[2])


if __name__ == '__main__':
    main()
