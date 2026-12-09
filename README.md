# VoxKit

> **非 Omni 模型，实现 Omni 级网页全双工实时语音交互。**
>
> 三段流式级联（`Fun-ASR Realtime` + **Hybrid EOT 零损耗拼接** + 可插拔 `VoiceAgent` + `CosyVoice` 流式 TTS）+ 浏览器内 **WebRTC Loopback AEC** 免耳机回声消除 + **Anti-PA 抗噪近场门限** + 双层自适应随时打断。

---

## 为什么做 VoxKit？

端到端 Omni 语音模型虽然交互顺滑，但在企业与工程落地中往往是“黑盒”：难以自由切换大模型、难以插入工具调用/RAG/业务工作流、难以审计每轮转写文本、也难以在合规与成本之间灵活选型。

**VoxKit 用全链路可控的三段流式级联，在普通浏览器里做出接近 Omni 模型的自然全双工体验——并专门攻克中文长句思考停顿抢答与嘈杂现场误唤醒难题：**

- 🧠 **Hybrid EOT 自适应中文话轮判定（长句停顿不抢答、短问句不拖沓）** —
  - 解耦 Fun-ASR 实时流式断句（`650ms` 静音出分句，关闭 `multi_threshold_mode_enabled` 避免连续讲话被切碎）与服务端话轮提交；
  - `server/eot.ts` 根据标点、中文延续词/连词（`就是/然后/但是/那个/我想问一下…`）、悬挂介词/未闭合括号与多分句长发言动量（`+350ms`，上限 `1900ms`），动态给出 `180ms / 650ms / 1350ms` 等待宽限，并自动过滤孤立叹词（`嗯/啊/呃`）；
  - 浏览器侧起声信号（`user_speech_activity`）在 ASR 首字起振前即时冻结倒计时；提供 **「按住长发言」按钮 / 长按 `Space` 键**（`eot_hold`），适合无上限长段思考发言。
- 🧵 **零损耗语句拼接 & 事务式历史（Zero-Loss Utterance Stitching + Transactional History）** —
  - 思考期（尚未播报音频）或早期播报（`<1.2s`）内用户继续补充时，静默软回滚当前轮次并将前后文无缝拼接为**一轮完整发言**（含误加句号柔和化为逗号）；
  - `OpenAIChatAgent` 采用事务式只读快照（`runTurn` 绝不修改历史），仅在确认送达后通过 `commitTurn(userText, deliveredAssistantText)` 原子写入对齐的 `user`/`assistant` 对，彻底杜绝并发打断历史乱序或“未听到的回复污染上下文”。
- 🛡️ **Anti-PA 抗噪近场门限（展厅 / 商场 / 外放广播防误唤醒）** —
  - 麦克风默认关闭浏览器 `autoGainControl: false`，防止安静空隙把远处背景音/大屏广播拉高；
  - 一键切换 **「安静 / 抗噪」** 模式：抗噪模式下启用 3 秒底噪 P15 × `2.6`（底限 `0.028`）动态近场 RMS 门限 + `240ms` Pre-Roll 环形缓冲（不切首字辅音）+ `300ms` Hangover 尾音保护 + 关门静音保活帧，并联动 Fun-ASR 提高 `speech_noise_threshold`（`0.35 → 0.65`）。
- 🎧 **不戴耳机也能全双工（WebRTC Loopback AEC）** — 不直接把 TTS PCM 输出到 `AudioContext.destination`，而是经 `MediaStreamDestination → pc1 ↔ pc2 → <audio>` 在浏览器内部建立 WebRTC 自环，让 Chrome AEC3 将 AI 外放识别为远端参考音轨，从常开麦克风中自动消除回声。
- ⚡ **双层自适应随时打断（Barge-In） & 滞回流控** —
  - 在 `AudioWorklet` 真实音频帧节拍（40ms）上运行 **滑动窗口 P75 自适应基线 × AEC 冷启动指数衰减系数**，确认真人开口瞬间通过 `mixerGain` 静音并丢弃在途 PCM，同时通知服务端中止生成；
  - 浏览器每 200ms 上报播放队列水位，服务端按 `1200ms / 700ms` 滞回节流；内置 Fun-ASR 空闲静音保活帧与 **20s 双向 WebSocket `ping`/`pong` 保活**（含会话关闭原因与持续时长诊断日志），防止移动网络或反向代理静默断连。
- 🧩 **极简可插拔 `VoiceAgent` 接口 & 极轻核心依赖** — 服务端运行时仅依赖 `ws` + Node.js ≥ 22 原生能力，开箱即跑，轻松接入任意 OpenAI 兼容 LLM 或完整 Agent 框架（见 [`examples/pi-agent/`](./examples/pi-agent/)）。

---

## 架构总览

