/**
 * voice-agent.ts — VoiceAgent 抽象接口 + 工厂。
 *
 * 任何 agent 只要实现 VoiceAgent 接口，就能接入 voxkit 的双工语音运行时
 * （ASR → 自适应 EOT → Agent → TTS、WebRTC loopback AEC、打断、流控）。
 *
 * voxkit 内置 OpenAIChatAgent（纯 OpenAI 兼容 Chat Completions，事务式对话历史，开箱即用）。
 * 接入 pi 或其他框架：实现这个接口并在 createVoiceAgent 中注册即可
 * （见 examples/pi-agent/ 和 examples/agent-runtime/）。
 */

import type { VoxKitConfig } from "../config.js";

export interface VoiceAgentTurnOptions {
  /**
   * 用户这一轮说的话（经 EOT 拼接后的完整转写）。
   * null 表示开场——让 agent 主动开口（第一轮，还没有用户输入）。
   */
  userText: string | null;
  /** 流式回复文本增量（已剥离任何 JSON/控制符号的纯文本，直接喂 TTS）。 */
  onText: (delta: string) => void;
  /** 中断信号。用户打断 / 思考期软回滚 / 新一轮抢占时触发；实现应在收到信号时尽快停止生成。 */
  signal: AbortSignal;
}

export interface VoiceAgent {
  /**
   * 跑一轮对话。Promise 在本轮回复结束时 resolve（被 abort 时也应 resolve/reject 干净）。
   * 建议只读历史快照，不在此方法内直接修改历史，避免思考期软回滚或并发打断污染上下文。
   */
  runTurn(opts: VoiceAgentTurnOptions): Promise<void>;
  /**
   * 事务式提交本轮真正送达用户的对话历史（可选，内置 OpenAIChatAgent 已实现）。
   * 仅在整轮播完或中后段打断时由 VoiceSession 显式调用，传入实际送达用户的文本，
   * 彻底消除 [user1, user2, assistant1] 乱序与未听到回复的历史污染。
   */
  commitTurn?(userText: string | null, assistantText: string): void;
  /** 释放资源（session 结束时调用）。 */
  dispose(): void;
}

export interface VoiceAgentFactoryOptions {
  config: VoxKitConfig;
  agentId: string;
  conversationKey: string;
}

/**
 * 按 config.agentType 创建 VoiceAgent。
 * 内置 "openai-chat"；自定义 agent 可在此处扩展 switch 分支。
 */
export async function createVoiceAgent(opts: VoiceAgentFactoryOptions): Promise<VoiceAgent> {
  const { config } = opts;
  switch (config.agentType || "openai-chat") {
    case "openai-chat": {
      const { OpenAIChatAgent } = await import("./openai-chat-agent.js");
      return new OpenAIChatAgent({
        baseUrl: config.agentBaseUrl,
        apiKey: config.agentApiKey,
        model: config.agentModel,
        systemPrompt: config.agentSystemPrompt,
      });
    }
    default:
      throw new Error(
        `未知 AGENT_TYPE="${config.agentType}"。内置支持 "openai-chat"；如需接入自定义 Agent，请在 server/agents/voice-agent.ts 注册。`,
      );
  }
}
