/**
 * REAL Loader composition suite: boots a test-only `cordis.yml` through the
 * Cordis Loader (the same entry the DSH host uses), mounting the real plugin
 * package by name, and verifies the plugin loads, its tool schema is visible,
 * and a routed continuable child can be created through it. Only the LLM
 * boundary is scripted; everything downstream is the shipping path.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include, { entryListSchema, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import * as yaml from 'js-yaml'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { CallId, LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { textResponse } from './harness.ts'

/** The shipped bundle patch, parsed with the Loader entry-list dialect. */
function bundlePatch(): PatchOptions[] {
  const source = readFileSync(resolve(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8')
  const document = yaml.load(source, { schema: entryListSchema })
  if (!Array.isArray(document)) throw new Error('cordis.patch.yml: root must be a patch list')
  return document as PatchOptions[]
}

/** Scripted adapter whose requests are recorded for assertions. */
class RecordingAdapter extends LlmAdapter {
  requests: GenerateOptions[] = []

  constructor(private script: StreamChunk[][]) {
    super()
  }

  override resolveModel(provider: string, model: string) {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.script.shift()
    if (entry === undefined) throw new Error('RecordingAdapter: script exhausted')
    for (const chunk of entry) {
      if (options.signal?.aborted) throw new Error('aborted')
      yield chunk
    }
  }
}

let root: string | undefined
let context: Context | undefined
let adapter: RecordingAdapter | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  adapter = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

async function loadYaml(lines: readonly string[], patches?: PatchOptions[]): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-subagent-router-loader-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [...lines, ''].join('\n'))

  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-agent-loop', AgentLoop],
    ['@deepseek-ai/dsh-llm', LlmRuntime],
    ['@deepseek-ai/dsh-session', SessionStore],
    ['@deepseek-ai/dsh-session-persistence-jsonl', JsonlSessionPersistence],
    ['@deepseek-ai/dsh-subagent', SubagentRuntime],
    ['@deepseek-ai/dsh-subagent-spawn-in-process', SubagentSpawn],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@xmoon76/dsh-subagent-router', (await import('../src/index.ts'))],
  ])
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({
    name: 'cordis:include',
    config: {
      path: pathToFileURL(configPath).href,
      ...patches !== undefined ? { patches } : {},
    },
  })
  await ctx.loader.await()
  return ctx
}

const testToolSignal = new AbortController().signal

/** The minimal service topology a routed subagent needs behind the Loader. */
const SERVICE_TOPOLOGY = [
  "- name: '@deepseek-ai/dsh-llm'",
  "- name: '@deepseek-ai/dsh-session'",
  "- name: '@deepseek-ai/dsh-system-prompt'",
  '  config: {}',
  "- name: '@deepseek-ai/dsh-tools'",
  '  config: {}',
  "- name: '@deepseek-ai/dsh-agent'",
  "- name: '@deepseek-ai/dsh-agent-loop'",
  '  config:',
  '    agents: []',
  "- name: '@deepseek-ai/dsh-session-persistence-jsonl'",
  '  config:',
  '    root: ./sessions',
  "- name: '@deepseek-ai/dsh-subagent'",
  "- name: '@deepseek-ai/dsh-subagent-spawn-in-process'",
] as const

