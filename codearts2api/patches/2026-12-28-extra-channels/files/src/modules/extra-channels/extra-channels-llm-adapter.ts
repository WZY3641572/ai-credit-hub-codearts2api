/**
 * 第三方渠道 LLM 适配器：把 FreeCode / WPS 灵犀 / Meoo 秒悟 / 百度搭子注册进
 * 宿主 ctx.llm，使 /v1/chat/completions、模型目录与聚合都能真实调用。
 */
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

import { LlmAdapter, LlmError } from "@deepseek-ai/dsh-llm"
import type { ExtraChannelsService, ExtraProviderId } from "./extra-channels.service.ts"

let upstreamCompatPromise: Promise<any> | null = null
function loadUpstreamCompat(): Promise<any> {
  if (upstreamCompatPromise === null) {
    upstreamCompatPromise = (async () => {
      const require = createRequire(import.meta.url)
      const indexEntry = require.resolve("dsh-providers-hub")
      const compatPath = join(dirname(indexEntry), "openai-compat.js")
      return import(pathToFileURL(compatPath).href)
    })()
    upstreamCompatPromise.catch(() => {
      upstreamCompatPromise = null
    })
  }
  return upstreamCompatPromise
}

const PROVIDER_NAMES: Record<ExtraProviderId, string> = {
  freecode: "FreeCode",
  lingxi: "WPS 灵犀",
  meoo: "Meoo 秒悟",
  dumate: "百度搭子",
}

function toolId(id: string): any {
  return id
}

function finishKind(reason: string): any {
  if (reason === "tool_calls" || reason === "tool-calls" || reason === "tool_use") return { kind: "tool-calls" }
  if (reason === "length" || reason === "max_tokens" || reason === "max-tokens") return { kind: "max-tokens" }
  return { kind: "stop" }
}

function toOpenAiTools(options: any): any[] | undefined {
  if (!Array.isArray(options.tools) || options.tools.length === 0) return undefined
  return options.tools.map((tool: any) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.parameters ?? { type: "object", properties: {} },
    },
  }))
}

async function buildWireMessages(options: any): Promise<any[]> {
  const compat = await loadUpstreamCompat()
  const messages = compat.serializeMessages(options.messages, undefined)
  return (options.system !== undefined && options.system.length > 0 ? [{ role: "system", content: options.system }, ...messages] : messages) as any[]
}

function textOfContent(content: any): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((block: any) => {
        if (block?.type === "text") return block.text ?? ""
        if (block?.type === "image_url") return "[image omitted]"
        return ""
      })
      .join("")
  }
  return ""
}

/** OpenAI wire messages → Anthropic Messages（用于 FreeCode 直连）。 */
function toAnthropicMessages(wire: any[], fallbackSystem: string): { system: string; messages: any[] } {
  let system = fallbackSystem || ""
  const raw: any[] = []
  for (const message of wire) {
    const role = message.role
    if (role === "system") {
      const text = textOfContent(message.content)
      if (text) system = system ? `${system}\n${text}` : text
      continue
    }
    if (role === "user") {
      raw.push({ role: "user", content: [{ type: "text", text: textOfContent(message.content) }] })
      continue
    }
    if (role === "tool") {
      raw.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: String(message.tool_call_id ?? ""), content: textOfContent(message.content) }],
      })
      continue
    }
    if (role === "assistant") {
      const blocks: any[] = []
      const text = textOfContent(message.content)
      if (text) blocks.push({ type: "text", text })
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        let input: any = {}
        try {
          input = JSON.parse(call.function?.arguments ?? "{}")
        } catch {
          input = {}
        }
        blocks.push({ type: "tool_use", id: String(call.id ?? `tool_${blocks.length}`), name: String(call.function?.name ?? ""), input: input && typeof input === "object" ? input : {} })
      }
      if (blocks.length === 0) blocks.push({ type: "text", text: "" })
      raw.push({ role: "assistant", content: blocks })
    }
  }
  // Anthropic 要求 user/assistant 交替：合并相邻同角色消息。
  const merged: any[] = []
  for (const item of raw) {
    const last = merged[merged.length - 1]
    if (last && last.role === item.role) last.content.push(...item.content)
    else merged.push({ role: item.role, content: [...item.content] })
  }
  return { system, messages: merged }
}

