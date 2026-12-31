// Loaded by Pi only for an authorized owner companion turn. The session stores a placeholder.
// Substitute the actual redacted workbench result in the in-flight model context only.
interface PiToolSpec {
  readonly function: {
    readonly name: string
    readonly description?: string
    readonly parameters?: Record<string, unknown>
  }
}

interface PiExtensionMessage {
  readonly role?: string
  readonly toolCallId?: string
  readonly content?: unknown
}

interface PiExtensionHost {
  registerTool(tool: {
    readonly name: string
    readonly label: string
    readonly description?: string
    readonly parameters?: Record<string, unknown>
    execute(
      id: string,
      args: unknown,
      signal: unknown,
      update: unknown,
      ctx: { readonly ui: { input(title: string, placeholder: string): Promise<string | undefined> } },
    ): Promise<{ content: { type: 'text'; text: string }[]; details: Record<string, never> }>
  }): void
  on(
    event: 'context',
    handler: (event: { readonly messages: readonly PiExtensionMessage[] }) => Promise<{ messages: PiExtensionMessage[] }>,
  ): void
}

export default function registerWorkHandoff(pi: PiExtensionHost): void {
  const tools = JSON.parse(process.env.CHONKYFISH_WORK_HANDOFF_TOOLS || '[]') as readonly PiToolSpec[]
  const evidence = new Map<string, string>()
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
    messages: event.messages.map(message => (
      message.role === 'toolResult' && typeof message.toolCallId === 'string' && evidence.has(message.toolCallId)
        ? { ...message, content: [{ type: 'text', text: evidence.get(message.toolCallId)! }] }
        : message
    )),
  }))
}
