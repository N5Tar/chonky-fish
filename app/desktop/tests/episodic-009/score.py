"""009: static input controls, then dialogue scoring and tool replay. No GPT requests."""
import json
from pathlib import Path
import subprocess
import sys
from collections import defaultdict, Counter
from statistics import median

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'episodic-008'))
from search import Index, ROOT, resolve
from algorithms.context import complete_query

OUT = ROOT.parent / 'episodic-009'
STRATEGIES = ('agent', 'current', 'window', 'fallback', 'selective', 'anchored')
ARMS = ('alias', 'expand')
scenes = json.loads(subprocess.check_output([
    'node', '--input-type=module', '-e',
    "import scenes from './scenes.mjs';console.log(JSON.stringify(scenes))"
], cwd=HERE))
assert len(scenes) == len({s['id'] for s in scenes}) == 12
assert all(len(s['turns']) == 4 for s in scenes)
assert all(bool(t.get('target')) == (t['kind'] in ('hint','lookup')) for s in scenes for t in s['turns'])


def retrieve(engine, text, call=None):
    call = call or {}
    assert len(text) <= 160, 'replay would truncate query'
    result = engine.search(text, source=call.get('source'), record_id=call.get('recordId'))[0]
    return {arm: f"m{r['pick']:04}" if r['pick'] is not None else None for arm, r in result.items()}


def compare(t, stats, name, picks):
    # For gap/chat, a nonempty return is exposure only, not an incorrect reply.
    if t['kind'] in ('lookup', 'hint'):
        target = t['target']
        stats[name, t['kind'], 'hit'] += target in picks
        stats[name, t['kind'], 'wrong'] += any(p and p != target for p in picks)
    else:
        stats[name, t['kind'], 'nonempty'] += any(picks)


def main():
    inputs = '--inputs' in sys.argv
    report = '--report' in sys.argv
    assert not (inputs and report)
    if not inputs:
        rows = [json.loads(s) for s in (OUT / 'gpt.jsonl').read_text(encoding='utf8').splitlines()]
        index = {r['id']: r for r in rows}
        assert len(rows) == len(index) == len(scenes)
    engine = Index()
    def parse(text):
        return resolve(text, engine.aliases, engine.scopes)[1:]
    if report:
        marks = json.loads((OUT / 'marks.json').read_text(encoding='utf-8-sig'))
        assert set(marks) == {s['id'] for s in scenes}
    comparison = Counter()
    differences = Counter()
    summary = defaultdict(Counter)
    times = defaultdict(list)
    complete = 0
    for scene in scenes:
        key = scene['id']
        if not inputs:
            row = index[key + '/tool']
            assert row['model'] == 'gpt-6.3-astra' and len(row['turns']) == 4
        if report:
            bits = marks[key]
            assert isinstance(bits, str) and len(bits) == 4 and set(bits) <= set('01')
            complete += bits == '1111'
        history, seen = [], set()
        for i, t in enumerate(scene['turns']):
            kind = t['kind']
            text = t['message']
            label = f'{key}/{i+1}'
            history.append(text)
            window = ' '.join(history[-3:])
            target = t.get('target')
            if target:
                assert int(target[1:]) in engine.docs
            if inputs:
                single = retrieve(engine, text)
                joined = retrieve(engine, window)
                for arm in ARMS:
                    compare(t, comparison, 'user/' + arm, [single[arm]])
                    compare(t, comparison, 'history/' + arm, [joined[arm]])
                if kind in ('lookup','hint'):
                    print(label, target, single, joined)
                continue
            a = row['turns'][i]
            assert a['reply'].strip() and a['ms'] > 0
            calls = a['calls']
            picks = {name + '/' + arm: [] for name in STRATEGIES for arm in ARMS}
            for call in calls:
                q = call['query']
                assert q.strip()
                result = retrieve(engine, q, call)
                pick = result['expand']
                assert call['result'] == ([pick] if pick else []), (label, call)
                if report:
                    combined = text + ' ' + q
                    current = retrieve(engine, combined, call)
                    joined = retrieve(engine, window + ' ' + q, call)
                    query = complete_query(combined, history[:-1], parse)
                    extra = retrieve(engine, query, call) if query else {}
                    for arm in ARMS:
                        base = result[arm] or current[arm]
                        picks['agent/' + arm].append(result[arm])
                        picks['current/' + arm].append(current[arm])
                        picks['window/' + arm].append(joined[arm])
                        picks['fallback/' + arm].append(base or joined[arm])
                        picks['selective/' + arm].append(base or extra.get(arm))
                        picks['anchored/' + arm].append(current[arm] or extra.get(arm))
            if not report:
                print(label, text, '|', t['goal'], '\n ', a['reply'].strip())
                continue
            for name, values in picks.items():
                compare(t, comparison, name, values)
            for name in STRATEGIES:
                differences[name] += sum(x != y for x, y in zip(
                    picks[name + '/alias'], picks[name + '/expand'], strict=True))
            observed = picks['agent/expand']
            s = summary[kind]
            s.update(n=1, passed=int(bits[i]), used=int(bool(calls)), calls=len(calls),
                     nonempty=int(any(observed)), retry=int(len(calls)>1))
            if target:
                s.update(prior=int(target in seen), first=int(bool(observed) and observed[0] == target),
                         hit=int(target in observed), available=int(target in seen or target in observed))
            seen.update(p for p in observed if p)
            times[len(calls)].append(a['ms'])
            changed = {k:v for k,v in picks.items() if v != observed}
            print(label, bits[i], target or '-', json.dumps(calls, ensure_ascii=False), changed or '')
    if report:
        print('all four passed', complete)
        print('calls with different returned IDs across vector conditions', dict(differences))
        for kind, stats in summary.items():
            print(kind, dict(stats))
        for count, values in sorted(times.items()):
            print('calls / n / ms median', count, len(values), median(values))
    if report or inputs:
        print('strategy / lookup hit / lookup wrong / hint hit / gap nonempty / chat nonempty / change nonempty / carry nonempty')
        for name in [s + '/' + a for s in (('user','history') if inputs else STRATEGIES) for a in ARMS]:
            print(name, *[comparison[name, group, metric] for group, metric in (
                ('lookup','hit'), ('lookup','wrong'), ('hint','hit'), ('gap','nonempty'),
                ('chat','nonempty'), ('change','nonempty'), ('carry','nonempty'))])


if __name__ == '__main__':
    main()
