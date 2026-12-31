// Trim only whole, unchanged lines so that the review shows the exact replacement.
function countLines(text: string, from: number, to: number): number {
  let count = 0
  for (let pos = from; pos < to; ) {
    const nl = text.indexOf('\n', pos)
    if (nl < 0 || nl >= to) return count + 1
    count++
    pos = nl + 1
  }
  return count
}

function renderLines(sign: '-' | '+', text: string, from: number, to: number): string {
  let out = ''
  for (let pos = from; pos < to; ) {
    const nl = text.indexOf('\n', pos)
    if (nl < 0 || nl >= to) return out + sign + text.slice(pos, to) + '\n\\ No newline at end of file\n'
    out += sign + text.slice(pos, nl + 1)
    pos = nl + 1
  }
  return out
}

function commonPrefix(a: string, b: string, limit: number): number {
  if (limit <= 64) {
    let p = 0
    while (p < limit && a.charCodeAt(p) === b.charCodeAt(p)) p++
    return p
  }
  let p = 0, step = 256
  while (p < limit) {
    const end = p + step < limit ? p + step : limit
    if (a.slice(p, end) === b.slice(p, end)) { p = end; if (step < 65536) step *= 2 }
    else if (step > 1) step >>>= 1
    else break
  }
  return p
}

function commonSuffix(a: string, b: string, floor: number): number {
  const limit = (a.length < b.length ? a.length : b.length) - floor
  if (limit <= 64) {
    let matched = 0
    while (matched < limit && a.charCodeAt(a.length - 1 - matched) === b.charCodeAt(b.length - 1 - matched)) matched++
    return matched
  }
  let matched = 0, step = 256
  while (matched < limit) {
    const next = matched + step < limit ? matched + step : limit
    if (a.slice(a.length - next, a.length - matched) === b.slice(b.length - next, b.length - matched)) {
      matched = next
      if (step < 65536) step *= 2
    } else if (step > 1) step >>>= 1
    else break
  }
  return matched
}

export function changePreview(path: string, before: string, after: string, creating: boolean): string {
  const header = '--- ' + (creating ? '/dev/null' : 'a/' + path) + '\n+++ b/' + path + '\n@@ -'
  if (before === after) {
    const start = countLines(before, 0, before.length)
    return header + start + ',0 +' + start + ',0 @@\n'
  }
  const minLen = before.length < after.length ? before.length : after.length
  const p = commonPrefix(before, after, minLen)
  const headEnd = p === 0 ? 0 : before.lastIndexOf('\n', p - 1) + 1
  const suffix = commonSuffix(before, after, headEnd)
  const aEnd = before.length - suffix, bEnd = after.length - suffix
  const aligned = (aEnd === headEnd && after.charCodeAt(bEnd - 1) === 10) ||
    (bEnd === headEnd && before.charCodeAt(aEnd - 1) === 10)
  let aTail = aEnd, bTail = bEnd
  if (!aligned) {
    const nl = before.indexOf('\n', aEnd)
    if (nl < 0) { aTail = before.length; bTail = after.length }
    else { const adv = nl - aEnd + 1; aTail = aEnd + adv; bTail = bEnd + adv }
  }
  const start = countLines(before, 0, headEnd)
  const del = countLines(before, headEnd, aTail)
  const add = countLines(after, headEnd, bTail)
  return header + (start + (del ? 1 : 0)) + ',' + del + ' +' + (start + (add ? 1 : 0)) + ',' + add + ' @@\n' +
    renderLines('-', before, headEnd, aTail) + renderLines('+', after, headEnd, bTail)
}
