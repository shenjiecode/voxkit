/**
 * voice-session.ts — VoxKit 全双工语音会话编排器。
 *
 * 核心特性：
 *   - **麦克风常开**：浏览器侧通过 WebRTC loopback AEC 消除外放回声，PCM 直接转发给 ASR。
 *   - **client_ready 握手**：等待 ASR、VoiceAgent 与浏览器音频链路全部就绪后再启动开场，避免开场音频竞态丢帧。
 *   - **turn-scoped 编排**：独立 Agent/TTS AbortController、turnId 过期保护、浏览器队列滞回流控、
 *     deliveredText 播放进度跟踪与会话退出时完整资源释放。
 *
 * 数据路径：
 *
 *   Browser Mic (16kHz PCM16, 麦克风常开, 浏览器 AEC 后)
 *     ──WS binary──►  VoxKit Server
 *                       ├──► Fun-ASR WS  ──► result-generated
 *                       │     │ sentence_end=false → 临时字幕（只展示）
 *                       │     │ sentence_end=true  → 触发 agent turn
 *                       │     ▼
 *                       │   VoiceAgent.runTurn()
 *                       │     │ 流式 token
 *                       │     ▼
 *                       │   SentenceSegmenter（按句切分并合并过短句）
 *                       │     │ 每个片段
 *                       │     ▼
 *                       │   TTS streamSegments()（一轮一个 duplex 任务）
 *                       │     │ PCM16 24kHz chunks + sentence-end
 *     ◄─WS binary──────┴─────┘  → 浏览器 WebRTC loopback 播放（带 AEC 参考）
 *
 *   打断：浏览器侧 AudioWorklet 帧节拍自适应 RMS 检测（AEC 后 RMS 上升 ≈ 真人开口）
 *         → 立即本地静音 + 发 user_speech_started → 服务端 abort agent + TTS、清队列
 *
 * Browser ↔ Server 协议（单 WS）：
 *   收到 binary  = 上行 PCM16 16kHz  → 转发 Fun-ASR
 *   收到 text    = JSON 命令：
 *                    { type: "client_ready" }         ← 浏览器音频/WebRTC 链路就绪
 *                    { type: "user_speech_started" }  ← 浏览器打断
 *                    { type: "input_text", text }     ← 文字输入
 *                    { type: "buffer_level", ms }     ← 浏览器播放队列深度（流控）
 *                    { type: "playback_progress", turnId, segmentId }  ← 某句已播完
 *                    { type: "playback_completed", turnId }            ← 整轮播完
 *                    { type: "ping" } | { type: "stop" }
 *   发送 binary  = 下行 PCM16 24kHz  → 浏览器 loopback 播放
 *   发送 text    = JSON 事件（见 VoiceSessionEvent）
 */

import { randomUUID } from "node:crypto";
import type WebSocket from "ws";
import type { VoxKitConfig } from "./config.js";
import { FunAsrClient, type FunAsrEvent } from "./fun-asr.js";
import { createVoiceAgent, type VoiceAgent } from "./agents/voice-agent.js";
import { SentenceSegmenter } from "./segmenter.js";
import { CosyVoiceTtsClient } from "./cosyvoice-tts.js";
import type { StreamingTtsClient } from "./tts-types.js";

/** 单消费者异步文本队列：LLM 生产可朗读片段，TTS 同时消费。 */
class AsyncTextQueue implements AsyncIterable<string> {
  private items: string[] = [];
  private waiters: Array<(result: IteratorResult<string>) => void> = [];
  private closed = false;

