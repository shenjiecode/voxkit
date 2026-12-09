/**
 * runtime-agent.ts — 用 @cynos-ai/agent-runtime 跑"可打包 agent"的 VoiceAgent 实现。
 *
 * 与内置 OpenAIChatAgent 的区别：这里加载一个 agent 包（SOUL/concerns/tools 自带），
 * 经 runtime 跑。voxkit 只管语音（ASR/TTS/AEC/打断），agent 机制全在 agent 包 + runtime。
 *
 * 关键点（相对老 examples/pi-agent/pi-voice-agent.ts）：
 *  - 不再自己 new pi session、不再订 pi 事件——委托给 runtime 的 PiRunnerAdapter。
 *  - 不再需要 JsonMessageStripper：runtime 直接流式 text_delta，agent 包应配置
 *    voice profile 输出纯文字（output:text）。
 *  - 开场（userText=null）：runtime 不内置开场逻辑，由 voxkit 提供 kickoff 文本
 *    （config.agentKickoff，默认一句通用引导）——这正是"开场归 host"设计原则的体现。
 */

import {
  AgentRuntime,
  PiRunnerAdapter,
  type AgentSessionHandle,
  type CapabilityProvider,
} from "@cynos-ai/agent-runtime";
import type { VoiceAgent, VoiceAgentTurnOptions } from "../../server/agents/voice-agent.js";

export interface RuntimeVoiceAgentOptions {
  /** pi 配置目录（含 models.json + auth.json）。 */
  piAgentDir: string;
  /** agent 包：目录 / .tgz / 已安装 id。 */
  agentPackage: string;
  conversationKey: string;
  /** "provider/model"；不传走 agent 包的 config.defaultModel。 */
  modelSpec?: string;
  thinkingLevel?: "none" | "low" | "medium" | "high";
  /** 开场（userText=null）用的 kickoff 文本。 */
  kickoff?: string;
  /** 注入的能力（DI）。语音 agent 多为自含工具，通常不需要。 */
  providers?: CapabilityProvider[];
}

const DEFAULT_KICKOFF = "(请按你的角色自然开始：打个招呼或起个话题。)";

export class RuntimeVoiceAgent implements VoiceAgent {
  private readonly session: AgentSessionHandle;
  private readonly kickoff: string;

  private constructor(session: AgentSessionHandle, kickoff: string) {
    this.session = session;
    this.kickoff = kickoff;
  }

  static async create(opts: RuntimeVoiceAgentOptions): Promise<RuntimeVoiceAgent> {
    const runtime = new AgentRuntime(undefined, new PiRunnerAdapter({ agentDir: opts.piAgentDir }));
    const agent = await runtime.loadAgentPackage(opts.agentPackage);
    const session = await runtime.createSession({
      agent,
      profile: "voice",
      conversationKey: opts.conversationKey,
      model: opts.modelSpec,
      thinkingLevel: opts.thinkingLevel,
      providers: opts.providers,
    });
    return new RuntimeVoiceAgent(session, opts.kickoff ?? DEFAULT_KICKOFF);
  }

  async runTurn(o: VoiceAgentTurnOptions): Promise<void> {
    // runtime 不内置开场：userText=null 时用 voxkit 提供的 kickoff 文本
    const text = o.userText ?? this.kickoff;
    await this.session.runTurn({ text }, { onText: o.onText }, o.signal);
  }

  dispose(): void {
    void this.session.dispose().catch(() => {
      /* noop */
    });
  }
}
