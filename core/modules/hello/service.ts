import {
  HELLO_APPLY_STEPS,
  HELLO_DRAFT_KEYS,
  HELLO_PRESET,
  clone,
  fail,
  initialHelloState,
  isHelloStep,
  keys,
  validateDraft,
  type HelloAbsDraft,
  type HelloExpectedSources,
  type HelloOperation,
  type HelloRestHours,
  type HelloState,
  type HelloStep,
} from './schema.ts'

const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const OPERATION_ID_RE = /^[a-zA-Z0-9_-]{1,100}$/

export interface HelloPanelSnapshot<TGeneration = number> {
  generation: TGeneration
  state?: { name?: unknown; prompt?: unknown; [key: string]: unknown }
  [key: string]: unknown
}

export interface HelloAbsSettings<TRevision = string | number | null> extends HelloAbsDraft {
  revision: TRevision
  mode: string
  [key: string]: unknown
}

export interface HelloPerceptionSnapshot<TControlRevision extends string | number | null = string | number | null> {
  supported?: boolean
  requested: boolean
  controlRevision?: TControlRevision | null
  state?: string
  [key: string]: unknown
}

export interface HelloSocialSnapshot {
  configured?: boolean
  dingtalk?: { connected?: boolean; ownerBound?: boolean }
  [key: string]: unknown
}

export interface HelloStorePort {
  read(): Promise<HelloState | null>
  write(state: HelloState, expectedRevision: number | null): Promise<unknown>
}

export interface HelloPanelPort<TGeneration = number> {
  read(): Promise<HelloPanelSnapshot<TGeneration>> | HelloPanelSnapshot<TGeneration>
  patchIdentity(input: { expectedGeneration: TGeneration; name: string; prompt?: string }): Promise<unknown>
}

export interface HelloAbsPort<TRevision = string | number | null> {
  readSettings(): Promise<HelloAbsSettings<TRevision>>
  updateSettings(input: { expectedRevision: TRevision; timeScale: number; restHours: HelloRestHours }): Promise<unknown>
}

export interface HelloPerceptionPort<TControlRevision extends string | number | null = string | number | null> {
  inspect(): Promise<HelloPerceptionSnapshot<TControlRevision>>
  setRequested(
    requested: boolean,
    expected?: { expectedControlRevision: NoInfer<TControlRevision> | null; expectedRequested: boolean },
  ): Promise<unknown>
}

export interface HelloSocialPort {
  inspect(): Promise<HelloSocialSnapshot | null>
}

export interface HelloServiceOptions<
  TPanelGeneration = number,
  TAbsRevision = string | number | null,
  TControlRevision extends string | number | null = string | number | null,
> {
  store: HelloStorePort
  panel: HelloPanelPort<TPanelGeneration>
  abs: HelloAbsPort<TAbsRevision>
  perception: HelloPerceptionPort<TControlRevision>
  social?: HelloSocialPort | null
  installationExisting?: boolean
  readCommittedImport?: () => Promise<string | null>
  isMigrationBusy?: () => boolean
  now?: () => string
}

interface HelloCurrentSnapshot<
  TPanelGeneration = number,
  TAbsRevision = string | number | null,
  TControlRevision extends string | number | null = string | number | null,
> {
  panel: HelloPanelSnapshot<TPanelGeneration>
  abs: HelloAbsSettings<TAbsRevision>
  perception: HelloPerceptionSnapshot<TControlRevision>
  social: HelloSocialSnapshot | null
}

function errorCode(error: unknown, fallback = 'HELLO_STEP_FAILED'): string {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') return error.code
  return fallback
}

function errorOutcome(error: unknown): unknown {
  return error && typeof error === 'object' && 'outcome' in error ? error.outcome : undefined
}

function isFinalOperation(status: HelloOperation['status']): boolean {
  return status === 'completed' || status === 'abandoned'
}

export function createHelloService<
  TPanelGeneration = number,
  TAbsRevision = string | number | null,
  TControlRevision extends string | number | null = string | number | null,
