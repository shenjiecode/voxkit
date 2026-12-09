# VoxKit

> **非 Omni 模型，实现 Omni 级网页全双工实时语音交互。**
>
> 三段流式级联（`Fun-ASR Realtime` + 可插拔 `VoiceAgent` + `CosyVoice` 流式 TTS）+ 浏览器内 **WebRTC Loopback AEC** 免耳机回声消除 + 双层自适应随时打断。

---

## 为什么做 VoxKit？

端到端 Omni 语音模型虽然交互顺滑，但在企业与工程落地中往往是“黑盒”：难以自由切换大模型、难以插入工具调用/RAG/业务工作流、难以审计每轮转写文本、也难以在合规与成本之间灵活选型。

**VoxKit 用全链路可控的三段流式级联，在普通浏览器里做出接近 Omni 模型的自然全双工体验：**

- 🎧 **不戴耳机也能全双工（WebRTC Loopback AEC）** — 不直接把 TTS PCM 输出到 `AudioContext.destination`，而是经 `MediaStreamDestination → pc1 ↔ pc2 → <audio>` 在浏览器内部建立 WebRTC 自环，让 Chrome AEC3 将 AI 外放识别为远端参考音轨，从常开麦克风中自动消除回声。
- ⚡ **双层自适应随时打断（Barge-In）** —
  - *浏览器端毫秒级本地截断*：在 `AudioWorklet` 真实音频帧节拍（40ms）上运行 **滑动窗口 P75 自适应基线 × AEC 冷启动指数衰减系数**，确认真人开口瞬间通过 `mixerGain` 静音并丢弃在途 PCM，同时通知服务端中止生成；
  - *服务端权威抢占*：Fun-ASR 服务端 VAD 吐出 `sentence_end` 后递增 `turnId` 抢占新轮次，彻底杜绝旧轮音频串音。
- 🌊 **低延迟流式级联 & 滞回流控** — LLM 流式 token 经 `SentenceSegmenter` 按句切分并合并过短碎句，直接送入单轮复用的 CosyVoice Duplex WebSocket；浏览器每 200ms 上报播放队列水位，服务端按 `1200ms / 700ms` 滞回节流。
- 🧠 **极简可插拔 `VoiceAgent` 接口** — 只需实现 `runTurn()` + `dispose()`，即可接入任意 OpenAI 兼容 LLM（DeepSeek / 通义千问 Qwen / Kimi / OpenAI / vLLM），或接入完整 Agent 框架（见 [`examples/pi-agent/`](./examples/pi-agent/)）。
- 🪶 **极轻核心依赖** — 服务端运行时仅依赖 `ws` + Node.js ≥ 22 原生能力，开箱即跑、易于二次开发。

---

## 架构总览

```text
Browser Mic (16kHz PCM16, AudioWorklet 40ms 帧, AEC 后常开)
  │  WS binary (up) + client_ready 握手
  ▼
VoxKit Server (/ws)
  ├──► Fun-ASR Realtime WS ──► 临时字幕 (展示) / sentence_end (触发新轮)
  │                              │
  │                              ▼
  │                        VoiceAgent.runTurn()   ← 默认 OpenAIChatAgent，可插拔任意 Agent
  │                              │ 流式 token
  │                              ▼
  │                        SentenceSegmenter      ← 自然句尾切分 + 短句合并 + 长句逗号切分
  │                              │ 可朗读片段队列 (AsyncTextQueue)
  │                              ▼
  │                        CosyVoice Duplex WS    ← 单轮单连接流式合成 24kHz PCM16
  │                              │ 滞回流控 (1200ms / 700ms) + turnId 过期保护
  ▼  WS binary (down)
Browser Playback
  AudioBufferSourceNode → mixerGain → MediaStreamDestination
    → RTCPeerConnection pc1 ↔ pc2 → <audio> → 扬声器（浏览器 AEC3 参考信号）

打断链路：
  AudioWorklet 40ms 帧 RMS > max(staticFloor, P75 × 1.8) × coldStartBoost（持续 ≥ 240ms）
    → mixerGain 瞬时静音 + 停止缓冲源 + 发 user_speech_started
    → 服务端 abort Agent & TTS AbortController → 等待下一句 sentence_end
```

---

## 快速开始

### 环境要求

- **Node.js ≥ 22**（使用原生 `process.loadEnvFile()` 加载 `.env`）
- 推荐 **Chrome / Edge** 浏览器（内置 AEC3 回声消除效果最佳）
- 阿里云百炼 `DASHSCOPE_API_KEY`（Fun-ASR 与 CosyVoice 共用）+ 任意 OpenAI 兼容 LLM Key（如 DeepSeek / Qwen）

### 安装与运行

