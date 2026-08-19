/**
 * Package integration suite for `@xmoon76/dsh-subagent-router`. Boots the
 * REAL continuation graph (agent loop, tool registry, subagent runtime, spawn
 * provider, JSONL persistence) with a scripted LLM adapter and drives the
 * registered `subagent_start` tool through `ctx.tools.execute` — everything
 * downstream of the child boundary is the shipping code path.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as tool from '../src/index.ts'
import { bootHarness, cleanupRoots, textResponse, type Harness } from './harness.ts'

const testToolSignal = new AbortController().signal

let callCounter = 0
function callStart(ctx: Context, args: unknown, over: { agent?: unknown; signal?: AbortSignal } = {}) {
  const agent = 'agent' in over ? over.agent : undefined
  return ctx.tools.execute({
    signal: over.signal ?? testToolSignal,
    callId: CallId(`call-${++callCounter}`),
    name: 'subagent_start',
    arguments: args,
    ...agent !== undefined ? { agent: agent as never } : {},
  })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

/** Wait until a child's Activation released its handle (child settled). */
async function waitNoActivation(ctx: Context, childId: string): Promise<void> {
  await vi.waitFor(() => {
    expect(ctx.agents.get(SessionId(childId))).toBeUndefined()
  }, { timeout: 5_000 })
}

/** Load the durable child session and return its continuation descriptor. */
async function loadDescriptor(ctx: Context, childId: string) {
  const loaded = await ctx.sessionPersistence.load(SessionId(childId))
  const event = loaded.events.find(event => event.type === 'subagent/descriptor')
  return event?.type === 'subagent/descriptor' ? event.data : undefined
}
async function mountTool(h: Harness, config: Partial<tool.Config> = {}) {
  await h.ctx.plugin(tool, { executionMode: 'continuable', subagentProvider: 'spawn', ...config })
}

afterEach(() => {
  cleanupRoots()
})

describe('dsh-subagent-router plugin export shape', () => {
  it('has the namespace-plugin export shape (no stray default) so the Loader keeps name/inject/Config/apply', () => {
    expect('default' in tool).toBe(false)
    expect(tool.name).toBe('tool-subagent-router')
    expect(tool.inject).toEqual(['tools', 'subagents'])
    expect(typeof tool.apply).toBe('function')
    expect(tool.Config).toBeDefined()
  })
})

