# @xmoon76/dsh-subagent-router

[English](README.md) | 中文

一个面向模型的 DSH 插件,用于在**模型选定的 LLM provider 与 model** 上启动子 agent(subagent)。模型选择路由(`provider`/`model`);部署方拥有子 agent 后端(`subagentProvider`,默认 `spawn`)、生命周期模式(`executionMode`)与路由白名单(`allowedProviders`)。后续轮次复用 `@deepseek-ai/dsh-tool-subagent-control` 的官方 `send_message` / `list_agents` / `interrupt_agent` 工具。

## 安装(以 DSH profile bundle 方式)

本包以 DSH **profile bundle** 形式发布:其 `cordis.patch.yml`(`dsh.bundle.patch`)会在 profile 组合中自动插入 `tool-subagent-router` 行。前提是 profile 的 bundles 包含 `@deepseek-ai/dsh-base`(所有官方 `web`/`headless` 模板都满足)——`subagents` 注册表及其 `spawn` 后端来自该 base 层。

```sh
dsh plugin --profile <name> add @xmoon76/dsh-subagent-router
```

该命令把包安装进 profile,并把它加入 profile 的 `dsh.profile.bundles` 层列表;下次启动时其 patch 按下方默认配置插入 `tool-subagent-router` 行。若要覆盖默认值,在 profile 自己的 `cordis.patch.yml` 里 patch 同一行 id(patch 会替换该行整个 `config`):

```yaml
- id: tool-subagent-router
  config:
    allowedProviders:
      - deepseek-official
```

## 使用指南(Usage walkthrough)

下面是一个面向模型的实际调用流程。派发前请确认 profile 已注册 `subagent_start`，且所选 provider/model 路由已经配置。

### 启动可继续的子 agent

`subagent_start` 的四个字段全部必填。模型只选择 LLM 路由；部署配置仍拥有后端与生命周期：

```jsonc
{
  "description": "say hi",
  "prompt": "请简短地打个招呼，然后说明你正在使用哪个模型。",
  "provider": "codex",
  "model": "gpt-5.6-luna"
}
// continuable 结果：started continuable subagent <id>
```

continuable 结果只确认 inbox 已接受请求并返回持久 id，不包含子 agent 回复。请等待 DSH settlement notice，或按 id 查看子 agent transcript。

### 多轮继续对话

子 agent 被接受后，使用官方 `send_message` 控制工具排队下一轮 FIFO 消息：

```jsonc
{
  "subagent_id": "<id>",
  "message": "你最擅长哪些工程任务？"
}
// message queued as the next turn for subagent <id>
```

后续轮次及 cold resume 都保持创建时的 `provider`/`model`；不支持会话中途切换路由。

### 配套控制工具

以下控制工具不属于本包，必须从官方 `@deepseek-ai/dsh-tool-subagent-control` 插件单独挂载：

| 工具 | 用途 |
|---|---|
| `send_message` | 向持久子 agent 排队下一轮(FIFO)。 |
| `list_agents` | 列出或回忆已启动的子 agent。 |
| `interrupt_agent` | 中断正在运行的子 agent 轮次。 |
| `subagent_fork` | 基于已完成轮次、用增量 prompt 创建子 agent。 |

### 最佳实践

- 全新子 agent 的 `prompt` 要自包含：它看不到父会话；fork 子 agent 才可以使用基于已完成轮次的增量 prompt。
- 派发前确认 provider/model 可用。没有模型发现工具，路由错误可能直到子 agent 首次解析路由时才出现。
- 把 continuable 启动结果当作确认而非子 agent 答案；实际结果通过 settlement notice 和 transcript 获取。
- 如果部署策略需要限制路由，用 `allowedProviders` 配置；不要依赖 prompt 文案强制执行。
- 不要把凭证、endpoint、headers 放进 prompt 或工具参数；多实例挂载时为每个实例使用唯一的 `toolName`。
- 记住 `maxTokens` 不会在 activation 之间持久化。

## 为什么需要这个包

官方 `@deepseek-ai/dsh-tool-subagent` 把一个实例绑定到一个固定的子 agent `agentOptions`(部署固定 provider/model)。本插件把 LLM 路由选择交给模型,同时让所有能力仍由 DSH seam 拥有:它只是 `ctx.subagents.startContinuable()` / `ctx.subagents.start()` 之上的薄 Consumer,不重新实现 continuation、session、持久化、权限或队列。

## 契约(Contract)

面向模型的工具 `subagent_start` 接受:

| 参数 | 必填 | 含义 |
|---|---|---|
| `description` | 是 | 委托任务的简短(3-5 词)标签。 |
| `prompt` | 是 | 完整独立任务(全新子 agent)或基于已完成轮次的增量(fork 子 agent)。 |
| `provider` | 是 | 子 agent 使用的已配置 DSH LLM provider 路由。 |
| `model` | 是 | 子 agent 对话使用的 model id。 |

成功时根据实例的 `executionMode` 返回 `{ kind: 'continuable', subagentId }`(持久 id,inbox 接受时解析)或 `{ kind: 'one-shot', runId, output }`(子 agent 最终输出)。凭证、endpoint、headers、`maxTokens`、`outputSchema` 与后端选择绝不暴露给模型。

## 配置(Config)