export function createExtraChannelsLlmAdapter(options: { service: ExtraChannelsService }) {
  const { service } = options

  class ExtraChannelsLlmAdapter extends LlmAdapter {
    private providerId: ExtraProviderId

    constructor(providerId: ExtraProviderId) {
      super()
      this.providerId = providerId
    }

    providerInfo() {
      return { id: this.providerId, name: PROVIDER_NAMES[this.providerId] }
    }

    async listModels() {
      const data = await service.listModels(this.providerId)
      if (!data.enabled) return []
      return data.models.map((model) => ({
        provider: this.providerId,
        id: model.id,
        name: model.name,
        inputModalities: (model.inputModalities ?? ["text"]) as any,
      })) as any
    }

    async resolveModel(_provider: string, model: string) {
      const data = await service.listModels(this.providerId)
      const found = data.models.find((m) => m.id === model)
      return {
        provider: this.providerId,
        id: model,
        name: found?.name ?? model,
        inputModalities: (found?.inputModalities ?? ["text"]) as any,
        context: { contextWindow: 200_000 },
        defaultMaxTokens: 32_768,
      } as any
    }

    async *stream(request: any) {
      const account = await service.prepareChatAccount(this.providerId, request.model)
      if (!account) {
        throw new LlmError(`${PROVIDER_NAMES[this.providerId]}: 没有可用账号，请先在渠道页添加`, "AUTH", { status: 401 })
      }
      if (this.providerId === "lingxi") {
        yield* this.streamLingxi(account, request)
      } else if (this.providerId === "dumate") {
        yield* this.streamOpenAiCompat(account, request, "dumate")
      } else if (this.providerId === "meoo") {
        yield* this.streamOpenAiCompat(account, request, "meoo")
      } else {
        yield* this.streamFreeCode(account, request)
      }
    }

    private async *streamLingxi(account: any, request: any): AsyncGenerator<any> {
      const compat = await loadUpstreamCompat()
      const wireMessages = await buildWireMessages(request)
      const client = service.getLingxiClientFor(account)
      const blocks: any[] = []
      const toolBlocks = new Map<number, any>()
      let reasoningBlock: any = null
      let textBlock: any = null
      let nextIndex = 0
      let currentText = ""
      let currentReasoning = ""

      const ensureText = function* () {
        if (!textBlock) {
          textBlock = { index: nextIndex++, kind: "text", text: "" }
          blocks.push(textBlock)
          yield { type: "block-start", index: textBlock.index, blockType: "text" }
        }
      }
      const ensureReasoning = function* () {
        if (!reasoningBlock) {
          reasoningBlock = { index: nextIndex++, kind: "reasoning", text: "" }
          blocks.push(reasoningBlock)
          yield { type: "block-start", index: reasoningBlock.index, blockType: "reasoning" }
        }
      }

      let finishReason = "stop"
      try {
        for await (const event of client.run({
          model: request.model,
          messages: wireMessages,
          tools: toOpenAiTools(request),
          maxTokens: request.maxTokens,
          signal: request.signal,
        })) {
          if (event.type === "reasoning") {
            yield* ensureReasoning()
            currentReasoning += event.text
            reasoningBlock.text = currentReasoning
            yield { type: "reasoning-delta", index: reasoningBlock.index, text: event.text }
          } else if (event.type === "text") {
            yield* ensureText()
            currentText += event.text
            textBlock.text = currentText
            yield { type: "text-delta", index: textBlock.index, text: event.text }
          } else if (event.type === "tool_call_delta") {
            const key = Number(event.index ?? 0)
            let block = toolBlocks.get(key)
            if (!block) {
              block = {
                index: nextIndex++,
                kind: "tool-call",
                id: event.id || `lingxi_tool_${key}_${Date.now()}`,
                name: event.name || "",
                arguments: "",
              }
              toolBlocks.set(key, block)
              blocks.push(block)
              yield { type: "block-start", index: block.index, blockType: "tool-call" }
            }
            if (event.name && !block.name) block.name = event.name
            const delta = String(event.argumentsDelta ?? "")
            block.arguments += delta
            yield {
              type: "tool-call-delta",
              index: block.index,
              id: toolId(block.id),
              name: block.name,
              argumentsDelta: delta,
            }
          } else if (event.type === "error") {
            throw new LlmError(`lingxi: ${event.message}`, "SERVER", { status: 502 })
          } else if (event.type === "end") {
            finishReason = event.finishReason || (toolBlocks.size > 0 ? "tool_calls" : "stop")
          }
        }
      } catch (error: any) {
        if (error instanceof LlmError) throw error
        throw new LlmError(`lingxi: ${String(error?.message ?? error)}`, "SERVER", { status: 502 })
      }

      for (const block of blocks) {
        if (block.kind === "reasoning" && block.text.trim() !== "") {
          yield { type: "block-end", index: block.index, block: { type: "reasoning", text: block.text } }
        } else if (block.kind === "text" && block.text !== "") {
          yield { type: "block-end", index: block.index, block: { type: "text", text: block.text } }
        } else if (block.kind === "tool-call" && block.name) {
          yield {
            type: "block-end",
            index: block.index,
            block: { type: "tool-call", id: toolId(block.id), name: block.name, arguments: block.arguments || "{}" },
          }
        }
      }
      yield { type: "finish", reason: finishKind(finishReason) }
      void compat
    }

    private async *streamOpenAiCompat(account: any, request: any, provider: "dumate" | "meoo"): AsyncGenerator<any> {
      const compat = await loadUpstreamCompat()
      const wireMessages = await buildWireMessages(request)
      const tools = toOpenAiTools(request)
      const body: any = {
        model: request.model,
        messages: wireMessages,
        stream: true,
        ...(typeof request.maxTokens === "number" && request.maxTokens > 0 ? { max_tokens: request.maxTokens } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(tools ? { tools } : {}),
      }
      let url = ""
      let headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream" }
      if (provider === "dumate") {
        const token = await service.getDumateTokenFor(account)
        if (!token) throw new LlmError("dumate: 获取 gateway token 失败，Cookie 可能已过期", "AUTH", { status: 401 })
        url = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"
        headers = { ...headers, authorization: `Bearer ${token}`, "user-agent": "deepseek-harness (+https://github.com/deepseek-ai/deepseek-harness) dsh-dumate-provider" }
      } else {
        const ak = String(account.credential.serviceAk ?? "")
        if (!ak) throw new LlmError("meoo: 缺少项目服务 AK", "AUTH", { status: 401 })
        url = "https://api.meoo.host/meoo-ai/compatible-mode/v1/chat/completions"
        headers = { ...headers, authorization: `Bearer ${ak}` }
      }
      let response: Response
      try {
        response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: request.signal })
      } catch (error: any) {
        throw new LlmError(`${provider}: ${String(error?.message ?? error)}`, "SERVER", { status: 502 })
      }
      if (!response.ok) {
        const detail = await response.text().catch(() => "")
        const code = response.status === 401 || response.status === 403 ? "AUTH" : response.status === 429 ? "RATE_LIMIT" : "SERVER"
        throw new LlmError(`${provider}: HTTP ${response.status} ${detail.slice(0, 220)}`, code as any, { status: response.status })
      }
      yield* compat.consumeOpenAiSse(response, { signal: request.signal }, {
        label: provider,
        firstTokenTimeoutMs: 120_000,
        chunkTimeoutMs: 120_000,
        ...(typeof request.maxTokens === "number" && request.maxTokens > 0 ? { maxTokens: request.maxTokens } : {}),
      })
    }

    private async *streamFreeCode(account: any, request: any): AsyncGenerator<any> {
      const compat = await loadUpstreamCompat()
      const mod = (globalThis as any).__c2aFreeCodeModule
      await service.ensureFreeCodeTokenFor(account)
      const wireMessages = await buildWireMessages(request)
      const anthropic = toAnthropicMessages(wireMessages, "")
      const modelInfo = (account.models ?? []).find((m: any) => m.id === request.model)
      const wireModel = modelInfo?.wireId ?? request.model
      const tools = Array.isArray(request.tools)
        ? request.tools.map((tool: any) => ({
            name: tool.name,
            description: tool.description ?? "",
            input_schema: tool.parameters ?? { type: "object", properties: {} },
          }))
        : undefined
      const url = `${mod.API_ORIGIN}/api/workspace/inference/v1/messages`
      const proof = await mod.dpopProof(account.credential.dpopJwk, "POST", url, account.credential.accessToken)
      const headers = {
        ...service.freeCodeSignedHeaders(account, "POST", url, proof),
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
        accept: "text/event-stream",
      }
      const body: any = {
        model: wireModel,
        max_tokens: typeof request.maxTokens === "number" && request.maxTokens > 0 ? request.maxTokens : 8192,
        messages: anthropic.messages,
        stream: true,
        ...(anthropic.system ? { system: anthropic.system } : {}),
        ...(tools ? { tools } : {}),
      }
      let response: Response
      try {
        response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: request.signal })
      } catch (error: any) {
        throw new LlmError(`freecode: ${String(error?.message ?? error)}`, "SERVER", { status: 502 })
      }
      if (!response.ok) {
        const detail = await response.text().catch(() => "")
        throw new LlmError(`freecode: HTTP ${response.status} ${detail.slice(0, 220)}`, response.status === 401 || response.status === 403 ? "AUTH" : "SERVER", { status: response.status })
      }
      yield* this.consumeAnthropicSse(response, request.signal)
      void compat
    }

    /** Anthropic Messages SSE → DSH 流式块。 */
    private async *consumeAnthropicSse(response: Response, signal?: AbortSignal): AsyncGenerator<any> {
      if (!response.body) throw new LlmError("freecode: empty response body", "EMPTY_RESPONSE")
      const reader = (response.body as any).getReader()
      const decoder = new TextDecoder()
      let buffered = ""
      let nextIndex = 0
      const blocks = new Map<number, any>()
      const order: any[] = []
      let finishReason = "stop"
      const finishAll = function* () {
        for (const block of order) {
          if (block.kind === "text" && block.text !== "") {
            yield { type: "block-end", index: block.index, block: { type: "text", text: block.text } }
          } else if (block.kind === "reasoning" && block.text.trim() !== "") {
            yield { type: "block-end", index: block.index, block: { type: "reasoning", text: block.text } }
          } else if (block.kind === "tool-call" && block.name) {
            yield {
              type: "block-end",
              index: block.index,
              block: { type: "tool-call", id: toolId(block.id), name: block.name, arguments: block.arguments || "{}" },
            }
          }
        }
      }
      try {
        for (;;) {
          if (signal?.aborted) throw new Error("aborted")
          const { done, value } = await reader.read()
          if (done) break
          buffered += decoder.decode(value, { stream: true })
          let nl: number
          while ((nl = buffered.indexOf("\n")) >= 0) {
            const line = buffered.slice(0, nl).replace(/\r$/, "")
            buffered = buffered.slice(nl + 1)
            if (!line.startsWith("data:")) continue
            const payload = line.slice(5).trim()
            if (!payload || payload === "[DONE]") continue
            let event: any
            try {
              event = JSON.parse(payload)
            } catch {
              continue
            }
            const type = event.type
            if (type === "message_start") {
              const stop = event.message?.stop_reason
              if (stop) finishReason = stop
            } else if (type === "content_block_start") {
              const upstreamIndex = Number(event.index ?? 0)
              const cb = event.content_block ?? {}
              const block: any = { index: nextIndex++, kind: cb.type === "tool_use" ? "tool-call" : cb.type === "thinking" ? "reasoning" : "text", text: "", id: cb.id, name: cb.name, arguments: "" }
              blocks.set(upstreamIndex, block)
              order.push(block)
              if (block.kind === "tool-call") {
                yield { type: "block-start", index: block.index, blockType: "tool-call" }
                const initial = cb.input && Object.keys(cb.input).length > 0 ? JSON.stringify(cb.input) : ""
                if (initial) block.arguments += initial
                yield { type: "tool-call-delta", index: block.index, id: toolId(block.id), name: block.name, argumentsDelta: initial }
              } else {
                yield { type: "block-start", index: block.index, blockType: block.kind }
                if (typeof cb.text === "string" && cb.text) {
                  block.text += cb.text
                  yield { type: block.kind === "reasoning" ? "reasoning-delta" : "text-delta", index: block.index, text: cb.text }
                }
              }
            } else if (type === "content_block_delta") {
              const block = blocks.get(Number(event.index ?? 0))
              if (!block) continue
              const delta = event.delta ?? {}
              if (delta.type === "text_delta" && typeof delta.text === "string") {
                block.text += delta.text
                yield { type: "text-delta", index: block.index, text: delta.text }
              } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
                block.text += delta.thinking
                yield { type: "reasoning-delta", index: block.index, text: delta.thinking }
              } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
                block.arguments += delta.partial_json
                yield { type: "tool-call-delta", index: block.index, id: toolId(block.id), name: block.name, argumentsDelta: delta.partial_json }
              }
            } else if (type === "message_delta") {
              if (event.delta?.stop_reason) finishReason = event.delta.stop_reason
            } else if (type === "error") {
              throw new LlmError(`freecode: ${event.error?.message ?? JSON.stringify(event.error ?? event)}`, "SERVER", { status: 502 })
            }
          }
        }
      } catch (error: any) {
        if (error instanceof LlmError) throw error
        throw new LlmError(`freecode: ${String(error?.message ?? error)}`, "SERVER", { status: 502 })
      } finally {
        try {
          await reader.cancel()
        } catch {
          /* ignore */
        }
      }
      yield* finishAll()
      const hasTool = order.some((b) => b.kind === "tool-call" && b.name)
      yield { type: "finish", reason: finishKind(hasTool && finishReason !== "max_tokens" ? "tool_calls" : finishReason) }
    }
  }

  return {
    freecode: new ExtraChannelsLlmAdapter("freecode"),
    lingxi: new ExtraChannelsLlmAdapter("lingxi"),
    meoo: new ExtraChannelsLlmAdapter("meoo"),
    dumate: new ExtraChannelsLlmAdapter("dumate"),
  }
}