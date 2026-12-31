// Loaded by Pi only for a companion turn. The session stores a placeholder.
// Substitute the actual evidence in the in-flight model context only.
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

export default function registerMemory(pi: PiExtensionHost): void {
  const tools = JSON.parse(process.env.CHONKYFISH_MEMORY_TOOLS || '[]') as readonly PiToolSpec[]
  const evidence = new Map<string, string>()
  for (const { function: def } of tools) {
    pi.registerTool({
      ...def,
      label: def.name,
      async execute(id, args, _signal, _update, ctx) {
        const value = await ctx.ui.input('chonkyfish.memory', JSON.stringify({ name: def.name, args }))
        evidence.set(id, value || '[]')
        return { content: [{ type: 'text', text: '本轮记忆工具已返回。' }], details: {} }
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
