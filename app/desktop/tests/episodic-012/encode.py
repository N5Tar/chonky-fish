"""Only the input question and concept lexicon are embedded. No memory body, facets or gold."""
import json
import runpy
import sys
from pathlib import Path
from time import perf_counter

scale=runpy.run_path(str(Path(__file__).resolve().parents[1]/'run-episodic-scale.py'))
import numpy as np

data=json.loads(sys.stdin.buffer.read())
start=perf_counter()
encode=scale['encoder']()
concepts=data['concepts']
matrix=encode([' '.join(row['terms']) for row in concepts])
assert np.isfinite(matrix).all()
setup=scale['ms'](start)
before=scale['memory']()
rows={}
for row in data['questions']:
    start=perf_counter()
    vec=encode(['为这个句子生成表示以用于检索相关文章：'+row['message']])[0]
    scores=matrix@vec
    assert np.isfinite(scores).all()
    rows[row['id']]={'scores':[[concepts[i]['topic'],float(scores[i])] for i in np.argsort(-scores,kind='stable')[:2]],'ms':scale['ms'](start)}
print(json.dumps(dict(setupMs=setup,before=before,after=scale['memory'](),rows=rows)))