  push(text: string): void {
    if (this.closed || !text.trim()) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: text, done: false });
    else this.items.push(text);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise<IteratorResult<string>>((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

/** 计算 PCM16 buffer 的 RMS（0-1），用于诊断 ASR 输入。 */
function pcm16Rms(buf: Buffer): number {
  if (buf.length < 2) return 0;
  let sum = 0;
  let n = 0;
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const s = buf.readInt16LE(i) / 32768;
    sum += s * s;
    n++;
  }
  return n > 0 ? Math.sqrt(sum / n) : 0;
}

/** ASR 输入诊断：统计转发给 Fun-ASR 的帧 RMS 模式（调试 AEC 残余 / 噪声用）。 */
class AsrInputDiagnostics {
  private readonly bytesPerMs: number;
  private silenceThreshold: number;
  private frames = 0;
  private silentFrames = 0;
  private nonSilentFrames = 0;
  private curSilentMsAcc = 0;
  private maxSilentMsAcc = 0;
  private lastFrameMs = 40;
  private lastReportAt = 0;

  constructor(sampleRate: number, silenceThreshold = 0.02) {
    this.bytesPerMs = (sampleRate * 2) / 1000; // PCM16 mono
    this.silenceThreshold = silenceThreshold;
  }

  record(buf: Buffer) {
    this.frames++;
    const frameMs = this.bytesPerMs > 0 ? buf.length / this.bytesPerMs : 40;
    this.lastFrameMs = frameMs;
    const rms = pcm16Rms(buf);
    const isSilent = rms < this.silenceThreshold;
    if (isSilent) {
      this.silentFrames++;
      this.curSilentMsAcc += frameMs;
      if (this.curSilentMsAcc > this.maxSilentMsAcc) this.maxSilentMsAcc = this.curSilentMsAcc;
    } else {
      this.nonSilentFrames++;
      this.curSilentMsAcc = 0;
    }
  }

  curSilentMs(): number { return Math.round(this.curSilentMsAcc); }

  maybeReport(now: number): string | null {
    if (this.frames === 0) return null;
    if (now - this.lastReportAt < 2000) return null;
    const silentPct = this.frames > 0 ? (this.silentFrames / this.frames * 100).toFixed(0) : "0";
    const report = `ASR 输入: ${this.frames} 帧 (${Math.round(this.lastFrameMs)}ms/帧) | 静音 ${silentPct}% | 非静音 ${this.nonSilentFrames} 帧 | 当前连续静音 ${this.curSilentMs()}ms (最长 ${Math.round(this.maxSilentMsAcc)}ms)`;
    this.frames = 0;
    this.silentFrames = 0;
    this.nonSilentFrames = 0;
    this.lastReportAt = now;
    return report;
  }
}

export type VoiceSessionState =
  | "connecting"
  | "active"
  | "closing"
  | "closed"
  | "error";

export type VoiceSessionEvent =
  | { type: "ready"; sessionId: string }
  | { type: "status"; state: VoiceSessionState }
  | { type: "user_transcript"; text: string; final: boolean; sentenceId?: number }
  | { type: "assistant_transcript"; text: string; final: boolean }
  | { type: "assistant_audio_started"; turnId: number }
  | { type: "assistant_audio_segment_end"; turnId: number; segmentId: number; text: string }
  | { type: "assistant_audio_stopped"; turnId: number; reason: "completed" | "interrupted" }
  | { type: "barge_in_ack"; turnId: number }
  | { type: "log"; level: "info" | "warn" | "error"; source: string; message: string; raw?: unknown }
  | { type: "error"; code: string; message: string }
  | { type: "ended"; reason: string };

interface AudioSegment {
  turnId: number;
  text: string;
  delivered: boolean;
}

export class VoiceSession {
  readonly id = randomUUID();
  readonly createdAt = Date.now();

  private state: VoiceSessionState = "connecting";
  private closed = false;

  private asr: FunAsrClient | null = null;
  private agent: VoiceAgent | null = null;
  private tts: StreamingTtsClient;

  // —— 启动握手状态（避免开场音频在浏览器 AudioContext/WebRTC 就绪前发出） ——
  private asrReady = false;
  private agentReady = false;
  private clientReady = false;
  private openingStarted = false;

  // —— 当前 agent/TTS turn ——
  private turnId = 0;
  private agentController: AbortController | null = null;
  private ttsController: AbortController | null = null;
  private ttsInput: AsyncTextQueue | null = null;
  private audioStartedForTurn = false;

  // —— 实际播放文本跟踪 ——
  private generatedTextForTurn = "";
  private pendingAssistantText: { turnId: number; text: string; deliveredOnly: boolean } | null = null;
  private turnCommitted = true;
  private nextAudioSegmentId = 0;
  private audioSegments = new Map<number, AudioSegment>();

  // ASR 输入诊断（按实际帧长统计；AEC 残余/噪声调试用）
  private asrDiag: AsrInputDiagnostics;
  // 浏览器播放队列深度（ms），由浏览器周期上报；服务端据此节流 TTS PCM
  private browserBufferMs = 0;
  private readonly bufferHighMs: number;
  private readonly bufferLowMs: number;

  constructor(
    private readonly socket: WebSocket,
    private readonly config: VoxKitConfig,
  ) {
    this.asrDiag = new AsrInputDiagnostics(config.asrSampleRate, 0.02);
    this.bufferHighMs = config.bufferHighMs;
    this.bufferLowMs = config.bufferLowMs;
    this.tts = new CosyVoiceTtsClient({
      apiKey: config.dashscopeApiKey,
      model: config.cosyvoiceModel,
      voice: config.cosyvoiceVoice,
      sampleRate: 24000,
      ...(config.cosyvoiceInstruction ? { instruction: config.cosyvoiceInstruction } : {}),
    });
  }

  async start(): Promise<void> {
    this.emit({ type: "status", state: "connecting" });

    if (!this.config.dashscopeApiKey) {
      this.emit({ type: "error", code: "no_api_key", message: "服务端未配置 DASHSCOPE_API_KEY" });
      this.markClosed("no_api_key");
      return;
    }

    this.asr = new FunAsrClient({
      apiKey: this.config.dashscopeApiKey,
      model: this.config.asrModel,
      sampleRate: this.config.asrSampleRate,
      languageHints: this.config.asrLanguageHints,
      maxSentenceSilenceMs: this.config.asrMaxSentenceSilenceMs,
      speechNoiseThreshold: this.config.asrSpeechNoiseThreshold,
      onEvent: (e) => this.onAsrEvent(e),
      onClose: (code, reason) => {
        if (!this.closed) {
          this.emit({ type: "log", level: "warn", source: "asr", message: `上游 WS 关闭 code=${code} reason=${reason || "(空)"}` });
          this.markClosed("asr_closed");
        }
      },
      onError: (err) => {
        this.emit({ type: "log", level: "error", source: "asr", message: err.message });
      },
    });

    try {
      await this.asr.connect();
      this.emit({ type: "log", level: "info", source: "asr", message: "WebSocket 已连接，等待 task-started" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.emit({ type: "error", code: "connect_failed", message: `无法连接 Fun-ASR：${message}` });
      this.markClosed("connect_failed");
      return;
    }

    // 创建 VoiceAgent（默认 OpenAIChatAgent；可在 createVoiceAgent 工厂里扩展自定义 agent）
    try {
      this.agent = await createVoiceAgent({
        config: this.config,
        agentId: "voxkit",
        conversationKey: this.id,
      });
      if (this.closed) {
        try { this.agent.dispose(); } catch { /* noop */ }
        this.agent = null;
        return;
      }
      this.agentReady = true;
      this.emit({ type: "log", level: "info", source: "agent", message: `VoiceAgent 就绪 (type=${this.config.agentType}, model=${this.config.agentModel})` });
      this.maybeActivateSession();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.emit({ type: "error", code: "agent_init_failed", message: `VoiceAgent 创建失败：${message}` });
      this.markClosed("agent_init_failed");
      return;
    }

    setTimeout(() => {
      if (!this.closed) this.markClosed("max_lifetime");
    }, this.config.sessionMaxMs).unref();
  }

  // ============ Browser → Server ============

  onBrowserMessage(data: Buffer | ArrayBuffer, isBinary: boolean): void {
    if (this.closed) return;
    if (isBinary) {
      // 麦克风常开：直接把浏览器（AEC 后）的 PCM 转发给 ASR，不做任何替换/静音。
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      this.asr?.sendAudio(buf);
      this.asrDiag.record(buf);
      const report = this.asrDiag.maybeReport(Date.now());
      if (report) this.emit({ type: "log", level: "info", source: "asr-diag", message: report });
      return;
    }
    let cmd: any;
    try { cmd = JSON.parse(data.toString()); } catch { return; }

    switch (cmd.type) {
      case "ping":
        break;
      case "client_ready":
        if (!this.clientReady) {
          this.clientReady = true;
          this.emit({ type: "log", level: "info", source: "session", message: "客户端音频与 WebRTC 链路就绪 (client_ready)" });
          this.maybeActivateSession();
        }
        break;
      case "stop":
        this.markClosed("user_stop");
        break;
      case "user_speech_started":
        this.handleBargeIn();
        break;
      case "buffer_level":
        this.browserBufferMs = Number(cmd.ms) || 0;
        break;
      case "playback_progress": {
        const turnId = Number(cmd.turnId);
        const segmentId = Number(cmd.segmentId);
        const segment = this.audioSegments.get(segmentId);
        if (segment && segment.turnId === turnId && turnId === this.turnId) {
          segment.delivered = true;
        }
        break;
      }
      case "playback_completed": {
        const turnId = Number(cmd.turnId);
        if (turnId !== this.turnId) {
          this.emit({ type: "log", level: "warn", source: "ack", message: `忽略过期 playback_completed (turn=${turnId}, current=${this.turnId})` });
          break;
        }
        this.commitCompletedTurn(turnId);
        this.emit({ type: "log", level: "info", source: "ack", message: `收到 playback_completed (turn=${turnId})` });
        break;
      }
      case "input_text":
        if (typeof cmd.text === "string" && cmd.text.trim()) {
          this.handleTextInput(cmd.text.trim());
        }
        break;
    }
  }

  onBrowserClose(): void {
    this.markClosed("browser_closed");
  }

  // ============ Fun-ASR 事件 ============

  private onAsrEvent(e: FunAsrEvent): void {
    switch (e.kind) {
      case "task_started":
        this.asrReady = true;
        this.emit({ type: "log", level: "info", source: "asr", message: `task-started (model=${this.config.asrModel})` });
        this.maybeActivateSession();
        break;

      case "task_failed":
        this.emit({ type: "error", code: "asr_task_failed", message: e.message });
        this.markClosed("asr_task_failed");
        break;

      case "task_finished":
        this.markClosed("asr_task_finished");
        break;

      case "sentence": {
        const s = e.sentence;
        this.emit({
          type: "user_transcript",
          text: s.text,
          final: s.definite,
          sentenceId: s.sentenceId,
        });
        if (s.definite && s.text.trim()) {
          this.emit({ type: "log", level: "info", source: "asr", message: `✅ sentence_end（连续静音 ${this.asrDiag.curSilentMs()}ms）: "${s.text}"` });
          this.startAgentTurn({ userText: s.text, source: "voice" });
        } else if (s.definite) {
          this.emit({ type: "log", level: "info", source: "asr", message: `sentence_end（空句，忽略）` });
        } else {
          this.emit({ type: "log", level: "info", source: "asr", message: `中间结果 #${s.sentenceId}: "${s.text}"` });
        }
        break;
      }

      case "raw":
        this.emit({ type: "log", level: "info", source: "asr", message: `raw event: ${e.event}`, raw: e.payload });
        break;
    }
  }

  /** 等待 ASR、VoiceAgent 与浏览器 client_ready 三方全部就绪后再激活会话并开场。 */
  private maybeActivateSession(): void {
    if (this.closed || this.openingStarted) return;
    if (!this.asrReady || !this.agentReady || !this.clientReady) return;
    this.openingStarted = true;
    this.setState("active");
    this.emit({ type: "ready", sessionId: this.id });
    void this.startAgentTurn({ userText: null, source: "opening" });
  }

  // ============ Agent Turn ============

  /** 启动一轮新的 agent 回复。会自动终止并保守提交上一轮已播放内容。 */
  private async startAgentTurn(input: { userText: string | null; source: "voice" | "text" | "opening" }): Promise<void> {
    const previousTurn = this.turnId;
    const previousHadAudio = this.audioStartedForTurn;
    if (!this.turnCommitted) this.commitInterruptedTurn(previousTurn);
    this.cancelCurrentTurn("superseded");
    if (previousHadAudio) {
      this.emit({ type: "assistant_audio_stopped", turnId: previousTurn, reason: "interrupted" });
    }

    const myTurn = ++this.turnId;
    this.generatedTextForTurn = "";
    this.pendingAssistantText = null;
    this.turnCommitted = false;
    this.audioStartedForTurn = false;
    this.pruneAudioSegments(myTurn);

    this.emit({ type: "assistant_transcript", text: "", final: false });

    if (!this.agent) {
      this.turnCommitted = true;
      this.emit({ type: "log", level: "error", source: "agent", message: "VoiceAgent 未就绪" });
      this.emit({ type: "assistant_transcript", text: "（VoiceAgent 未就绪）", final: true });
      return;
    }

    const controller = new AbortController();
    const ttsAbort = new AbortController();
    const ttsInput = new AsyncTextQueue();
    this.agentController = controller;
    this.ttsController = ttsAbort;
    this.ttsInput = ttsInput;

    const segmenter = new SentenceSegmenter();
    const ttsTask = this.runTtsTurn(ttsInput, myTurn, ttsAbort.signal);
    const agent = this.agent;

    try {
      await agent.runTurn({
        userText: input.userText,
        signal: controller.signal,
        onText: (delta) => {
          if (myTurn !== this.turnId) return;
          this.generatedTextForTurn += delta;
          this.emit({ type: "assistant_transcript", text: this.generatedTextForTurn, final: false });
          for (const segment of segmenter.push(delta)) ttsInput.push(segment);
        },
      });

      const rest = segmenter.flush();
      if (rest) ttsInput.push(rest);
      ttsInput.close();
      const ttsSucceeded = await ttsTask;

      if (myTurn !== this.turnId) return;
      const generated = this.generatedTextForTurn;
      this.emit({ type: "assistant_transcript", text: generated, final: true });

      if (this.audioStartedForTurn) {
        this.pendingAssistantText = { turnId: myTurn, text: generated, deliveredOnly: !ttsSucceeded };
        this.emit({ type: "assistant_audio_stopped", turnId: myTurn, reason: "completed" });
        this.audioStartedForTurn = false;
      } else {
        this.turnCommitted = true;
      }
    } catch (err) {
      ttsInput.close();
      ttsAbort.abort();
      if (myTurn !== this.turnId) return;
      if (controller.signal.aborted) {
        this.emit({ type: "log", level: "info", source: "agent", message: "生成被中断" });
      } else {
        const message = err instanceof Error ? err.message : String(err);
        this.emit({ type: "log", level: "error", source: "agent", message: `生成失败: ${message}` });
        this.emit({ type: "assistant_transcript", text: this.generatedTextForTurn || "（生成失败）", final: true });
      }
    } finally {
      if (myTurn === this.turnId) {
        this.agentController = null;
        this.ttsController = null;
        this.ttsInput = null;
      }
    }
  }

  /** 取消当前 agent turn 和 turn-scoped TTS。 */
  private cancelCurrentTurn(_reason: "superseded" | "barge_in"): void {
    this.agentController?.abort();
    this.agentController = null;
    this.ttsInput?.close();
    this.ttsInput = null;
    this.ttsController?.abort();
    this.ttsController = null;
    this.audioStartedForTurn = false;
  }

  // ============ Barge-in ============

  private handleBargeIn(): void {
    const interruptedTurn = this.turnId;
    const hadAudio = this.audioStartedForTurn;
    this.commitInterruptedTurn(interruptedTurn);
    this.cancelCurrentTurn("barge_in");
    this.emit({ type: "barge_in_ack", turnId: interruptedTurn });
    this.emit({ type: "log", level: "info", source: "barge-in", message: `浏览器打断，中断 agent + TTS (turn=${interruptedTurn})` });
    if (hadAudio) {
      this.emit({ type: "assistant_audio_stopped", turnId: interruptedTurn, reason: "interrupted" });
    }
    // 无 micMuted：麦克风一直开着，AEC 已消除 AI 回声，无需任何"开麦"动作。
  }

  // ============ Text Input ============

  private handleTextInput(text: string): void {
    this.emit({ type: "user_transcript", text, final: true });
    this.emit({ type: "log", level: "info", source: "text", message: `文字输入: "${text}"` });
    void this.startAgentTurn({ userText: text, source: "text" });
  }

  // ============ Turn-scoped streaming TTS ============

  private async runTtsTurn(input: AsyncIterable<string>, turnId: number, signal: AbortSignal): Promise<boolean> {
    if (!this.tts.configured) return true;
    try {
      for await (const event of this.tts.streamSegments(input, signal)) {
        if (signal.aborted || turnId !== this.turnId) return false;
        if (event.kind === "segment_end") {
          const segmentId = ++this.nextAudioSegmentId;
          this.audioSegments.set(segmentId, { turnId, text: event.text, delivered: false });
          this.emit({ type: "assistant_audio_segment_end", turnId, segmentId, text: event.text });
          continue;
        }

        await this.waitForBufferDrain(turnId, signal);
        if (signal.aborted || turnId !== this.turnId) return false;
        if (!this.audioStartedForTurn) {
          this.audioStartedForTurn = true;
          this.emit({ type: "assistant_audio_started", turnId });
        }
        this.sendBinary(event.pcm);
        this.browserBufferMs += event.pcm.length / 48; // 24kHz PCM16 mono = 48 bytes/ms
      }
      return true;
    } catch (err) {
      if (!signal.aborted) {
        const message = err instanceof Error ? err.message : String(err);
        this.emit({ type: "log", level: "error", source: "tts", message: `TTS 失败: ${message}` });
      }
      return false;
    }
  }

  /** 流控：越过高水位进入等待，持续等到低水位以下再恢复。 */
  private async waitForBufferDrain(turnId: number, signal: AbortSignal): Promise<void> {
    if (this.browserBufferMs <= this.bufferHighMs) return;
    while (this.browserBufferMs > this.bufferLowMs && turnId === this.turnId && !signal.aborted) {
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
    }
  }

  private deliveredText(turnId: number): string {
    return [...this.audioSegments.entries()]
      .filter(([, segment]) => segment.turnId === turnId && segment.delivered)
      .sort(([a], [b]) => a - b)
      .map(([, segment]) => segment.text)
      .join("")
      .trim();
  }

  private commitInterruptedTurn(turnId: number): void {
    if (this.turnCommitted || turnId <= 0) return;
    const delivered = this.deliveredText(turnId);
    if (delivered) this.emit({ type: "log", level: "info", source: "agent", message: `轮次 ${turnId} 被打断，已播放：${delivered.slice(0, 40)}…` });
    this.pendingAssistantText = null;
    this.turnCommitted = true;
  }

  private commitCompletedTurn(turnId: number): void {
    if (this.turnCommitted || this.pendingAssistantText?.turnId !== turnId) return;
    this.pendingAssistantText = null;
    this.turnCommitted = true;
  }

  private pruneAudioSegments(currentTurn: number): void {
    for (const [id, segment] of this.audioSegments) {
      if (segment.turnId < currentTurn - 1) this.audioSegments.delete(id);
    }
  }

  // ============ Lifecycle ============

  private setState(s: VoiceSessionState): void {
    this.state = s;
    this.emit({ type: "status", state: s });
  }

  private markClosed(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelCurrentTurn("superseded");
    const agent = this.agent;
    this.agent = null;
    try {
      agent?.dispose();
    } catch (err) {
      console.error(`[voice-session] ${this.id} agent.dispose() failed:`, err);
    }
    this.setState("closed");
    this.emit({ type: "ended", reason });
    void this.asr?.close().catch(() => this.asr?.terminate());
    setTimeout(() => {
      try { this.socket.close(); } catch { /* noop */ }
    }, 100).unref();
  }

  private emit(event: VoiceSessionEvent): void {
    if (this.socket.readyState !== this.socket.OPEN) return;
    this.socket.send(JSON.stringify({ ...event, ts: Date.now() }));
  }

  private sendBinary(buf: Buffer): void {
    if (this.socket.readyState !== this.socket.OPEN) return;
    this.socket.send(buf);
  }

  get isActive(): boolean {
    return !this.closed;
  }
}
