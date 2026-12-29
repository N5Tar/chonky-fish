// Local providers sometimes require a one-character placeholder. Treat short
// placeholders as tokens, so a "k" does not block every "work" tool argument.
export function containsCredential(text, secret) {
  if (!secret || typeof text !== 'string' || !text.includes(secret)) return false
  if (secret.length >= 4) return true
  for (let start = text.indexOf(secret); start !== -1; start = text.indexOf(secret, start + 1)) {
    if (!/[a-z0-9]/i.test(text.charAt(start - 1) + text.charAt(start + secret.length))) return true
  }
  return false
}

// A compatible endpoint may reflect the Authorization value in an error, a
// reply, or even tool arguments. Hold back a possible prefix across deltas.
export function credentialFilter(secret, onDelta) {
  let pending = '', full = ''
  const reject = () => { throw new Error('服务响应包含连接凭据，已阻止显示。') }
  function check(text) {
    if (containsCredential(text, secret)) reject()
  }
  function write(chunk, final = false) {
    const value = pending + chunk
    check(value)
    let end = value.length
    if (secret && !final) {
      for (let i = Math.max(0, value.length - secret.length + 1); i < value.length; i++) {
        if (value[i] === secret[0] && secret.startsWith(value.slice(i))) { end = i; break }
      }
    }
    pending = value.slice(end)
    const delta = value.slice(0, end)
    if (delta && onDelta) {
      full += delta
      try { onDelta(delta, full) } catch { /* Listener failure must not replay the request. */ }
    }
    return delta
  }
  return {
    check, write,
    redact: value => secret && typeof value === 'string' ? value.replaceAll(secret, '••••') : value,
    finish(message) {
      check(message?.content)
      for (const call of message?.tool_calls || []) {
        check(call.id)
        check(call.function?.name)
        check(call.function?.arguments)
      }
      return write('', true)
    },
  }
}
