"""006. Compare fixed retrieval gates on the cached 005 corpus, without changing it."""
import hashlib
import json
import runpy
from pathlib import Path

scale = runpy.run_path(str(Path(__file__).with_name('run-episodic-scale.py')))
import numpy as np

source = scale['ROOT']
out = source.parent / 'episodic-006'
out.mkdir(exist_ok=True)
raw = (source / 'corpus.json').read_bytes()
assert hashlib.sha256(raw).hexdigest() == json.loads((source / 'build.json').read_text())['digest']
data = json.loads(raw)
docs = data['docs']
vectors = np.load(source / 'vectors.npy', mmap_mode='r')
assert vectors.shape == (len(docs), 512)
encode = scale['encoder']()

# 每组前六题校准，其余留测。不把类别、期望值或历史轮次传给模型。
extra = {
    'detail': [
        '上次小白跑出门是几点？', '我的手机掉进缝里之后修了多少钱？', '停电那天阿芳一共拿来几根蜡烛？',
        '我找回的行李箱是什么颜色？', '带我下山的护林员叫什么名字？', '我准备搬去哪个城市？',
        '上回帮我转移摊位的志愿者有几人？', '邻居借我的备用钥匙挂了什么挂件？',
        '我上次说要报考哪所大学的研究生？', '我想学琴的老师叫什么？', '我打算买多少平方米的房子？',
        '我平时喝的豆浆要加几勺糖？', '我通勤一般坐几号地铁？', '我最喜欢哪位民谣歌手？',
        '我游泳一次游多长时间？', '我火锅最爱点什么菜？', '我家的猫今年几岁了？',
        '我的生日具体是几号？', '我的航班几点降落？', '那本书的作者叫什么名字？',
    ],
    'ambiguous': [
        '我把伞落下那次是谁送回来的？', '当时我在考虑的事情决定了吗？', '我最近首选的是什么？',
        '还好那天有人帮忙，你记得是谁吗？', '上次我改过的那个名字是什么？', '当时是谁帮我找回东西的？',
        '我又想起那回忘了带雨具的事，谁给我送的？', '我上次跟你说想做的事是什么？',
        '之前我跟你说我更喜欢哪个来着？', '你记得那次是谁帮我解围的吗？', '上次我更正的那个地点是哪儿？',
        '那天有个人帮了我，我说的是谁？', '后来帮我把东西拿回来的人叫什么？', '你还记得我说没拿定主意的是什么吗？',
        '之前我选的那个叫什么名字？', '我说过最喜欢什么来着？', '那次出门遇到麻烦，是谁帮忙的？',
        '我提过一个还在犹豫的计划，是什么？', '还记得我上次说错又改口的是什么吗？', '帮我送伞的那个人是谁？',
    ],
    'chat': [
        '今天又加班了。', '早上好！', '刚吃完早餐。', '刚刚看到路边有只猫。', '等地铁好无聊。', '我先去睡一觉。',
        '明天可能会下雨，记得带伞。', '今天忙得够呛。', '刚听完一首民谣，真好听。', '最近天气适合游泳。',
        '我去给手机充个电。', '外面怎么又停电了。', '今天地铁太挤了。', '刚看到一束百合花。',
        '周末终于到了。', '火锅看起来好香啊。', '今天整理了一下书架。', '买房可真累。', '我到家啦。', '晚安。',
    ],
}


def rank(text):
    q = encode(['为这个句子生成表示以用于检索相关文章：' + text])[0]
    scores = vectors @ q
    return [(int(i), float(scores[i])) for i in np.argsort(-scores, kind='stable')[:4]]


rows = []


def add(key, split, kind, text, ranked, target=None):
    rows.append(dict(key=key, split=split, kind=kind, text=text, target=target,
                     ids=[i for i, _ in ranked[:3]], scores=[s for _, s in ranked[:3]]))


for item in data['queries']:
    split = 'dev' if int(item['key'].split('-')[1]) <= 3 else 'test'
    for style in ('original', 'variant'):
        text = item[style]
        ranked = rank(text)
        key = item['key'] + '/' + style
        add(key, split, 'answer', text, ranked, item['id'])
        filtered = [(i, s) for i, s in ranked if i != item['id']]
        add(key + '/removed', split, 'removed', text, filtered)
        assert item['id'] not in rows[-1]['ids']
for kind, prompts in extra.items():
    assert len(prompts) == 20
    for i, text in enumerate(prompts):
        add(kind + str(i+1), 'dev' if i < 6 else 'test', kind, text, rank(text))
assert len({r['key'] for r in rows}) == 232
assert not ({r['text'] for r in rows if r['split'] == 'dev'} &
            {r['text'] for r in rows if r['split'] == 'test'})


def decide(row, threshold, gap):
    if not row['ids']:
        return 'none'
    best, second = row['scores'][:2]
    if best < threshold:
        return 'none'
    if best - second < gap:
        return 'ask'
    return '1'


def utility(r, action):
    # 一次误用抵消四次正确召回。过度澄清也计成本。
    if action == 'ask':
        return 1 if r['kind'] == 'ambiguous' else -0.25
    if action == 'none':
        return 0
    return 1 if r['target'] == r['ids'][0] else -4


def tune(gaps):
    dev = [r for r in rows if r['split'] == 'dev']
    candidates = [(sum(utility(r, decide(r, t/100, g/100)) for r in dev), t, g)
                  for t in range(0, 101) for g in gaps]
    _, t, g = max(candidates)
    return t/100, g/100


params = {'always': (0, 0), 'score': tune([0]), 'margin': tune(range(21))}
for row in rows:
    row['decisions'] = {k: decide(row, *v) for k, v in params.items()}
assert all(decide({'ids': []}, *v) == 'none' for v in params.values())
(out / 'gate.json').write_text(json.dumps(dict(params=params, rows=rows), ensure_ascii=False), encoding='utf8')
print(params)
for k in params:
    for kind in ['answer', 'removed', *extra]:
        subset = [r for r in rows if r['split'] == 'test' and r['kind'] == kind]
        print(k, kind, len(subset), 'use/ask/none', *[sum(r['decisions'][k] == a for r in subset)
              for a in ('1', 'ask', 'none')], 'correct use',
              sum(r['decisions'][k] == '1' and r['ids'][0] == r['target'] for r in subset))
