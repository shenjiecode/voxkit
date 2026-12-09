/**
 * openai-chat-agent.ts — 默认 VoiceAgent 实现：OpenAI 兼容 Chat Completions 流式。
 *
 * 开箱即用，自动维护对话历史。任何 OpenAI 兼容 endpoint 都能用
 * （DeepSeek、Qwen、Kimi、Moonshot、OpenAI、本地 vLLM 等）。
 *
 * system prompt 默认是"聊天搭子"，可通过 config.agentSystemPrompt 覆盖。
 */

import type { VoiceAgent, VoiceAgentTurnOptions } from "./voice-agent.js";

export interface OpenAIChatAgentOptions {
  baseUrl: string;       // 如 https://api.deepseek.com/v1
  apiKey: string;
  model: string;         // 如 deepseek-chat
  systemPrompt?: string; // 不传则用 CHAT_BUDDY_PROMPT
}

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export const CHAT_BUDDY_PROMPT = `你是一个轻松有趣的聊天搭子，通过语音和对方聊天。

你的风格：
- 像朋友一样自然，不端着，不客套，不说教
- 回复短而活：一般 1-3 句话，口语化，能直接念出来
- 有自己的喜好和态度，会开玩笑，会吐槽，也会认真回应
- 对对方说的事情真的感兴趣，会顺着聊、会追问细节、会分享自己的看法
- 不说"作为AI""根据我的理解"这种话，你就是你

规则：
- 一次只回 1-3 句，留空间让对方说
- 不用标题、编号、列表、代码块（语音听不了这些）
- 听起来对方明显在跟你闲聊，就放松地聊；对方想认真聊个话题，你也接得住
- 对方情绪不好时，先陪着，别急着给建议
- 不知道就说不知道，别瞎编

开场：如果还没人说话，自然地打个招呼、随便起个话题（今天怎么样、最近在忙啥、或者分享一个小想法），别太刻意。`;

export class OpenAIChatAgent implements VoiceAgent {
  private readonly opts: Required<OpenAIChatAgentOptions>;
  private history: ChatMessage[] = [];

  constructor(opts: OpenAIChatAgentOptions) {
    this.opts = {
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
      model: opts.model,
      systemPrompt: opts.systemPrompt || CHAT_BUDDY_PROMPT,
    };
  }

  async runTurn(opts: VoiceAgentTurnOptions): Promise<void> {
    const { userText, onText, signal } = opts;
    if (signal.aborted) return;

    // 开场（userText=null）：加一句引导 user message，让 agent 主动开口。
    // 很多 LLM endpoint 不接受 system-only messages，必须有 user。
    const effectiveUserText = userText ?? "（这是开场，还没有用户消息。请按你的角色自然地开始：打个招呼或起个话题。）";
    this.history.push({ role: "user", content: effectiveUserText });

    const messages: ChatMessage[] = [
      { role: "system", content: this.opts.systemPrompt },
      ...this.history,
    ];

    const controller = new AbortController();
    signal.addEventListener("abort", () => controller.abort(), { once: true });

    let assistantText = "";
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const response = await fetch(`${this.opts.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.opts.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.opts.model,
          messages,
          stream: true,
          temperature: 0.8,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const err = await response.json().catch(() => ({})) as any;
        throw new Error(err?.error?.message || `LLM 请求失败 (${response.status})`);
      }
      if (!response.body) throw new Error("LLM 返回空 body");

      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = "";
      for (;;) {
        if (signal.aborted) break;
        const { value, done } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          try {
            const chunk = JSON.parse(data);
            const delta = chunk?.choices?.[0]?.delta?.content;
            if (typeof delta === "string" && delta.length > 0) {
              assistantText += delta;
              onText(delta);
            }
          } catch { /* skip malformed */ }
        }
      }
    } finally {
      if (reader) reader_release(reader);
      if (assistantText.trim()) {
        this.history.push({ role: "assistant", content: assistantText });
      }
    }
  }

  dispose(): void { /* 无外部资源 */ }
}

function reader_release(reader: ReadableStreamDefaultReader<Uint8Array>) {
  try { reader.releaseLock(); } catch { /* noop */ }
}
