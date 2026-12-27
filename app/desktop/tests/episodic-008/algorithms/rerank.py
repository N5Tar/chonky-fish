"""Fixed retrieval rules for experiment 008. No question IDs or labels."""
import re


def resolve(text, aliases, scopes):
    literal = {topic for topic in aliases if topic in text}
    named = literal | {topic for topic, words in aliases.items()
                       if any(w in text for w in words.split())}
    context = {term for term, words in scopes.items()
               if term in text or any(w in text for w in words.split())}
    return literal, named, context


def rank(text, pool, docs, topics, context):
    # A missing fine-grained field cannot be established by general topic similarity.
    detail = re.search(r'几号|几点|几人|几根|几岁|几勺|多长时间|多少|多少钱|花了多少|几排|'
                       r'成交价|什么颜色|姓名|叫什么名字|名字是什么|叫什么名|挂件|作者|歌手|哪所|哪个城市|什么菜', text)
    ask_name = re.search('名字|叫什|取名|称呼', text)
    if re.search('谁|帮忙|救急|搭把手', text):
        purpose = {'求助经过', '经历对照'}
    elif re.search('进展|决定|计划|打算|确定|下决心|定了|定论|考虑', text):
        purpose = {'计划进展'}
    elif re.search('喜欢|喜好|口味|首选|偏好|中意|一般|通常', text):
        purpose = {'当前偏好'}
    else:
        purpose = set()
    kept = []
    for i, bm in pool.items():
        d = docs[i]
        if d['source'] != '主人亲述' or d['status'] != '有效' or d['subject'] != '本人':
            continue
        if d['topic'] not in topics:
            continue
        if detail and not (ask_name and d['name']):
            continue
        if d['purpose'] == '经历对照':
            if not d['scope'].intersection(context):
                continue
        elif not d['scope'].issubset(context):
            continue
        exact = int(d['topic'] in text)
        grade = (exact, len(d['scope'] & context), int(d['purpose'] in purpose))
        kept.append((grade, bm, i))
    kept.sort(key=lambda x: (x[0], x[1], -x[2]), reverse=True)
    # Unresolved alternatives with identical semantic grade should not be decided by rowid.
    if len(kept) > 1 and kept[0][:2] == kept[1][:2]:
        return None
    return kept[0][2] if kept else None
