/**
 * pi-voice-agent.ts — 把 pi（带 SOUL / skills / concerns / gate / tools 的完整 agent 框架）
 * 接入 voxkit 的 VoiceAgent 接口示例。
 *
 * pi 的 conversation agent 默认输出 JSON（message-only 模式是 `{"message":"..."}`）。
 * 这里订阅 session 的 message_update 事件，从 text_delta（字段名 `delta`）流式取文本，
 * 经 JsonMessageStripper 剥离 JSON 包装后喂给 voxkit 的 TTS。
 *
 * reasoning 模型（如 deepseek-v4-pro）会先发 thinking_delta（思考过程），这里只取
 * text_delta（最终回复），不把思考念出来。
 *
 * 复用方式：
 *   1. 把本文件 + json-stripper.ts 复制到你的项目
 *   2. 在 createVoiceAgent 工厂里加 case "pi" 返回 PiVoiceAgent 实例
 *   3. config 里加 pi 相关字段（agentRoot / agentDir / modelSpec）
 *
 * 完整示例（含 SOUL.md / agent.json / extensions / concerns / gate / tools）
 * 见本目录的 agent/ 子目录。
 */

import * as path from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRegistry,
  AuthStorage,
  SessionManager,
  type AgentSession,
  type AgentSessionEvent,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { createAgentExtension, type ConversationRuntimeCallbacks } from "@bitbay-agents/core";
import type { VoiceAgent, VoiceAgentTurnOptions } from "../../../server/agents/voice-agent.js";
import { JsonMessageStripper } from "./json-stripper.js";

export interface PiVoiceAgentOptions {
  agentRoot: string;     // pi agent 目录（含 SOUL.md, agent.json, extensions/）
  agentDir: string;      // pi 配置目录（含 models.json, auth.json）
  extensionPath: string; // extensions/index.ts 所在目录
  definition: any;       // defineConversationAgent(...) 的返回
  modelSpec: string;     // "provider/model"，如 "deepseek/deepseek-v4-pro"
  thinkingLevel?: string; // none/low/medium/high（仅 reasoning 模型）
  agentId: string;
  conversationKey: string;
}

export class PiVoiceAgent implements VoiceAgent {
  private session: AgentSession;
  private stripper = new JsonMessageStripper();

  private constructor(session: AgentSession) {
    this.session = session;
  }

  static async create(opts: PiVoiceAgentOptions): Promise<PiVoiceAgent> {
    process.env.PI_CODING_AGENT_DIR = opts.agentDir;

    const agentDir = getAgentDir();
    const authStorage = AuthStorage.create(path.join(agentDir, "auth.json"));
    const registry = ModelRegistry.create(authStorage, path.join(agentDir, "models.json"));

    const slash = opts.modelSpec.indexOf("/");
    if (slash < 0) throw new Error(`modelSpec 格式应为 provider/model: ${opts.modelSpec}`);
    const model = registry.find(opts.modelSpec.slice(0, slash), opts.modelSpec.slice(slash + 1));
    if (!model) throw new Error(`模型未注册: ${opts.modelSpec}（检查 ${agentDir}/models.json）`);

    const callbacks: ConversationRuntimeCallbacks = {
      getSnapshot: () => undefined,
      getToolEvidence: () => [],
      onToolEvidence: () => {},
      onOutput: () => {},
    };
    const factory = createAgentExtension(
      opts.definition, opts.agentRoot,
      { agentId: opts.agentId, conversationKey: opts.conversationKey },
      callbacks,
    ) as ExtensionFactory;

    const loader = new DefaultResourceLoader({
      cwd: opts.agentRoot,
      agentDir,
      additionalExtensionPaths: [opts.extensionPath],
      extensionFactories: [factory],
      noExtensions: true,
      noSkills: true,
    });
    await loader.reload();
    const extResult = loader.getExtensions();
    if (extResult.errors.length > 0) {
      throw new Error(`Extension 加载错误: ${extResult.errors.map((e: any) => e.error || e.path || e).join("; ")}`);
    }

    // 排除所有编程/搜索内置工具，只留 extension 注册的工具（如归档）
    const EXCLUDE_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls", "glob", "search"];

    const sessionManager = SessionManager.inMemory(opts.agentRoot);
    const { session } = await createAgentSession({
      cwd: opts.agentRoot,
      agentDir,
      resourceLoader: loader,
      sessionManager,
      model,
      excludeTools: EXCLUDE_TOOLS,
      ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel as any } : {}),
    });

    return new PiVoiceAgent(session);
  }

  async runTurn(opts: VoiceAgentTurnOptions): Promise<void> {
    if (opts.signal.aborted) return;
    this.stripper.reset();

    let unsub: (() => void) | null = null;
    const onAbort = () => { void this.session.abort().catch(() => {}); };
    opts.signal.addEventListener("abort", onAbort, { once: true });

    try {
      unsub = this.session.subscribe((event: AgentSessionEvent) => {
        if (event.type !== "message_update") return;
        const e = (event as any).assistantMessageEvent;
        if (!e) return;
        // 只取最终回复（text_delta）；reasoning（thinking_delta）忽略，不 TTS。
        if (e.type === "text_delta" && typeof e.delta === "string") {
          const pure = this.stripper.feed(e.delta);
          if (pure) opts.onText(pure);
        }
      });

      const promptText = opts.userText ?? "(请按你的角色自然开始：打个招呼或起个话题。)";
      await this.session.prompt(promptText);
    } finally {
      opts.signal.removeEventListener("abort", onAbort);
      unsub?.();
    }
  }

  dispose(): void {
    try { this.session.dispose(); } catch { /* noop */ }
  }
}