>({
  store,
  panel,
  abs,
  perception,
  social,
  installationExisting = false,
  readCommittedImport = async () => null,
  isMigrationBusy = () => false,
  now = () => new Date().toISOString(),
}: HelloServiceOptions<TPanelGeneration, TAbsRevision, TControlRevision>) {
  let chain: Promise<unknown> = Promise.resolve()
  let closed = false

  const check = (): void => {
    if (closed) throw fail('HELLO_CLOSED')
    if (isMigrationBusy()) throw fail('MIGRATION_BUSY')
  }

  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    if (closed) return Promise.reject(fail('HELLO_CLOSED'))
    const task = chain.then(() => {
      check()
      return fn()
    })
    chain = task.catch(() => {})
    return task
  }

  async function current(): Promise<HelloCurrentSnapshot<TPanelGeneration, TAbsRevision, TControlRevision>> {
    check()
    return {
      panel: await panel.read(),
      abs: await abs.readSettings(),
      perception: await perception.inspect(),
      social: social ? await social.inspect() : null,
    }
  }

  const sources = (c: HelloCurrentSnapshot<TPanelGeneration, TAbsRevision, TControlRevision>): HelloExpectedSources => ({
    panelGeneration: c.panel.generation,
    absRevision: c.abs.revision,
    perceptionRequested: c.perception.requested,
    perceptionControlRevision: c.perception.controlRevision ?? null,
  })

  async function persist(state: HelloState): Promise<HelloState> {
    const revision = state.revision
    state.revision += 1
    await store.write(state, revision)
    return state
  }

  async function load(): Promise<HelloState> {
    let state = await store.read()
    if (!state) {
      const c = await current()
      const p = c.panel.state || {}
      const generation = Number(c.panel.generation)
      // Any persisted panel data or requested perception protects an existing installation.
      const existing = installationExisting ||
        Object.keys(p).length > 0 ||
        generation > 0 ||
        c.perception.requested ||
        Boolean(c.social?.configured || c.social?.dingtalk?.connected || c.social?.dingtalk?.ownerBound)
      state = initialHelloState({ existing, panel: p, abs: c.abs })
      validateDraft(state.draft)
      await store.write(state, null)
    }
    // Only durable migration evidence can retire a new-install draft. This also
    // repairs a crash (or failed Hello write) after the import committed.
    if (state.entryKind === 'new' && state.status !== 'completed' && await readCommittedImport()) {
      for (const op of state.operations) if (!isFinalOperation(op.status)) op.status = 'abandoned'
      state.status = 'completed'
      state.step = 'done'
      state.baseCompletedAt = now()
      await persist(state)
      return state
    }
    // A process may have died after its side effect and before journaling it.
    let changed = false
    for (const op of state.operations) {
      if (isFinalOperation(op.status)) continue
      for (const key of HELLO_APPLY_STEPS) {
        if (op.steps[key].status === 'applying') {
          op.steps[key].status = 'unknown'
          op.steps[key].error = 'HELLO_OUTCOME_UNKNOWN'
          op.status = 'partial'
          state.status = 'partial'
          changed = true
        }
      }
    }
    if (changed) await persist(state)
    return state
  }

  const assertRevision = (state: HelloState, revision: unknown): void => {
    if (state.revision !== revision) throw fail('HELLO_STALE_REVISION')
  }

  const busy = (state: HelloState): boolean => state.operations.some(op => !isFinalOperation(op.status))

  function getOperation(state: HelloState, id: string): HelloOperation {
    const op = state.operations.find(item => item.id === id)
    if (!op) throw fail('HELLO_OPERATION_NOT_FOUND')
    return op
  }

  async function execute(state: HelloState, op: HelloOperation): Promise<HelloOperation> {
    try {
      return await run(state, op)
    } catch (error) {
      op.status = 'partial'
      state.status = 'partial'
      op.error = errorCode(error)
      await persist(state)
      return clone(op)
    }
  }

  function observeStep(c: HelloCurrentSnapshot<TPanelGeneration, TAbsRevision, TControlRevision>, key: 'panel' | 'abs' | 'perception'): unknown {
    if (key === 'panel') return c.panel
    if (key === 'abs') return c.abs
    return { requested: c.perception.requested, controlRevision: c.perception.controlRevision ?? null }
  }

  async function run(state: HelloState, op: HelloOperation): Promise<HelloOperation> {
    const expectedSources = op.expectedSources
    if (!expectedSources) throw fail('HELLO_CORRUPT_STATE')
    for (const key of HELLO_APPLY_STEPS) {
      const step = op.steps[key]
      if (step.status === 'unknown') return clone(op)
      const c = await current()
      if (step.status === 'applied') {
        if (!equal(observeStep(c, key), step.observed)) {
          step.error = 'HELLO_SOURCE_CHANGED'
          op.status = 'partial'
          state.status = 'partial'
          await persist(state)
          return clone(op)
        }
        continue
      }
      if (
        (key === 'panel' && c.panel.generation !== expectedSources.panelGeneration) ||
        (key === 'abs' && c.abs.revision !== expectedSources.absRevision)
      ) {
        step.status = 'failed'
        step.error = 'HELLO_SOURCE_CHANGED'
        op.status = 'partial'
        state.status = 'partial'
        await persist(state)
        return clone(op)
      }
      if (
        key === 'perception' &&
        (c.perception.requested !== expectedSources.perceptionRequested ||
          (c.perception.controlRevision ?? null) !== expectedSources.perceptionControlRevision)
      ) {
        step.status = 'failed'
        step.error = 'HELLO_SOURCE_CHANGED'
        op.status = 'partial'
        state.status = 'partial'
        await persist(state)
        return clone(op)
      }
      check()
      step.status = 'applying'
      delete step.error
      await persist(state)
      try {
        check()
        if (key === 'panel') {
          const existing = typeof c.panel.state?.prompt === 'string' ? c.panel.state.prompt : undefined
          const hasExisting = Boolean(existing && existing.trim())
          if (hasExisting && existing !== op.input.prompt) throw fail('HELLO_EXISTING_PERSONA_PROTECTED')
          await panel.patchIdentity({
            expectedGeneration: c.panel.generation,
            name: op.input.name,
            ...(!hasExisting ? { prompt: op.input.prompt } : {}),
          })
          const observedPanel = await panel.read()
          step.observed = observedPanel
          const observedPrompt = typeof observedPanel.state?.prompt === 'string' ? observedPanel.state.prompt : ''
          if (observedPanel.state?.name !== op.input.name || observedPrompt !== (hasExisting ? existing : op.input.prompt)) {
            throw fail('HELLO_VERIFY_FAILED', 'unknown')
          }
        } else if (key === 'abs') {
          await abs.updateSettings({ expectedRevision: c.abs.revision, ...clone(op.input.abs) })
          const observedAbs = await abs.readSettings()
          step.observed = observedAbs
          if (
            observedAbs.timeScale !== op.input.abs.timeScale ||
            !equal(observedAbs.restHours, op.input.abs.restHours) ||
            observedAbs.mode !== c.abs.mode
          ) {
            throw fail('HELLO_VERIFY_FAILED', 'unknown')
          }
        } else {
          if (expectedSources.perceptionControlRevision !== null) {
            await perception.setRequested(op.input.perceptionRequested, {
              expectedControlRevision: c.perception.controlRevision ?? null,
              expectedRequested: expectedSources.perceptionRequested,
            })
          } else if (op.input.perceptionRequested || c.perception.requested) {
            throw fail('HELLO_PERCEPTION_UNSUPPORTED')
          }
          const p = await perception.inspect()
          step.observed = { requested: p.requested, controlRevision: p.controlRevision ?? null }
          if (p.requested !== op.input.perceptionRequested || (p.requested && p.state !== 'running')) {
            throw fail('HELLO_PERCEPTION_NOT_RUNNING', 'unknown')
          }
        }
        step.status = 'applied'
        await persist(state)
      } catch (error) {
        step.status = errorOutcome(error) === 'not_applied' ? 'failed' : 'unknown'
        step.error = errorCode(error)
        op.status = 'partial'
        state.status = 'partial'
        await persist(state)
        return clone(op)
      }
    }
    const final = await current()
    for (const key of HELLO_APPLY_STEPS) {
      if (
        !equal(observeStep(final, key), op.steps[key].observed) ||
        (key === 'perception' && op.input.perceptionRequested && final.perception.state !== 'running')
      ) {
        op.steps[key].error = 'HELLO_SOURCE_CHANGED'
        op.status = 'partial'
        state.status = 'partial'
        await persist(state)
        return clone(op)
      }
    }
    op.status = 'completed'
    state.status = 'completed'
    state.step = 'done'
    state.baseCompletedAt = now()
    await persist(state)
    return clone(op)
  }

  return {
    close: async (): Promise<void> => {
      closed = true
      await chain
    },
    bootstrap: () => serial(async () => {
      const state = await load()
      const c = await current()
      return {
        state: clone(state),
        current: c,
        expectedSources: sources(c),
        presetPrompt: HELLO_PRESET.body,
        preset: HELLO_PRESET,
      }
    }),
    saveDraft: (input: { expectedRevision: number; patch: unknown; step?: HelloStep | string }) => serial(async () => {
      check()
      const state = await load()
      assertRevision(state, input.expectedRevision)
      if (busy(state)) throw fail('HELLO_OPERATION_PENDING')
      keys(input.patch, HELLO_DRAFT_KEYS)
      const draft = validateDraft({ ...state.draft, ...clone(input.patch) })
      const rawExisting = (await panel.read()).state?.prompt
      const existing = typeof rawExisting === 'string' ? rawExisting : undefined
      if (existing?.trim()) {
        if (Object.hasOwn(input.patch, 'prompt') && existing !== input.patch.prompt) {
          throw fail('HELLO_EXISTING_PERSONA_PROTECTED')
        }
        // A draft is not authority to replace settings edited outside Hello.
        // Carry the current protected value forward when the client omits it.
        draft.prompt = existing
        validateDraft(draft)
      }
      if (input.step !== undefined && !isHelloStep(input.step)) throw fail('HELLO_INVALID_STEP')
      if (state.status === 'completed') throw fail('HELLO_ALREADY_COMPLETED')
      state.draft = draft
      state.step = input.step || state.step
      await persist(state)
      return clone(state)
    }),
    applyBase: (input: { operationId: string; expectedRevision: number; expectedSources: HelloExpectedSources }) => serial(async () => {
      check()
      const state = await load()
      if (typeof input.operationId !== 'string' || !OPERATION_ID_RE.test(input.operationId)) {
        throw fail('HELLO_INVALID_OPERATION_ID')
      }
      const previous = state.operations.find(item => item.id === input.operationId)
      if (previous) {
        if (previous.requestRevision !== input.expectedRevision || !equal(previous.expectedSources, input.expectedSources)) {
          throw fail('HELLO_OPERATION_CONFLICT')
        }
        return clone(previous)
      }
      assertRevision(state, input.expectedRevision)
      if (state.status === 'completed') throw fail('HELLO_ALREADY_COMPLETED')
      if (busy(state)) throw fail('HELLO_OPERATION_PENDING')
      const completeDraft = validateDraft(state.draft, true)
      const c = await current()
      if (!equal(sources(c), input.expectedSources)) throw fail('HELLO_SOURCE_CHANGED')
      if (completeDraft.perceptionRequested && !c.perception.supported) throw fail('HELLO_PERCEPTION_UNSUPPORTED')
      const op: HelloOperation = {
        id: input.operationId,
        requestRevision: input.expectedRevision,
        input: clone(completeDraft),
        expectedSources: clone(input.expectedSources),
        status: 'applying',
        steps: {
          panel: { status: 'pending' },
          abs: { status: 'pending' },
          perception: { status: 'pending' },
        },
        createdAt: now(),
      }
      // Keep all IDs to avoid replaying an evicted request; bounded capacity fails closed.
      if (state.operations.length >= 128) throw fail('HELLO_OPERATION_LIMIT')
      state.operations.push(op)
      state.status = 'applying'
      await persist(state)
      return execute(state, op)
    }),
    resume: ({ operationId }: { operationId: string }) => serial(async () => {
      check()
      const state = await load()
      const op = getOperation(state, operationId)
      if (isFinalOperation(op.status)) return clone(op)
      return execute(state, op)
    }),
    inspectOperation: (input: string | { operationId: string }) => serial(async () => {
      const id = typeof input === 'string' ? input : input.operationId
      return clone(getOperation(await load(), id))
    }),
    abandon: ({ operationId, expectedRevision }: { operationId: string; expectedRevision: number }) => serial(async () => {
      const state = await load()
      assertRevision(state, expectedRevision)
      const op = getOperation(state, operationId)
      if (op.status === 'completed') throw fail('HELLO_ALREADY_COMPLETED')
      op.status = 'abandoned'
      state.status = 'draft'
      state.step = 'perception'
      const c = await current()
      const panelName = typeof c.panel.state?.name === 'string' && c.panel.state.name ? c.panel.state.name : '大肥鱼'
      const panelPrompt = typeof c.panel.state?.prompt === 'string' && c.panel.state.prompt ? c.panel.state.prompt : HELLO_PRESET.body
      state.draft = {
        name: panelName,
        prompt: panelPrompt,
        perceptionRequested: null,
        abs: { timeScale: c.abs.timeScale, restHours: clone(c.abs.restHours) },
      }
      await persist(state)
      return clone(state)
    }),
    skipDingtalk: ({ expectedRevision }: { expectedRevision: number }) => serial(async () => {
      const state = await load()
      assertRevision(state, expectedRevision)
      state.dingtalk.status = 'skipped'
      await persist(state)
      return clone(state)
    }),
  }
}
