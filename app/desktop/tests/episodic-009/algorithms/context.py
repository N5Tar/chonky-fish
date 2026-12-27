"""Post-hoc query completion. Receives only visible owner text and index vocabulary."""


def complete_query(query, previous, parse):
    topics, scope = parse(query)
    if topics or not scope:
        return None
    for message in reversed(previous[-2:]):
        prior, qualifiers = parse(message)
        if not prior:
            continue
        if len(prior) != 1:
            return None
        # Keep a prior qualifier only if it helps identify the topic itself
        # (e.g. 南站 identifies 接站, whereas 周二 does not).
        topic, = prior
        anchors = sorted(w for w in qualifiers if topic in parse(w)[0])
        return ' '.join([query, topic, *anchors])
    return None
