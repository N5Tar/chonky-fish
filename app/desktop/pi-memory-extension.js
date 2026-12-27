// Loaded by Pi only for a companion turn. The session stores a placeholder.
// Substitute the actual evidence in the in-flight model context only.
export default function registerMemory(pi) {
  const tools = JSON.parse(process.env.CHONKYFISH_MEMORY_TOOLS || '[]')
  const evidence = new Map()
  for (const { function: def } of tools) {
    pi.registerTool({
      ...def, label: def.name,
      async execute(id, args, signal, update, ctx) {
        const value = await ctx.ui.input('chonkyfish.memory', JSON.stringify({ name: def.name, args }))
        evidence.set(id, value || '[]')
        return { content: [{ type: 'text', text: '本轮记忆工具已返回。' }], details: {} }
      },
    })
  }
  pi.on('context', async event => ({
    messages: event.messages.map(message => message.role === 'toolResult' && evidence.has(message.toolCallId)
      ? { ...message, content: [{ type: 'text', text: evidence.get(message.toolCallId) }] }
      : message),
  }))
}
