"""Post-hoc replay of the *same* GPT calls, no model requests or answer generation."""
import json
from collections import Counter
from search import Index, OUT, ARMS


def main():
    engine = Index()
    cases = json.loads((OUT / 'cases.json').read_bytes())
    rows = [json.loads(line) for line in (OUT / 'gpt.jsonl').read_text(encoding='utf8').splitlines()]
    calls = {r['id']: r['calls'] for r in rows}
    assert len(calls) == len(rows) == len(cases)
    counts = Counter()

    def retrieve(query, call):
        results, *_ = engine.search(query, source=call.get('source'), record_id=call.get('recordId'))
        def value(i):
            return f'm{i:04}' if i is not None else None
        return {**{arm: value(results[arm]['pick']) for arm in ARMS}, 'bm': value(results['expand']['bm'])}

    for case in cases:
        key, target = case['id'], case['target']
        trace = calls[key + '/tool']
        trials = []
        for call in trace:
            q = call['query']
            trial = retrieve(q, call)
            assert call['result'] == ([trial['expand']] if trial['expand'] else [])
            trial['combined'] = retrieve(case['message'] + ' ' + q, call)['expand']
            if trial['combined'] != trial['expand']:
                print(key, 'combined changed', trial['expand'], '->', trial['combined'])
            if trial['alias'] != trial['expand']:
                print(key, 'vector changed', trial['alias'], '->', trial['expand'])
            trials.append(trial)
        if not trials:
            continue
        for arm in trials[0]:
            picks = [t[arm] for t in trials]
            if target:
                counts[arm, 'first'] += picks[0] == target
                counts[arm, 'any'] += target in picks
                counts[arm, 'wrong'] += any(p and p != target for p in picks)
            else:
                counts[arm, 'nonempty'] += any(picks)
    print('arm / first hit / eventual hit / wrong document / nonempty on negative')
    for arm in (*ARMS, 'bm', 'combined'):
        print(arm, *[counts[arm, k] for k in ('first', 'any', 'wrong', 'nonempty')])


if __name__ == '__main__':
    main()