```bash
git clone https://github.com/shenjiecode/voxkit.git
cd voxkit
cp .env.example .env
# 编辑 .env，填写 DASHSCOPE_API_KEY 与 AGENT_API_KEY
npm install
npm run dev
```

浏览器打开 `http://localhost:7210/`，**不戴耳机**点击圆圈，直接开始自然全双工对话（可随时插话打断）。

### 常用 LLM 配置示例（`.env`）

**DeepSeek（默认）：**

```env
AGENT_TYPE=openai-chat
AGENT_BASE_URL=https://api.deepseek.com/v1
AGENT_API_KEY=sk-your-deepseek-key
AGENT_MODEL=deepseek-chat
```

**通义千问 Qwen（阿里云百炼，可直接复用 `DASHSCOPE_API_KEY`）：**

```env
AGENT_TYPE=openai-chat
AGENT_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
AGENT_API_KEY=sk-your-dashscope-key
AGENT_MODEL=qwen-plus
```

---

## 接入自己的 Agent

实现 [`server/agents/voice-agent.ts`](./server/agents/voice-agent.ts) 中的 `VoiceAgent` 接口：

```ts
export interface VoiceAgent {
  runTurn(opts: {
    userText: string | null;         // null = 开场（让 agent 主动打招呼）
    onText: (delta: string) => void; // 流式回复文本增量（直接喂给分句器与 TTS）
    signal: AbortSignal;             // 中断信号（用户打断或新一轮抢占）
  }): Promise<void>;
  dispose(): void;                   // 会话关闭时自动释放资源
}
```

在 `createVoiceAgent` 工厂里注册自己的 `AGENT_TYPE` 即可获得完整的全双工语音能力。

- 接入 Pi Agent（SOUL / skills / concerns / gate / tools）：见 [`examples/pi-agent/`](./examples/pi-agent/)
- 接入外部可打包 Agent Runtime：见 [`examples/agent-runtime/`](./examples/agent-runtime/)

---

## 配置参数

所有可调参数集中在 `.env`（完整说明见 [`.env.example`](./.env.example)）：

| 分组 | 关键环境变量 | 说明 |
|---|---|---|
| 服务 | `PORT` / `SESSION_MAX_MS` | HTTP/WS 端口（默认 `7210`）与单会话最大时长 |
| ASR | `DASHSCOPE_API_KEY` / `ASR_MODEL` / `ASR_MAX_SENTENCE_SILENCE_MS` | Fun-ASR 实时识别与服务端静音断句 |
| Agent | `AGENT_TYPE` / `AGENT_BASE_URL` / `AGENT_API_KEY` / `AGENT_MODEL` / `AGENT_SYSTEM_PROMPT_FILE` | OpenAI 兼容 LLM 与自定义人设提示词 |
| TTS | `COSYVOICE_MODEL` / `COSYVOICE_VOICE` / `COSYVOICE_INSTRUCTION` | CosyVoice 流式合成模型、音色与语气指令 |
| 打断 | `BARGE_IN_RMS_THRESHOLD` / `BARGE_IN_FRAMES` / `BARGE_IN_FRAME_MS` / `BARGE_IN_MIN_PLAYBACK_MS` | AudioWorklet 帧节拍打断阈值、持续时长与 grace 期 |
| AEC | `AEC_RESIDUAL_MULTIPLIER` / `COLDSTART_INITIAL_BOOST` / `COLDSTART_TAU_MS` | 滑动窗口 P75 自适应系数与冷启动衰减 |
| 流控 | `BUFFER_HIGH_MS` / `BUFFER_LOW_MS` | 浏览器播放队列高低水位滞回控制 |

---

## 目录结构

```text
voxkit/
├── server/
│   ├── index.ts                 # HTTP + WebSocket 服务入口（/health, /api/capability, /ws）
│   ├── config.ts                # 环境变量配置加载
│   ├── voice-session.ts         # 全双工会话编排（client_ready 握手、轮次抢占、流控、打断、资源释放）
│   ├── fun-asr.ts               # 阿里云百炼 Fun-ASR Realtime 适配器
│   ├── cosyvoice-tts.ts         # 阿里云百炼 CosyVoice Duplex TTS 适配器
│   ├── segmenter.ts             # 流式文本分句器
│   ├── tts-types.ts             # 流式 TTS 抽象接口
│   └── agents/
│       ├── voice-agent.ts       # VoiceAgent 抽象接口与工厂
│       └── openai-chat-agent.ts # 默认 OpenAI 兼容流式对话 Agent
├── public/
│   ├── app.js                   # 浏览器客户端（AudioWorklet 40ms + WebRTC Loopback AEC + 自适应打断）
│   ├── index.html
│   └── style.css
└── examples/
    ├── pi-agent/                # Pi Agent 接入示例
    └── agent-runtime/           # 可打包 Agent Runtime 接入示例
```

---

## License

[MIT](./LICENSE) © 2026 shenjiecode