describe('provider lifecycle / HMR', () => {
  it('registers when the provider appears later, and disposes it on removal', async () => {
    const ctx = new Context()
    try {
      const { mountAgentLoopTestDependencies } = await import('@deepseek-ai/dsh-agent-loop-testkit')
      await mountAgentLoopTestDependencies(ctx)
      const SubagentRuntime = (await import('@deepseek-ai/dsh-subagent')).default
      await ctx.plugin(SubagentRuntime)

      // Capture the waiting-note log emitted while the provider is absent.
      const messages: string[] = []
      ctx.logger.exporter({
        export(entry) { messages.push(entry.args.map(String).join(' ')) },
      })
      // Direct apply (schema bypass): the tool must be absent while the
      // provider is missing, then appear when the backend registers.
      tool.apply(ctx, { executionMode: 'continuable', subagentProvider: 'late-spawn' })
      expect(ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(false)
      expect(messages.some(message => message.includes('late-spawn'))).toBe(true)

      const SubagentSpawn = await import('@deepseek-ai/dsh-subagent-spawn-in-process')
      const fiber = await ctx.plugin(SubagentSpawn, { providerName: 'late-spawn' })
      expect(ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(true)

      await fiber.dispose()
      expect(ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('re-registers after a provider HMR cycle (added → removed → added)', async () => {
    const ctx = new Context()
    try {
      const { mountAgentLoopTestDependencies } = await import('@deepseek-ai/dsh-agent-loop-testkit')
      await mountAgentLoopTestDependencies(ctx)
      const SubagentRuntime = (await import('@deepseek-ai/dsh-subagent')).default
      await ctx.plugin(SubagentRuntime)
      const SubagentSpawn = await import('@deepseek-ai/dsh-subagent-spawn-in-process')

      const fiber = await ctx.plugin(tool, { executionMode: 'continuable', subagentProvider: 'hmr-spawn' })
      expect(ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(false)

      const providerFiber = await ctx.plugin(SubagentSpawn, { providerName: 'hmr-spawn' })
      expect(ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(true)

      // HMR: provider replaced.
      await providerFiber.dispose()
      expect(ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(false)

      const providerFiber2 = await ctx.plugin(SubagentSpawn, { providerName: 'hmr-spawn' })
      expect(ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(true)

      await providerFiber2.dispose()
      await fiber.dispose()
      expect(ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('ignores a provider-removed event that arrives after the tool is already unregistered', async () => {
    const ctx = new Context()
    try {
      const { mountAgentLoopTestDependencies } = await import('@deepseek-ai/dsh-agent-loop-testkit')
      await mountAgentLoopTestDependencies(ctx)
      const SubagentRuntime = (await import('@deepseek-ai/dsh-subagent')).default
      await ctx.plugin(SubagentRuntime)
      const SubagentSpawn = await import('@deepseek-ai/dsh-subagent-spawn-in-process')

      const fiber = await ctx.plugin(tool, { executionMode: 'continuable', subagentProvider: 'gone-spawn' })
      const providerFiber = await ctx.plugin(SubagentSpawn, { providerName: 'gone-spawn' })
      expect(ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(true)

      // A re-added event while the tool is already registered is a no-op
      // (disposeTool is defined, so mount must not run again).
      const liveProvider = ctx.subagents.getProvider('gone-spawn')
      if (liveProvider === undefined) throw new Error('expected the registered provider')
      ctx.emit('subagent/provider-added', liveProvider)
      expect(ctx.tools.schemas().filter(s => s.name === 'subagent_start')).toHaveLength(1)

      // First removal unregisters the tool (disposeTool becomes undefined).
      await providerFiber.dispose()
      expect(ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(false)

      // A second removal with no re-add finds disposeTool already undefined and
      // must be a no-op (no double-dispose, no throw).
      ctx.emit('subagent/provider-removed', 'gone-spawn')
      expect(ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(false)

      await fiber.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('disposes the tool with its own plugin fiber (HMR safety)', async () => {
    const h = await bootHarness()
    try {
      const fiber = await h.ctx.plugin(tool, { executionMode: 'continuable', subagentProvider: 'spawn' })
      expect(h.ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(true)
      await fiber.dispose()
      expect(h.ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(false)
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })

  it('fails mount when the continuable provider lacks prepareContinuable', async () => {
    const ctx = new Context()
    try {
      const { mountAgentLoopTestDependencies } = await import('@deepseek-ai/dsh-agent-loop-testkit')
      await mountAgentLoopTestDependencies(ctx)
      const SubagentRuntime = (await import('@deepseek-ai/dsh-subagent')).default
      await ctx.plugin(SubagentRuntime)
      ctx.subagents.registerProvider({
        name: 'no-continuable',
        capabilities: { outputSchema: false, depthLimit: true, toolFilter: true, persona: true },
        inheritsParentContext: false,
        start: async () => { throw new Error('unused') },
      })
      await expect(ctx.plugin(tool, {
        executionMode: 'continuable',
        subagentProvider: 'no-continuable',
      })).rejects.toThrow(/does not support continuable children/)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('fails mount when a numeric maxDepth exceeds provider depthLimit capability', async () => {
    const ctx = new Context()
    try {
      const { mountAgentLoopTestDependencies } = await import('@deepseek-ai/dsh-agent-loop-testkit')
      await mountAgentLoopTestDependencies(ctx)
      const SubagentRuntime = (await import('@deepseek-ai/dsh-subagent')).default
      await ctx.plugin(SubagentRuntime)
      ctx.subagents.registerProvider({
        name: 'no-depth',
        capabilities: { outputSchema: false, depthLimit: false, toolFilter: false, persona: false },
        inheritsParentContext: false,
        start: async () => { throw new Error('unused') },
      })
      await expect(ctx.plugin(tool, {
        executionMode: 'one-shot',
        subagentProvider: 'no-depth',
        maxDepth: 3,
      })).rejects.toThrow(/cannot enforce maxDepth/)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('fails loud when a late provider-added event triggers an unsupported mount, leaving no tool behind', async () => {
    const ctx = new Context()
    try {
      const { mountAgentLoopTestDependencies } = await import('@deepseek-ai/dsh-agent-loop-testkit')
      await mountAgentLoopTestDependencies(ctx)
      const SubagentRuntime = (await import('@deepseek-ai/dsh-subagent')).default
      await ctx.plugin(SubagentRuntime)
      // Tool first: the provider is absent, so the tool registers its
      // provider-added listener and waits.
      await ctx.plugin(tool, { executionMode: 'continuable', subagentProvider: 'late-no-continuable' })
      expect(ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(false)

      // A provider WITHOUT prepareContinuable arrives later: the event-driven
      // mount must fail loud (the registration rejects), and no tool may be
      // left registered.
      await expect(ctx.plugin({
        name: 'late-provider',
        inject: ['subagents'],
        apply(pluginCtx: Context): void {
          pluginCtx.subagents.registerProvider({
            name: 'late-no-continuable',
            capabilities: { outputSchema: false, depthLimit: true, toolFilter: true, persona: true },
            inheritsParentContext: false,
            start: async () => { throw new Error('unused') },
          })
        },
      })).rejects.toThrow(/does not support continuable children/)
      expect(ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('Config', () => {
  it('defaults subagentProvider to spawn, executionMode to continuable, toolName to subagent_start, maxDepth to 3', () => {
    const config = tool.Config({}) as unknown as Record<string, unknown>
    expect(config.subagentProvider).toBe('spawn')
    expect(config.executionMode).toBe('continuable')
    expect(config.toolName).toBe('subagent_start')
    expect(config.maxDepth).toBe(3)
  })

  it('preserves omission of toolFilter and allowedProviders (no empty-allowlist materialization)', () => {
    const config = tool.Config({}) as unknown as Record<string, unknown>
    expect(config.toolFilter).toBeUndefined()
    expect(config.allowedProviders).toBeUndefined()
  })

  it('rejects an invalid maxDepth', () => {
    expect(() => tool.Config({ maxDepth: -1 } as never)).toThrow()
  })

  it('rejects a toolFilter that names neither allow nor deny', async () => {
    const h = await bootHarness()
    try {
      await expect(mountTool(h, { toolFilter: {} } as never)).rejects.toThrow(/names neither `allow` nor `deny`/)
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })

  it('applies built-in defaults when apply() receives an empty config', async () => {
    const h = await bootHarness({ script: [textResponse('defaults')] })
    try {
      // Direct apply bypasses Schemastery defaults; the fallbacks must hold.
      tool.apply(h.ctx, {})
      expect(h.ctx.tools.schemas().some(s => s.name === 'subagent_start')).toBe(true)
      const result = await callStart(h.ctx, {
        description: 'd',
        prompt: 'p',
        provider: 'mock',
        model: 'mock',
      }, { agent: h.parent })
      expect(result.isError).toBe(false)
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })
})

describe('tool schema', () => {
  it('exposes exactly description/prompt/provider/model, all required, no secret or mode params', async () => {
    const h = await bootHarness()
    try {
      await mountTool(h)
      const schema = h.ctx.tools.schemas().find(s => s.name === 'subagent_start')
      expect(schema).toBeDefined()
      const props = (schema!.parameters as { properties?: Record<string, unknown> }).properties ?? {}
      expect(Object.keys(props).sort()).toEqual(['description', 'model', 'prompt', 'provider'])
      const required = (schema!.parameters as { required?: string[] }).required ?? []
      expect(required.sort()).toEqual(['description', 'model', 'prompt', 'provider'])
      for (const forbidden of ['api_key', 'base_url', 'max_tokens', 'run_in_background', 'subagent_provider', 'execution_mode']) {
        expect(Object.keys(props)).not.toContain(forbidden)
      }
      // Continuable mode documents the durable-id contract.
      expect(schema!.description).toContain('send_message')
      expect(schema!.description).toContain('durable subagent id')
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })

  it('wording follows provider.inheritsParentContext: spawn says standalone prompt, fork says inherits', async () => {
    const h = await bootHarness({ withFork: true })
    try {
      await h.ctx.plugin(tool, { executionMode: 'one-shot', subagentProvider: 'fork' })
      const forkSchema = h.ctx.tools.schemas().find(s => s.name === 'subagent_start')
      expect(forkSchema).toBeDefined()
      if (forkSchema === undefined) throw new Error('expected the fork schema')
      expect(forkSchema.description).toContain('inherits this conversation')
      const forkPrompt = (forkSchema.parameters as { properties: Record<string, { description: string }> }).properties.prompt
      if (forkPrompt === undefined) throw new Error('expected the fork prompt description')
      expect(forkPrompt.description).toContain('already sees this conversation')
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })
})

describe('execution: continuable start', () => {
  it('creates a continuable child with the model-selected provider/model recorded in its descriptor', async () => {
    const h = await bootHarness({ script: [textResponse('first answer')] })
    try {
      await mountTool(h)
      const result = await callStart(h.ctx, {
        description: 'Review diff',
        prompt: 'Inspect the diff.',
        provider: 'mock',
        model: 'mock',
      }, { agent: h.parent })
      expect(result.isError).toBe(false)
      const match = /^started continuable subagent (\S+)$/.exec(text(result))
      expect(match).not.toBeNull()
      const childId = match![1] as string

      await waitNoActivation(h.ctx, childId)
      const descriptor = await loadDescriptor(h.ctx, childId)
      expect(descriptor).toMatchObject({
        mode: 'continuable',
        provider: 'spawn',
        agentProvider: 'mock',
        agentModel: 'mock',
        label: 'Review diff',
      })

      // The child produced a turn and its session is durable.
      const loaded = await h.ctx.sessionPersistence.load(SessionId(childId))
      expect(loaded.events.some(event => event.type === 'assistant/message')).toBe(true)
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })

  it('continues the SAME child through the official send_message tool', async () => {
    const h = await bootHarness({ script: [textResponse('first'), textResponse('second')] })
    try {
      await mountTool(h)
      const started = await callStart(h.ctx, {
        description: 'long work',
        prompt: 'dig in',
        provider: 'mock',
        model: 'mock',
      }, { agent: h.parent })
      const childId = /started continuable subagent (\S+)/.exec(text(started))![1] as string

      const follow = await h.ctx.tools.execute({
        signal: testToolSignal,
        callId: CallId('follow-1'),
        name: 'send_message',
        arguments: { subagent_id: childId, message: 'and then?' },
        agent: h.parent,
      })
      expect(follow.isError).toBe(false)
      expect(text(follow)).toBe(`message queued as the next turn for subagent ${childId}`)

      await waitNoActivation(h.ctx, childId)
      const loaded = await h.ctx.sessionPersistence.load(SessionId(childId))
      const prompts = loaded.events.flatMap(event =>
        event.type === 'user/message' && event.data.source.kind !== 'plugin'
          ? event.data.content.flatMap(block => block.type === 'text' ? [block.text] : [])
          : [])
      // Both turns reached the same durable child conversation.
      expect(prompts).toEqual(['dig in', 'and then?'])
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })

  it('cold-resumes a settled child and keeps the creation-time provider/model', async () => {
    const h = await bootHarness({ script: [textResponse('first'), textResponse('resumed')] })
    try {
      await mountTool(h)
      const started = await callStart(h.ctx, {
        description: 'cold work',
        prompt: 'initial task',
        provider: 'mock',
        model: 'mock',
      }, { agent: h.parent })
      const childId = /started continuable subagent (\S+)/.exec(text(started))![1] as string
      await waitNoActivation(h.ctx, childId)

      const follow = await h.ctx.tools.execute({
        signal: testToolSignal,
        callId: CallId('cold-1'),
        name: 'send_message',
        arguments: { subagent_id: childId, message: 'resume me' },
        agent: h.parent,
      })
      expect(follow.isError).toBe(false)

      await waitNoActivation(h.ctx, childId)
      const descriptor = await loadDescriptor(h.ctx, childId)
      expect(descriptor).toMatchObject({
        mode: 'continuable',
        provider: 'spawn',
        agentProvider: 'mock',
        agentModel: 'mock',
      })
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })

  it('cancels before initial inbox acceptance and leaves no child behind', async () => {
    const h = await bootHarness()
    try {
      await mountTool(h)
      const controller = new AbortController()
      const pending = callStart(h.ctx, {
        description: 'cancel me',
        prompt: 'long running',
        provider: 'mock',
        model: 'mock',
      }, { agent: h.parent, signal: controller.signal })
      // Abort before the child accepts: the tool call must reject and roll back.
      controller.abort()
      const result = await pending
      expect(result.isError).toBe(true)
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })

  it('fails loud without a calling agent and creates no child', async () => {
    const h = await bootHarness()
    try {
      await mountTool(h)
      const result = await callStart(h.ctx, {
        description: 'no parent',
        prompt: 'x',
        provider: 'mock',
        model: 'mock',
      })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('requires a live parent agent')
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })

  it('forwards persona into the child system prompt and applies toolFilter to its schema', async () => {
    const h = await bootHarness({ script: [textResponse('with persona')] })
    try {
      await mountTool(h, {
        persona: 'You are an independent code reviewer.',
        toolFilter: { deny: ['send_message'] },
      })
      const result = await callStart(h.ctx, {
        description: 'review',
        prompt: 'review the diff',
        provider: 'mock',
        model: 'mock',
      }, { agent: h.parent })
      expect(result.isError).toBe(false)
      await waitNoActivation(h.ctx, /started continuable subagent (\S+)/.exec(text(result))![1] as string)

      const childRequest = h.adapter.requests[0]
      expect(childRequest).toBeDefined()
      if (childRequest === undefined) throw new Error('expected a child model request')
      expect(childRequest.system).toContain('You are an independent code reviewer.')
      // The child's tool schema excludes the denied tool.
      const names = childRequest.tools?.map(t => t.name) ?? []
      expect(names).not.toContain('send_message')
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })

  it('classifies subagent_start calls as concurrency-safe (sibling delegations overlap)', async () => {
    const h = await bootHarness()
    try {
      await mountTool(h)
      const mode = h.ctx.tools.executionMode({
        signal: testToolSignal,
        callId: CallId('concurrency-check'),
        name: 'subagent_start',
        arguments: { description: 'd', prompt: 'p', provider: 'mock', model: 'mock' },
        agent: h.parent,
      })
      expect(mode).toEqual({ kind: 'parallel' })
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })
})

describe('execution: one-shot mode', () => {
  it('returns the child final output for a one-shot fork run', async () => {
    const h = await bootHarness({ withFork: true, script: [textResponse('fork child output')] })
    try {
      await h.ctx.plugin(tool, { executionMode: 'one-shot', subagentProvider: 'fork' })
      const result = await callStart(h.ctx, {
        description: 'fork task',
        prompt: 'analyze the completed turns',
        provider: 'mock',
        model: 'mock',
      }, { agent: h.parent })
      expect(result.isError).toBe(false)
      expect(result.value).toMatchObject({
        kind: 'one-shot',
        runId: expect.any(String),
        output: [{ type: 'text', text: 'fork child output' }],
      })
      expect(text(result)).toBe('fork child output')
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })

  it('maps a non-completed stop reason to an errored result with partial output', async () => {
    const h = await bootHarness({ withFork: true })
    try {
      await h.ctx.plugin(tool, { executionMode: 'one-shot', subagentProvider: 'fork' })
      // No script entry: the child's model call fails, which settles the run
      // with stopReason error and no output.
      const result = await callStart(h.ctx, {
        description: 'failing task',
        prompt: 'do something',
        provider: 'mock',
        model: 'mock',
      }, { agent: h.parent })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('subagent run failed')
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })

  it.each([
    { stopReason: 'aborted' as const, fragment: 'cancelled' },
    { stopReason: 'error' as const, fragment: 'failed' },
    { stopReason: 'max-tokens' as const, fragment: 'token limit' },
    { stopReason: 'refusal' as const, fragment: 'declined' },
    { stopReason: 'frobnicated' as const, fragment: 'abnormally' },
  ])('maps stop reason $stopReason to an isError result with partial text', async ({ stopReason, fragment }) => {
    const ctx = new Context()
    try {
      const { mountAgentLoopTestDependencies } = await import('@deepseek-ai/dsh-agent-loop-testkit')
      await mountAgentLoopTestDependencies(ctx)
      const SubagentRuntime = (await import('@deepseek-ai/dsh-subagent')).default
      await ctx.plugin(SubagentRuntime)
      const { mountScriptedOneShotProvider } = await import('./harness.ts')
      mountScriptedOneShotProvider(ctx, { name: 'scripted', reply: 'partial answer', stopReason })
      await ctx.plugin(tool, { executionMode: 'one-shot', subagentProvider: 'scripted', maxDepth: 'provider-managed' })

      const result = await ctx.tools.execute({
        signal: testToolSignal,
        callId: CallId('stop-reason'),
        name: 'subagent_start',
        arguments: { description: 'd', prompt: 'p', provider: 'mock', model: 'mock' },
        agent: { id: SessionId('parent') } as never,
      })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain(fragment)
      // The preserved partial answer still reaches the parent model.
      expect(text(result)).toContain('partial answer')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('preserves both diagnostics when result and dispose both fail', async () => {
    const ctx = new Context()
    try {
      const { mountAgentLoopTestDependencies } = await import('@deepseek-ai/dsh-agent-loop-testkit')
      await mountAgentLoopTestDependencies(ctx)
      const SubagentRuntime = (await import('@deepseek-ai/dsh-subagent')).default
      await ctx.plugin(SubagentRuntime)
      const { mountScriptedOneShotProvider } = await import('./harness.ts')
      mountScriptedOneShotProvider(ctx, { name: 'double-fail', stopReason: 'error', disposeFails: true })
      await ctx.plugin(tool, { executionMode: 'one-shot', subagentProvider: 'double-fail', maxDepth: 'provider-managed' })

      const result = await ctx.tools.execute({
        signal: testToolSignal,
        callId: CallId('double-fail'),
        name: 'subagent_start',
        arguments: { description: 'd', prompt: 'p', provider: 'mock', model: 'mock' },
        agent: { id: SessionId('parent') } as never,
      })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('dispose failed')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('surfaces a disposal failure even when the child result succeeded', async () => {
    const ctx = new Context()
    try {
      const { mountAgentLoopTestDependencies } = await import('@deepseek-ai/dsh-agent-loop-testkit')
      await mountAgentLoopTestDependencies(ctx)
      const SubagentRuntime = (await import('@deepseek-ai/dsh-subagent')).default
      await ctx.plugin(SubagentRuntime)
      const { mountScriptedOneShotProvider } = await import('./harness.ts')
      mountScriptedOneShotProvider(ctx, { name: 'dispose-only-fail', reply: 'good output', disposeFails: true })
      await ctx.plugin(tool, { executionMode: 'one-shot', subagentProvider: 'dispose-only-fail', maxDepth: 'provider-managed' })

      const result = await ctx.tools.execute({
        signal: testToolSignal,
        callId: CallId('dispose-only-fail'),
        name: 'subagent_start',
        arguments: { description: 'd', prompt: 'p', provider: 'mock', model: 'mock' },
        agent: { id: SessionId('parent') } as never,
      })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('dispose failed')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('does not append partial text when the child produced no output', async () => {
    const ctx = new Context()
    try {
      const { mountAgentLoopTestDependencies } = await import('@deepseek-ai/dsh-agent-loop-testkit')
      await mountAgentLoopTestDependencies(ctx)
      const SubagentRuntime = (await import('@deepseek-ai/dsh-subagent')).default
      await ctx.plugin(SubagentRuntime)
      const { mountScriptedOneShotProvider } = await import('./harness.ts')
      mountScriptedOneShotProvider(ctx, { name: 'no-output', stopReason: 'refusal' })
      await ctx.plugin(tool, { executionMode: 'one-shot', subagentProvider: 'no-output', maxDepth: 'provider-managed' })

      const result = await ctx.tools.execute({
        signal: testToolSignal,
        callId: CallId('no-output'),
        name: 'subagent_start',
        arguments: { description: 'd', prompt: 'p', provider: 'mock', model: 'mock' },
        agent: { id: SessionId('parent') } as never,
      })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('declined')
      expect(text(result)).not.toContain('Partial output')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('allowedProviders policy', () => {
  it('rejects a provider outside the allowlist before any child work', async () => {
    const h = await bootHarness()
    try {
      await mountTool(h, { allowedProviders: ['allowed'] })
      const result = await callStart(h.ctx, {
        description: 'denied',
        prompt: 'x',
        provider: 'denied',
        model: 'mock',
      }, { agent: h.parent })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('"denied" is not allowed')
      // No child session, no descriptor, no accepted message.
      expect(h.adapter.requests).toHaveLength(0)
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })

  it('accepts a provider on the allowlist', async () => {
    const h = await bootHarness({ script: [textResponse('ok')] })
    try {
      await mountTool(h, { allowedProviders: ['mock'] })
      const result = await callStart(h.ctx, {
        description: 'allowed',
        prompt: 'go',
        provider: 'mock',
        model: 'mock',
      }, { agent: h.parent })
      expect(result.isError).toBe(false)
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })

  it('treats an explicit empty allowlist as deny-all', async () => {
    const h = await bootHarness()
    try {
      await mountTool(h, { allowedProviders: [] })
      const result = await callStart(h.ctx, {
        description: 'denied all',
        prompt: 'x',
        provider: 'mock',
        model: 'mock',
      }, { agent: h.parent })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('not allowed')
    } finally {
      await h.ctx.fiber.dispose()
      h.cleanup()
    }
  })
})