describe('real Loader composition', () => {
  it('loads the plugin by name and exposes the subagent_start schema', async () => {
    context = await loadYaml([
      ...SERVICE_TOPOLOGY,
      "- name: '@xmoon76/dsh-subagent-router'",
      '  config:',
      '    executionMode: continuable',
      '    subagentProvider: spawn',
    ])

    const ctx = context
    if (ctx === undefined) throw new Error('expected a loaded context')
    const unloaded = [...ctx.loader.entries()]
      .filter(entry => entry.fiber === undefined && !entry.disabled)
      .map(entry => entry.options.name)
    expect(unloaded).toEqual([])

    const schema = ctx.tools.schemas().find(s => s.name === 'subagent_start')
    expect(schema).toBeDefined()
    const props = (schema!.parameters as { properties?: Record<string, unknown> }).properties ?? {}
    expect(Object.keys(props).sort()).toEqual(['description', 'model', 'prompt', 'provider'])
  })

  it('creates a routed continuable child through the loaded composition', async () => {
    adapter = new RecordingAdapter([textResponse('loader child answer')])
    context = await loadYaml([
      ...SERVICE_TOPOLOGY,
      "- name: '@xmoon76/dsh-subagent-router'",
      '  config:',
      '    executionMode: continuable',
      '    subagentProvider: spawn',
    ])
    // Register the scripted route after boot (the Loader composition carries
    // no real LLM adapter).
    const ctx = context
    if (ctx === undefined) throw new Error('expected a loaded context')
    ctx.llm.registerAdapter(['mock'], adapter)

    // The composition pre-creates no agent; create a stand-in parent whose
    // turns are rejected so its settlement wake never consumes the script.
    const parent = ctx.agentLoop.create(SessionId('loader-parent'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/pre-step', async ({ agent: subject }, next) => {
      if (subject.id !== parent.id) return next()
      return { kind: 'reject' as const }
    })

    const result = await ctx.tools.execute({
      signal: testToolSignal,
      callId: CallId('loader-1'),
      name: 'subagent_start',
      arguments: {
        description: 'loader task',
        prompt: 'do the thing',
        provider: 'mock',
        model: 'mock',
      },
      agent: parent,
    })
    expect(result.isError).toBe(false)
    const match = /^started continuable subagent (\S+)$/.exec(
      result.content.filter(b => b.type === 'text').map(b => b.text).join(''),
    )
    expect(match).not.toBeNull()
    const childId = match![1] as string

    // The child ran one model turn on the selected route.
    await vi.waitFor(() => {
      expect(adapter!.requests).toHaveLength(1)
    }, { timeout: 5_000 })
    expect(adapter!.requests[0]!.provider).toBe('mock')
    expect(adapter!.requests[0]!.model).toBe('mock')

    // The durable child session carries the continuation descriptor with the
    // routed provider/model.
    await vi.waitFor(() => {
      expect(ctx.agents.get(SessionId(childId))).toBeUndefined()
    }, { timeout: 5_000 })
    const loaded = await ctx.sessionPersistence.load(SessionId(childId))
    const descriptor = loaded.events.find(event => event.type === 'subagent/descriptor')
    expect(descriptor?.type === 'subagent/descriptor' && descriptor.data).toMatchObject({
      mode: 'continuable',
      provider: 'spawn',
      agentProvider: 'mock',
      agentModel: 'mock',
    })
  })

  it('rejects a route outside the deployment allowlist through the loader', async () => {
    context = await loadYaml([
      ...SERVICE_TOPOLOGY,
      "- name: '@xmoon76/dsh-subagent-router'",
      '  config:',
      '    executionMode: continuable',
      '    subagentProvider: spawn',
      '    allowedProviders:',
      '      - allowed',
    ])

    const ctx = context
    if (ctx === undefined) throw new Error('expected a loaded context')
    const parent = ctx.agentLoop.create(SessionId('loader-parent2'), { provider: 'mock', model: 'mock' })
    const result = await ctx.tools.execute({
      signal: testToolSignal,
      callId: CallId('loader-2'),
      name: 'subagent_start',
      arguments: {
        description: 'denied',
        prompt: 'x',
        provider: 'denied',
        model: 'mock',
      },
      agent: parent,
    })
    expect(result.isError).toBe(true)
    expect(result.content.filter(b => b.type === 'text').map(b => b.text).join(''))
      .toContain('not allowed')
  })

  it('mounts the router row from the shipped bundle patch layer', async () => {
    // The profile composes a base topology (the dsh-base layer analogue) and
    // the bundle's patch on top — the same layered mechanism the profile
    // composer uses (applyEntryPatches over the base entry list). The bundle's
    // own cordis.patch.yml supplies the router row.
    context = await loadYaml([...SERVICE_TOPOLOGY], bundlePatch())

    const ctx = context
    if (ctx === undefined) throw new Error('expected a loaded context')
    expect([...ctx.loader.entries()].some(entry => entry.options.name === '@xmoon76/dsh-subagent-router'))
      .toBe(true)

    const schema = ctx.tools.schemas().find(s => s.name === 'subagent_start')
    expect(schema).toBeDefined()
    const props = (schema!.parameters as { properties?: Record<string, unknown> }).properties ?? {}
    expect(Object.keys(props).sort()).toEqual(['description', 'model', 'prompt', 'provider'])
  })
})
