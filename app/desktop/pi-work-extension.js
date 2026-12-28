// Loaded by Pi only for an authorized owner companion turn. The session stores a placeholder.
// Substitute the actual redacted workbench result in the in-flight model context only.
export default function registerWorkHandoff(pi) {
  const tools = JSON.parse(process.env.CHONKYFISH_WORK_HANDOFF_TOOLS || '[]')
  const evidence = new Map()
  for (const { function: def } of tools) {
    pi.registerTool({
      ...def,
      label: def.name,
      async execute(id, args, _signal, _update, ctx) {
        const value = await ctx.ui.input('chonkyfish.work', JSON.stringify({ name: def.name, args }))
        evidence.set(id, value || '{"ok":false,"error":{"code":"HANDOFF_DISABLED","message":"工作台工具不可用。"}}')
        return { content: [{ type: 'text', text: '本轮工作台工具已返回。' }], details: {} }
      },
    })
  }
  pi.on('context', async event => ({
    messages: event.messages.map(message => message.role === 'toolResult' && evidence.has(message.toolCallId)
      ? { ...message, content: [{ type: 'text', text: evidence.get(message.toolCallId) }] }
      : message),
  }))
}