| 键 | 默认 | 含义 |
|---|---|---|
| `subagentProvider` | `spawn` | `ctx.subagents` provider 名。continuable 模式要求 `prepareContinuable`;one-shot 模式要求可 start 的 provider(fork 是受支持的 one-shot 后端)。 |
| `executionMode` | `continuable` | `continuable` 调用 `startContinuable()` 并返回持久 subagent id;`one-shot` 调用 `start()` 并返回 run 的最终输出。绝不由模型选择。 |
| `toolName` | `subagent_start` | 面向模型的工具名;每个已加载实例必须不同。 |
| `maxDepth` | `3` | 绝对委派深度上限,或 `'provider-managed'` 表示不设上限。 |
| `persona` | — | 覆盖 `deployment:persona` 的每子 agent persona。 |
| `toolFilter` | — | 每子 agent 的全局工具限制;要求 `toolFilter` 能力。 |
| `allowedProviders` | — | 部署侧 LLM provider 白名单,在任何子 agent 工作开始前于 `execute()` 中强制;显式 `[]` 拒绝所有。 |

## 路由策略(Routing policy)

- 模型只选择 LLM 路由:`provider` 必须命名已注册的 DSH LLM adapter 路由,`model` 必须是其上的 model id。
- `allowedProviders` 是 executor 级强制,不是提示词暗示。`provider`/`model` 的有效性最终由子 agent 首次请求时的 DSH LLM/Agent 解析决定(不做 `listModels()` 硬白名单,保留动态 model 路由)。
- 子 agent 后端与生命周期模式是部署配置;模型从不选择它们。

## 继续对话行为(Continuation behavior)

- continuable 子 agent 是持久对话:`send_message`(官方控制工具)投递后续 FIFO 轮次,`list_agents` 列出它,`interrupt_agent` 中断它——全部走 `ctx.subagents` 的权威路径。
- cold resume 保持相同的 `agentProvider`/`agentModel`:持久 descriptor 保存它们,因此恢复后的 Activation 仍使用创建时的路由。
- `provider`/`model` 在创建时固定;不存在会话中途切换模型。

## 模型体验(Model Experience)

### 工具 schema

#### 模型看到什么

注册的 `subagent_start` schema:`description`、`prompt`、`provider`、`model`,全部必填。`description`/`prompt` 文案跟随后端 provider 的 `inheritsParentContext`:全新子 agent 被告知要提供完整独立 prompt;fork 子 agent 被告知它已看到已完成轮次。不存在 `api_key`、`base_url`、`max_tokens`、`run_in_background` 或后端/模式参数。

#### Token 影响

工具可见的每个请求有固定 schema 成本;本包不贡献任何 system-prompt section。

#### KV Cache 影响

注册的工具 schema 不变时前缀稳定;provider 注册生命周期可能在首个变化的工具定义处使复用失效。

### 工具结果

#### 模型看到什么

`started continuable subagent <id>`(continuable 模式)或子 agent 的最终文本(one-shot 模式)。continuable 结果不携带子 agent 回复;子 agent 按 id 的 transcript 是其行为的来源,settlement notice 独立到达。

#### Token 影响

每次被接受的创建追加一条短结果(continuable),或子 agent 输出(one-shot)。

#### KV Cache 影响

在可复用请求前缀之后仅追加。

## 已知限制与延后工作(Known Limitations and Deferred Work)

- **不支持会话中途切换模型** —— `provider`/`model` 在创建时固定;持久 descriptor 保存它们,因此恢复后的 Activation 仍使用创建时的路由。
- **没有模型发现工具** —— 模型必须已经知道已配置的 provider/model id;只读发现工具延后。
- **不能同步收集 continuable 子 agent 结果** —— `subagent_start` 在 inbox 接受时解析;子 agent 的 settlement 通过 DSH notice 机制到达,按 id 的 transcript 是详细来源。
- **`maxTokens` 不可持久化** —— 每次 activation 的预算不保存在 DSH continuable descriptor 中,因此工具不暴露它。
- **只能使用已配置的 LLM adapter/route** —— 子 agent 路由必须在请求时解析;`provider`/`model` 有效性可能直到子 agent 路由解析时才失败(按设计不做 `listModels()` 硬白名单)。
- **继续控制需要官方 control 工具** —— `send_message` / `list_agents` / `interrupt_agent` 来自 `@deepseek-ai/dsh-tool-subagent-control`,需单独挂载。
- **one-shot 输出不流式** —— run 的最终输出在子 agent settle 后一次返回;中间步骤留在子 agent 的 transcript 中。
- **输出 schema 使用 DSH tools 的 value-schema 方言** —— 规范 one-shot `output` 是 `{ type: 'array', items: { type: 'json' } }`,其中 `'json'` 是 `@deepseek-ai/dsh-tools` 基于 Schemastery 的 value 类型(官方 `tool-subagent` 使用的同一方言),不是裸 JSON-Schema 关键字;只有 DSH 的 tool registry 消费它。

## 开发(Development)

### 前置条件

Node.js ≥ 22 与 npm。所有 DSH peer 依赖都从 npm registry 解析(`@deepseek-ai/dsh-*` `0.1.0-rc.x`),因此不需要 `deepseek-harness` checkout。

### 门禁(Gates)

```sh
npm run typecheck   # 对 src + tests 跑 tsc
npm run lint        # oxlint
npm run test        # vitest(包级集成 + Loader composition)
npm run test:coverage  # src/ 每文件 100%
npm run build       # tsc 输出到 lib/
```