```text
Browser Mic (16kHz PCM16, AudioWorklet 40ms, AEC=on, AGC=off)
  │  [安静模式: 直通] / [抗噪模式: 3s底噪P15动态近场门限 + 240ms Pre-Roll + 300ms Hangover]
  │  WS binary (up) + client_ready / user_speech_activity / eot_hold / mic_profile
  ▼
VoxKit Server (/ws)
  ├──► Fun-ASR Realtime WS (650ms VAD, multi_threshold=false, heartbeat=true + 空闲保活)
  │      │ partial → 实时字幕 + 冻结 EOT + 思考期软回滚
  │      │ sentence_end → Adaptive Chinese EOT (180ms / 650ms / 1350ms + 长发言动量)
  │      ▼
  │    Utterance Stitcher（零损耗拼接 + 早期播报 2.5s 回滚拼接窗口）
  │      ▼
  │    VoiceAgent.runTurn()     ← 只读历史快照，不直接写历史；默认 OpenAIChatAgent
  │      │ 流式 token
  │      ▼
  │    SentenceSegmenter        ← 自然句尾切分 + 短句合并 + 长句逗号切分
  │      │ AsyncTextQueue
  │      ▼
  │    CosyVoice Duplex WS      ← 单轮单连接流式合成 24kHz PCM16 + 滞回流控 (1200/700ms)
  │      │ 播完或中后段打断 → VoiceAgent.commitTurn(userText, deliveredAssistantText)
  ▼  WS binary (down) + eot_status (waiting | holding | committed)
Browser Playback
  AudioBufferSourceNode → mixerGain → MediaStreamDestination
    → RTCPeerConnection pc1 ↔ pc2 → <audio> → 扬声器（浏览器 AEC3 参考信号）

打断链路：
  AudioWorklet 40ms 帧 RMS > max(staticFloor, P75 × 1.8) × coldStartBoost（持续 ≥ 240ms）
    → mixerGain 瞬时静音 + 停止缓冲源 + 发 user_speech_started
    → 服务端 abort Agent & TTS（<1.2s 软回滚拼接 / >=1.2s 仅提交已播文本）
```

---

## 快速开始

### 环境要求

- **Node.js ≥ 22**（使用原生 `process.loadEnvFile()` 加载 `.env`；Node 24 支持直接运行测试）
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

浏览器打开 `http://localhost:7210/`，**不戴耳机**点击圆圈，直接开始自然全双工对话：
- 在安静室内使用默认 **「安静」** 模式；在展会/商场/背景外放环境点击 **「抗噪」** 开启近场门限；
- 思考停顿时界面提示 `继续说，我在听…` 并自动拼接后续发言；需要长段发言时可按住 **「按住长发言」** 按钮或长按 **`Space` 空格键**。

### 类型检查与单元测试

```bash
npm run typecheck          # TypeScript 严格类型检查
node --check public/app.js # 前端客户端语法检查
npm test                   # 运行 tests/eot.test.mjs（EOT、拼接、软回滚、事务历史全覆盖）
```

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
    signal: AbortSignal;             // 中断信号（打断 / 思考期软回滚 / 新一轮抢占）
  }): Promise<void>;
  // 可选：事务式历史提交（播完或中后段打断时传入实际送达用户的文本，避免未听文本污染上下文）
  commitTurn?(userText: string | null, assistantText: string): void;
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
| ASR | `DASHSCOPE_API_KEY` / `ASR_MODEL` / `ASR_MAX_SENTENCE_SILENCE_MS` / `ASR_SPEECH_NOISE_THRESHOLD` / `ASR_NOISY_SPEECH_NOISE_THRESHOLD` | Fun-ASR 实时分句（默认 `650ms`）与安静/抗噪两档噪声阈值（`0.35 / 0.65`） |
| EOT | `EOT_COMPLETE_MS` / `EOT_MEDIUM_MS` / `EOT_INCOMPLETE_MS` / `EOT_MONOLOGUE_BOOST_MS` / `EOT_MAX_WAIT_MS` / `EOT_HOLD_RELEASE_MS` / `EOT_EARLY_BARGE_IN_MS` / `EOT_STITCH_WINDOW_MS` | 自适应中文 EOT 分类宽限、长发言动量、按住长发言与软回滚拼接窗口 |
| 抗噪门限 | `NOISY_GATE_FLOOR_RMS` / `NOISY_GATE_AMBIENT_MULTIPLIER` / `NOISY_GATE_PRE_ROLL_MS` / `NOISY_GATE_HANGOVER_MS` / `SPEECH_ACTIVITY_RMS_THRESHOLD` | 浏览器近场动态 RMS 门限、预录/尾音保护与起声检测阈值 |
| Agent | `AGENT_TYPE` / `AGENT_BASE_URL` / `AGENT_API_KEY` / `AGENT_MODEL` / `AGENT_SYSTEM_PROMPT_FILE` | OpenAI 兼容 LLM（事务式历史）与自定义人设提示词 |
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
│   ├── config.ts                # 环境变量配置加载（ASR / EOT / Anti-PA / AEC / TTS）
│   ├── eot.ts                   # 自适应中文 EOT 分类器、孤立填充词过滤与无损语句拼接器
│   ├── voice-session.ts         # 全双工会话编排（EOT 聚合、软回滚拼接、事务提交、保活、流控）
│   ├── fun-asr.ts               # 阿里云百炼 Fun-ASR Realtime 适配器（含 heartbeat 过滤）
│   ├── cosyvoice-tts.ts         # 阿里云百炼 CosyVoice Duplex TTS 适配器
│   ├── segmenter.ts             # 流式文本分句器
│   ├── tts-types.ts             # 流式 TTS 抽象接口
│   └── agents/
│       ├── voice-agent.ts       # VoiceAgent 抽象接口与工厂（含可选 commitTurn 事务钩子）
│       └── openai-chat-agent.ts # 默认 OpenAI 兼容流式对话 Agent（只读快照 + commitTurn）
├── public/
│   ├── app.js                   # 浏览器客户端（AGC=off、抗噪近场门限、起声检测、按住长发言、WebRTC AEC）
│   ├── index.html
│   └── style.css
├── tests/
│   └── eot.test.mjs             # EOT 判定、语句拼接、思考/早期软回滚、Hold-to-Talk 与事务历史测试
└── examples/
    ├── pi-agent/                # Pi Agent 接入示例
    └── agent-runtime/           # 可打包 Agent Runtime 接入示例
```

---

## License

[MIT](./LICENSE) © 2026 shenjiecode
