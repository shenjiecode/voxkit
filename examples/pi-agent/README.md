# pi-agent 示例 — 用 voxkit 跑你的 pi agent

这个示例展示如何把 **pi**（带 SOUL / skills / concerns / gate / tools 的完整 agent 框架）接入 voxkit 的 VoiceAgent 接口，获得 voxkit 的双工语音能力（ASR + TTS + WebRTC loopback AEC + 打断）的同时，保留 pi 的全部 agent 机制。

## 文件

```
examples/pi-agent/
├── pi-voice-agent.ts    # VoiceAgent 接口的 pi 实现（核心）
├── json-stripper.ts     # 流式剥离 message-only JSON 包装（{"message":"..."} → 纯文本）
├── models.json.example  # pi ModelRegistry 配置示例（deepseek provider）
└── agent/               # 一个完整的 pi agent 示例（可直接用，或换成你自己的）
    ├── agent.json       # manifest（defaultModel, builtinTools 等）
    ├── SOUL.md          # agent 人格 + 方法论（示例是"潮汐访谈主持人"）
    └── extensions/
        ├── index.ts     # 注册工具（示例：tide_archive_interview）
        └── config.ts    # concerns + gate + outputMode（message-only）
```

## 核心机制

pi 的 conversation agent 在 message-only 模式下输出 `{"message":"..."}` JSON。`PiVoiceAgent` 订阅 pi session 的 `message_update` 事件，从 `text_delta`（字段名是 `delta`）流式取文本，经 `JsonMessageStripper` 剥离 JSON 包装后喂给 voxkit 的 TTS。

**reasoning 模型处理**：deepseek-v4-pro 这类 reasoning 模型会先发 `thinking_delta`（思考过程），`PiVoiceAgent` 只取 `text_delta`（最终回复），不把思考念出来。

**工具/编程工具排除**：默认排除 pi 的所有内置编程/搜索工具（read/write/edit/bash/grep/find/ls/glob/search），只保留 extension 注册的工具（如归档）。

## 接入步骤

### 1. 复制文件到你的 voxkit 项目

```bash
cp -r examples/pi-agent/server-side-files server/  # pi-voice-agent.ts + json-stripper.ts
```

### 2. 在 voice-agent.ts 工厂加 case

```ts
// server/agents/voice-agent.ts
export async function createVoiceAgent(opts) {
  switch (config.agentType) {
    case "pi": {
      const { PiVoiceAgent } = await import("./pi-voice-agent.js");
      const { definition } = await import(config.piDefinitionPath);  // 你的 agent extensions/config.ts
      return await PiVoiceAgent.create({
        agentRoot: config.piAgentRoot,
        agentDir: config.piAgentDir,
        extensionPath: config.piExtensionPath,
        definition,
        modelSpec: config.piModelSpec,
        thinkingLevel: config.piThinkingLevel,
        agentId, conversationKey,
      });
    }
    case "openai-chat":
    default: /* ... */
  }
}
```

### 3. 配置 .env

```bash
AGENT_TYPE=pi
PI_AGENT_ROOT=./my-agent          # 含 SOUL.md + agent.json + extensions/
PI_AGENT_DIR=./pi-config          # 含 models.json + auth.json
PI_EXTENSION_PATH=./my-agent/extensions
PI_MODEL_SPEC=deepseek/deepseek-v4-pro
# PI_THINKING_LEVEL=low           # 可选，减少 reasoning 延迟
```

### 4. 配 pi 的 models.json + auth.json

参考 `models.json.example`（deepseek provider）。auth.json 里放对应 provider 的 key。

## 关于 reasoning 模型延迟

deepseek-v4-pro 是 reasoning 模型，复杂问题可能思考数秒才开口（thinking_delta 期间静默）。语音场景建议：
- `PI_THINKING_LEVEL=low` 减少思考
- 或换 `deepseek-v4-flash`（非 reasoning，首音 ~500ms 稳定）

## 换成你自己的 agent

把 `agent/` 换成你的 pi agent（自己的 SOUL.md / concerns / gate / tools），改 agent.json 的 defaultModel，就能用 voxkit 跑你的语音版 agent。
