/**
 * voice-session.ts — VoxKit 全双工语音会话编排器。
 *
 * 核心特性：
 *   - **麦克风常开 + 抗噪近场门限**：浏览器侧 WebRTC loopback AEC 消除外放回声，
 *     安静模式直通、抗噪模式经近场动态 RMS 门限过滤远场广播与环境人声。
 *   - **Hybrid EOT（自适应中文话轮判定）**：解耦 Fun-ASR 650ms 流式分句与话轮提交，
 *     结合标点/延续词/长发言动量、浏览器起声信号（user_speech_activity）与按住长发言（eot_hold），
 *     消除长句中途思考停顿导致的误抢答。
 *   - **思考期 & 早期播报软回滚 + 零损耗拼接**：在尚未播报或刚开播 <1.2s 时用户继续补充，
 *     静默回滚并把前段与续说无缝拼接为一轮完整发言；配合事务式历史（commitTurn）保证上下文零污染。
 *   - **turn-scoped 编排 + 流控 + 双向保活**：独立 Agent/TTS AbortController、turnId 过期保护、
 *     浏览器播放水位滞回节流、Fun-ASR 静音保活帧与 20s 双向 WebSocket ping/pong 保活。
 *
 * Browser ↔ Server 协议（单 WS）：
 *   收到 binary  = 上行 PCM16 16kHz  → 转发 Fun-ASR
 *   收到 text    = JSON 命令：
 *                    { type: "client_ready", micProfile? }             ← 浏览器音频/WebRTC 链路就绪
 *                    { type: "mic_profile", profile }                  ← 切换 quiet | noisy
 *                    { type: "user_speech_started" }                   ← 浏览器打断
 *                    { type: "user_speech_activity", active }          ← 本地起声信号（冻结 EOT / 思考期软回滚）
 *                    { type: "eot_hold", active }                      ← 按住长发言开关
 *                    { type: "input_text", text }                      ← 文字输入
 *                    { type: "buffer_level", ms }                      ← 浏览器播放队列深度（流控）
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
import {
  evaluateChineseEot,
  isStandaloneFiller,
  joinUtteranceSegments,
  type EotConfig,
} from "./eot.js";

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

  curSilentMs(): number {
    return Math.round(this.curSilentMsAcc);
  }

  maybeReport(now: number): string | null {
    if (this.frames === 0) return null;
    if (now - this.lastReportAt < 2000) return null;
    const silentPct = this.frames > 0 ? ((this.silentFrames / this.frames) * 100).toFixed(0) : "0";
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

export type MicProfile = "quiet" | "noisy";
export type EotStatusState = "waiting" | "holding" | "committed";

export type VoiceSessionEvent =
  | { type: "ready"; sessionId: string; micProfile: MicProfile }
  | { type: "pong" }
  | { type: "status"; state: VoiceSessionState }
  | { type: "user_transcript"; text: string; final: boolean; sentenceId?: number }
  | { type: "eot_status"; state: EotStatusState; text: string; waitMs: number }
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

interface PendingAssistantTurn {
  turnId: number;
  userText: string | null;
  text: string;
  deliveredOnly: boolean;
}

export interface VoiceSessionOptions {
  micProfile?: MicProfile;
  onClosed?: () => void;
}

export class VoiceSession {
  readonly id = randomUUID();
  readonly createdAt = Date.now();

  private readonly socket: WebSocket;
  private readonly config: VoxKitConfig;
  private readonly onClosedCallback?: () => void;

  private state: VoiceSessionState = "connecting";
  private closed = false;
  private micProfile: MicProfile;

  private asr: FunAsrClient | null = null;
  private agent: VoiceAgent | null = null;
  private tts: StreamingTtsClient;

  // —— 启动握手状态（避免开场音频在浏览器 AudioContext/WebRTC 就绪前发出） ——
  private asrReady = false;
  private agentReady = false;
  private clientReady = false;
  private openingStarted = false;

  // —— 当前 agent/TTS turn 与事务式历史状态 ——
  private turnId = 0;
  private activeTurnUserText: string | null = null;
  private turnInFlight = false;
  private agentController: AbortController | null = null;
  private ttsController: AbortController | null = null;
  private ttsInput: AsyncTextQueue | null = null;
  private audioStartedForTurn = false;
  private audioStartedAt = 0;
  private deliveredSegmentsCount = 0;

  // —— 实际播放文本跟踪 ——
  private generatedTextForTurn = "";
  private pendingAssistantText: PendingAssistantTurn | null = null;
  private turnCommitted = true;
  private nextAudioSegmentId = 0;
  private audioSegments = new Map<number, AudioSegment>();

  // —— 自适应中文 EOT 与零损耗拼接状态 ——
  private readonly eotConfig: EotConfig;
  private pendingSegments: string[] = [];
  private currentPartialText = "";
  private eotTimer: ReturnType<typeof setTimeout> | null = null;
  private eotReleaseFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private eotHolding = false;
  private pendingReleaseCommit = false;
  private earlyRollbackStash: { userText: string; expiresAt: number } | null = null;

  private static readonly SILENT_FRAME_40MS = Buffer.alloc(1280);

  private closeReason = "unknown";
  // ASR 输入诊断（按实际帧长统计；AEC 残余/噪声调试用）
  private asrDiag: AsrInputDiagnostics;
  // 浏览器播放队列深度（ms），由浏览器周期上报；服务端据此节流 TTS PCM
  private browserBufferMs = 0;
  private lastBufferUpdateAt = Date.now();
  private lastAudioForwardedAt = 0;
  private readonly bufferHighMs: number;
  private readonly bufferLowMs: number;
  private lifetimeTimer: ReturnType<typeof setTimeout> | null = null;
  private asrKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private wsKeepaliveTimer: ReturnType<typeof setInterval> | null = null;

  get lastCloseReason(): string {
    return this.closeReason;
  }

  constructor(
    socket: WebSocket,
    config: VoxKitConfig,
    opts: VoiceSessionOptions = {},
  ) {
    this.socket = socket;
    this.config = config;
    this.micProfile = opts.micProfile === "noisy" ? "noisy" : "quiet";
    this.onClosedCallback = opts.onClosed;
    this.asrDiag = new AsrInputDiagnostics(config.asrSampleRate, 0.02);
    this.bufferHighMs = config.bufferHighMs;
    this.bufferLowMs = config.bufferLowMs;
    this.eotConfig = {
      completeMs: config.eotCompleteMs,
      mediumMs: config.eotMediumMs,
      incompleteMs: config.eotIncompleteMs,
      monologueBoostMs: config.eotMonologueBoostMs,
      maxWaitMs: config.eotMaxWaitMs,
    };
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

    const speechNoiseThreshold =
      this.micProfile === "noisy"
        ? this.config.asrNoisySpeechNoiseThreshold
        : this.config.asrSpeechNoiseThreshold;

    this.asr = new FunAsrClient({
      apiKey: this.config.dashscopeApiKey,
      model: this.config.asrModel,
      sampleRate: this.config.asrSampleRate,
      languageHints: this.config.asrLanguageHints,
      maxSentenceSilenceMs: this.config.asrMaxSentenceSilenceMs,
      speechNoiseThreshold,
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
      this.lastAudioForwardedAt = Date.now();
      this.emit({ type: "log", level: "info", source: "asr", message: `WebSocket 已连接 (micProfile=${this.micProfile}, noise=${speechNoiseThreshold})，等待 task-started` });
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

    // 防止硬件静音 / 仅文字输入 / 标签页节流导致 >23s 无音频而触发 Fun-ASR 空闲超时
    this.asrKeepaliveTimer = setInterval(() => {
      if (this.closed || !this.asrReady) return;
      const now = Date.now();
      if (now - this.lastAudioForwardedAt >= 8000) {
        this.asr?.sendAudio(VoiceSession.SILENT_FRAME_40MS);
        this.lastAudioForwardedAt = now;
      }
    }, 5000);
    this.asrKeepaliveTimer.unref();

    // 20s 标准 WebSocket ping 保活，防止移动网络 / 反向代理静默断连
    this.wsKeepaliveTimer = setInterval(() => {
      if (this.closed) return;
      if (this.socket.readyState === this.socket.OPEN && typeof this.socket.ping === "function") {
        try {
          this.socket.ping();
        } catch {
          /* noop */
        }
      }
    }, 20_000);
    this.wsKeepaliveTimer.unref();

    const maxMinutes = Math.max(1, Math.round(this.config.sessionMaxMs / 60_000));
    this.lifetimeTimer = setTimeout(() => {
      if (!this.closed) {
        this.emit({
          type: "error",
          code: "session_timeout",
          message: `本次语音会话已达 ${maxMinutes} 分钟时长上限，重新点击圆圈即可开启新一轮对话。`,
        });
        this.markClosed("max_lifetime");
      }
    }, this.config.sessionMaxMs);
    this.lifetimeTimer.unref();
  }

  // ============ Browser → Server ============

  onBrowserMessage(data: Buffer | ArrayBuffer, isBinary: boolean): void {
    if (this.closed) return;
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      this.lastAudioForwardedAt = Date.now();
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
        this.emit({ type: "pong" });
        break;
      case "client_ready":
        if (cmd.micProfile === "noisy" || cmd.micProfile === "quiet") {
          this.micProfile = cmd.micProfile;
        }
        if (!this.clientReady) {
          this.clientReady = true;
          this.emit({ type: "log", level: "info", source: "session", message: `客户端音频与 WebRTC 链路就绪 (client_ready, micProfile=${this.micProfile})` });
          this.maybeActivateSession();
        }
        break;
      case "stop":
        this.markClosed("user_stop");
        break;
      case "mic_profile":
        if (cmd.profile === "noisy" || cmd.profile === "quiet") {
          this.micProfile = cmd.profile;
          this.emit({ type: "log", level: "info", source: "session", message: `切换麦克风模式: ${this.micProfile}` });
        }
        break;
      case "user_speech_started":
        this.handleBargeIn();
        break;
      case "user_speech_activity":
        if (cmd.active) {
          this.handleSpeechActivity();
        }
        break;
      case "eot_hold":
        this.handleEotHold(Boolean(cmd.active));
        break;
      case "buffer_level":
        this.browserBufferMs = Math.max(0, Number(cmd.ms) || 0);
        this.lastBufferUpdateAt = Date.now();
        break;
      case "playback_progress": {
        const turnId = Number(cmd.turnId);
        const segmentId = Number(cmd.segmentId);
        const segment = this.audioSegments.get(segmentId);
        if (segment && segment.turnId === turnId && turnId === this.turnId) {
          if (!segment.delivered) {
            segment.delivered = true;
            this.deliveredSegmentsCount += 1;
          }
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

  forceClose(reason: string): void {
    this.markClosed(reason);
  }

  // ============ Fun-ASR 事件 + Hybrid EOT 聚合 ============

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
        const rawText = s.text.trim();
        if (!rawText) return;

        if (!s.definite) {
          // 非最终流式字幕：立即冻结 EOT 计时器，并在 thinking 阶段无缝软回滚
          this.currentPartialText = rawText;
          this.clearEotTimer();

          if (this.turnInFlight && !this.audioStartedForTurn && rawText.length >= 2) {
            this.softRollbackThinkingTurn();
          }
          if (!isStandaloneFiller(rawText)) {
            this.consumeEarlyRollbackStashIfValid();
          }

          const preview = joinUtteranceSegments([...this.pendingSegments, rawText]);
          this.emit({
            type: "user_transcript",
            text: preview,
            final: false,
            sentenceId: s.sentenceId,
          });
          if (this.eotHolding) {
            this.emit({ type: "eot_status", state: "holding", text: preview, waitMs: 0 });
          }
          return;
        }

        // Fun-ASR 最终分句（~750ms 静音）→ 交给自适应 EOT 控制器聚合
        this.currentPartialText = "";

        if (!isStandaloneFiller(rawText)) {
          if (this.turnInFlight && !this.audioStartedForTurn) {
            this.softRollbackThinkingTurn();
          }
          this.consumeEarlyRollbackStashIfValid();
        }

        // 无前序语句时的孤立单字填充词（嗯/啊/呃/哦）直接忽略
        if (this.pendingSegments.length === 0 && isStandaloneFiller(rawText)) {
          this.emit({ type: "log", level: "info", source: "eot", message: `忽略孤立语气词: "${rawText}"` });
          return;
        }

        this.pendingSegments.push(rawText);
        const stitched = joinUtteranceSegments(this.pendingSegments);

        this.emit({
          type: "user_transcript",
          text: stitched,
          final: false,
          sentenceId: s.sentenceId,
        });

        if (this.eotHolding) {
          this.clearEotTimers();
          this.emit({ type: "eot_status", state: "holding", text: stitched, waitMs: 0 });
          return;
        }

        if (this.pendingReleaseCommit) {
          this.pendingReleaseCommit = false;
          this.clearEotTimers();
          const releaseMs = this.config.eotHoldReleaseMs;
          this.emit({ type: "eot_status", state: "waiting", text: stitched, waitMs: releaseMs });
          this.scheduleEotCommit(releaseMs);
          return;
        }

        const decision = evaluateChineseEot(stitched, this.pendingSegments.length, this.eotConfig);
        this.emit({
          type: "log",
          level: "info",
          source: "eot",
          message: `分句 #${this.pendingSegments.length} (${decision.classification}/${decision.reason}, wait=${decision.waitMs}ms): "${stitched}"`,
        });
        this.emit({
          type: "eot_status",
          state: "waiting",
          text: stitched,
          waitMs: decision.waitMs,
        });
        this.scheduleEotCommit(decision.waitMs);
        break;
      }

      case "raw":
        this.emit({ type: "log", level: "info", source: "asr", message: `raw event: ${e.event}`, raw: e.payload });
        break;
    }
  }

  private handleSpeechActivity(): void {
    // 播报阶段由带 AEC 门限的 user_speech_started 处理打断，此处仅处理聆听 / EOT 等待 / 思考阶段
    if (this.audioStartedForTurn) return;

    if (this.turnInFlight && !this.audioStartedForTurn) {
      this.softRollbackThinkingTurn();
    }

    if (this.eotHolding) return;

    if (this.pendingSegments.length > 0) {
      // 立即重置 EOT 倒计时（消除 ~250ms ASR 首字起振延迟），并设安全兜底避免误触发卡死
      this.clearEotTimer();
      const stitched = joinUtteranceSegments(this.pendingSegments);
      const holdMs = Math.max(this.config.eotMaxWaitMs, this.config.eotStitchWindowMs);
      this.emit({ type: "eot_status", state: "waiting", text: stitched, waitMs: holdMs });
      this.scheduleEotCommit(holdMs);
    }
  }

  private handleEotHold(active: boolean): void {
    if (active) {
      this.eotHolding = true;
      this.pendingReleaseCommit = false;
      this.clearEotTimers();

      if (this.audioStartedForTurn) {
        this.handleBargeIn();
      } else if (this.turnInFlight && !this.audioStartedForTurn) {
        this.softRollbackThinkingTurn();
      }
      this.consumeEarlyRollbackStashIfValid();

      const preview = joinUtteranceSegments([
        ...this.pendingSegments,
        ...(this.currentPartialText.trim() ? [this.currentPartialText.trim()] : []),
      ]);
      this.emit({ type: "eot_status", state: "holding", text: preview, waitMs: 0 });
      this.emit({ type: "log", level: "info", source: "eot", message: "按住长发言已开启（暂停 EOT 截断）" });
      return;
    }

    this.eotHolding = false;
    this.clearEotTimers();

    if (this.currentPartialText.trim()) {
      // 用户刚说完就松手：等待 Fun-ASR 尾句落盘（最多 ~1s），收到 definite 立即提交
      this.pendingReleaseCommit = true;
      const preview = joinUtteranceSegments([...this.pendingSegments, this.currentPartialText.trim()]);
      const maxFlushMs = Math.max(950, this.config.asrMaxSentenceSilenceMs + 250);
      this.emit({ type: "eot_status", state: "waiting", text: preview, waitMs: this.config.eotHoldReleaseMs });
      this.eotReleaseFlushTimer = setTimeout(() => {
        this.eotReleaseFlushTimer = null;
        this.pendingReleaseCommit = false;
        this.commitPendingUtterance();
      }, maxFlushMs);
      this.eotReleaseFlushTimer.unref();
      return;
    }

    if (this.pendingSegments.length > 0) {
      const stitched = joinUtteranceSegments(this.pendingSegments);
      this.emit({ type: "eot_status", state: "waiting", text: stitched, waitMs: this.config.eotHoldReleaseMs });
      this.scheduleEotCommit(this.config.eotHoldReleaseMs);
    }
  }

  private scheduleEotCommit(waitMs: number): void {
    this.clearEotTimer();
    this.eotTimer = setTimeout(() => {
      this.eotTimer = null;
      this.commitPendingUtterance();
    }, Math.max(0, waitMs));
    this.eotTimer.unref();
  }

  private clearEotTimer(): void {
    if (this.eotTimer) {
      clearTimeout(this.eotTimer);
      this.eotTimer = null;
    }
  }

  private clearEotTimers(): void {
    this.clearEotTimer();
    if (this.eotReleaseFlushTimer) {
      clearTimeout(this.eotReleaseFlushTimer);
      this.eotReleaseFlushTimer = null;
    }
  }

  private commitPendingUtterance(): void {
    this.clearEotTimers();
    this.pendingReleaseCommit = false;
    if (this.closed || this.eotHolding) return;

    const segments = [...this.pendingSegments];
    if (this.currentPartialText.trim()) {
      segments.push(this.currentPartialText.trim());
    }
    this.pendingSegments = [];
    this.currentPartialText = "";
    this.earlyRollbackStash = null;

    const stitched = joinUtteranceSegments(segments);
    if (!stitched || isStandaloneFiller(stitched)) return;

    this.emit({ type: "log", level: "info", source: "eot", message: `✅ 提交话轮 (${segments.length} 段拼接): "${stitched}"` });
    this.emit({ type: "user_transcript", text: stitched, final: true });
    this.emit({ type: "eot_status", state: "committed", text: stitched, waitMs: 0 });
    void this.startAgentTurn({ userText: stitched, source: "voice" });
  }

  /**
   * 思考阶段软回滚：LLM 正在生成但尚未播放任何 TTS 音频时用户继续说话，
   * 静默中止当前轮次（零历史污染），并将已提交的 Part 1 放回 pendingSegments 前端等待拼接。
   */
  private softRollbackThinkingTurn(): void {
    if (!this.turnInFlight || this.audioStartedForTurn) return;
    const rolledBackUserText = this.activeTurnUserText;
    this.turnCommitted = true;
    this.pendingAssistantText = null;
    this.turnInFlight = false;
    this.activeTurnUserText = null;
    this.cancelCurrentTurn("superseded");
    this.turnId += 1;

    if (rolledBackUserText && rolledBackUserText.trim()) {
      this.pendingSegments.unshift(rolledBackUserText);
      this.emit({ type: "log", level: "info", source: "eot", message: `思考期软回滚并保留前文等待拼接: "${rolledBackUserText}"` });
    }
  }

  private consumeEarlyRollbackStashIfValid(): void {
    if (!this.earlyRollbackStash) return;
    const stash = this.earlyRollbackStash;
    this.earlyRollbackStash = null;
    if (Date.now() <= stash.expiresAt && stash.userText.trim()) {
      this.pendingSegments.unshift(stash.userText);
      this.emit({ type: "log", level: "info", source: "eot", message: `命中早期回滚拼接窗口，合并前文: "${stash.userText}"` });
    }
  }

  /** 等待 ASR、VoiceAgent 与浏览器 client_ready 三方全部就绪后再激活会话并开场。 */
  private maybeActivateSession(): void {
    if (this.closed || this.openingStarted) return;
    if (!this.asrReady || !this.agentReady || !this.clientReady) return;
    this.openingStarted = true;
    this.setState("active");
    this.emit({ type: "ready", sessionId: this.id, micProfile: this.micProfile });
    void this.startAgentTurn({ userText: null, source: "opening" });
  }

  // ============ Agent Turn ============

  /** 启动一轮新的 agent 回复。会自动终止并按事务语义提交上一轮已播内容。 */
  private async startAgentTurn(input: { userText: string | null; source: "voice" | "text" | "opening" }): Promise<void> {
    const previousTurn = this.turnId;
    const previousHadAudio = this.audioStartedForTurn;
    const previousAudioElapsedMs =
      previousHadAudio && this.audioStartedAt > 0 ? Date.now() - this.audioStartedAt : 0;

    if (!this.turnCommitted) {
      const wasEarly = !previousHadAudio || previousAudioElapsedMs < this.config.eotEarlyBargeInMs;
      if (wasEarly) {
        this.pendingAssistantText = null;
        this.turnCommitted = true;
      } else {
        this.commitInterruptedTurn(previousTurn, previousAudioElapsedMs);
      }
    }
    this.cancelCurrentTurn("superseded");
    if (previousHadAudio) {
      this.emit({ type: "assistant_audio_stopped", turnId: previousTurn, reason: "interrupted" });
    }

    const myTurn = ++this.turnId;
    this.activeTurnUserText = input.userText;
    this.turnInFlight = true;
    this.generatedTextForTurn = "";
    this.pendingAssistantText = null;
    this.turnCommitted = false;
    this.audioStartedForTurn = false;
    this.audioStartedAt = 0;
    this.deliveredSegmentsCount = 0;
    this.browserBufferMs = 0;
    this.lastBufferUpdateAt = Date.now();
    this.pruneAudioSegments(myTurn);

    this.emit({ type: "assistant_transcript", text: "", final: false });

    if (!this.agent) {
      this.turnCommitted = true;
      this.turnInFlight = false;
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
          if (myTurn !== this.turnId || controller.signal.aborted) return;
          this.generatedTextForTurn += delta;
          this.emit({ type: "assistant_transcript", text: this.generatedTextForTurn, final: false });
          for (const segment of segmenter.push(delta)) ttsInput.push(segment);
        },
      });

      if (myTurn !== this.turnId || controller.signal.aborted) {
        ttsInput.close();
        ttsAbort.abort();
        return;
      }

      const rest = segmenter.flush();
      if (rest) ttsInput.push(rest);
      ttsInput.close();

      // LLM 生成完成即刻标记字幕 final=true，不必等 TTS 流控排空
      if (myTurn === this.turnId) {
        this.emit({ type: "assistant_transcript", text: this.generatedTextForTurn, final: true });
      }

      const ttsSucceeded = await ttsTask;

      if (myTurn !== this.turnId || controller.signal.aborted) return;
      const generated = this.generatedTextForTurn;

      if (this.audioStartedForTurn) {
        this.pendingAssistantText = {
          turnId: myTurn,
          userText: input.userText,
          text: generated,
          deliveredOnly: !ttsSucceeded,
        };
        this.emit({ type: "assistant_audio_stopped", turnId: myTurn, reason: "completed" });
        this.audioStartedForTurn = false;
      } else {
        if (generated.trim() && !this.turnCommitted) {
          this.agent?.commitTurn?.(input.userText, generated);
        }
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
        this.turnInFlight = false;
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
    const audioElapsedMs =
      hadAudio && this.audioStartedAt > 0 ? Date.now() - this.audioStartedAt : 0;
    const isEarlyInterrupt =
      !hadAudio ||
      audioElapsedMs < this.config.eotEarlyBargeInMs ||
      (this.deliveredSegmentsCount === 0 && audioElapsedMs < this.config.eotEarlyBargeInMs * 1.5);

    this.browserBufferMs = 0;
    this.lastBufferUpdateAt = Date.now();

    if (isEarlyInterrupt && this.activeTurnUserText !== null) {
      // 早期播报软回滚：用户几乎未听到回复即续说，不写入历史并保留 2.5s 拼接窗口
      this.pendingAssistantText = null;
      this.turnCommitted = true;
      this.earlyRollbackStash = {
        userText: this.activeTurnUserText,
        expiresAt: Date.now() + this.config.eotStitchWindowMs,
      };
      this.activeTurnUserText = null;
      this.emit({ type: "log", level: "info", source: "barge-in", message: `早期播报软回滚 (turn=${interruptedTurn}, elapsed=${audioElapsedMs}ms)，保留 ${this.config.eotStitchWindowMs}ms 拼接窗口` });
    } else if (!this.turnCommitted) {
      this.commitInterruptedTurn(interruptedTurn, audioElapsedMs);
    }

    this.turnInFlight = false;
    this.cancelCurrentTurn("barge_in");
    this.turnId += 1;

    this.emit({ type: "barge_in_ack", turnId: interruptedTurn });
    this.emit({ type: "log", level: "info", source: "barge-in", message: `浏览器打断，中断 agent + TTS (turn=${interruptedTurn})` });
    if (hadAudio) {
      this.emit({ type: "assistant_audio_stopped", turnId: interruptedTurn, reason: "interrupted" });
    }
  }

  // ============ Text Input ============

  private handleTextInput(text: string): void {
    this.clearEotTimers();
    this.pendingSegments = [];
    this.currentPartialText = "";
    this.earlyRollbackStash = null;
    this.pendingReleaseCommit = false;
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
          this.audioStartedAt = Date.now();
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

  /** 流控：越过高水位进入等待，持续等到低水位以下再恢复（含无上报衰减与 4s 安全上限）。 */
  private async waitForBufferDrain(turnId: number, signal: AbortSignal): Promise<void> {
    if (this.browserBufferMs <= this.bufferHighMs) return;
    let lastTick = Date.now();
    const startedWaitAt = lastTick;
    while (this.browserBufferMs > this.bufferLowMs && turnId === this.turnId && !signal.aborted) {
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      const now = Date.now();
      const dt = now - lastTick;
      lastTick = now;
      if (now - this.lastBufferUpdateAt > 400) {
        this.browserBufferMs = Math.max(0, this.browserBufferMs - dt);
      }
      if (now - startedWaitAt > 4000) break;
    }
  }

  private getDeliveredTextForTurn(turnId: number): string {
    const parts: string[] = [];
    for (const seg of this.audioSegments.values()) {
      if (seg.turnId === turnId && seg.delivered && seg.text.trim()) {
        parts.push(seg.text.trim());
      }
    }
    return parts.join("");
  }

  private commitInterruptedTurn(turnId: number, audioElapsedMs: number): void {
    if (this.turnCommitted || turnId <= 0) return;
    const userText =
      this.pendingAssistantText?.turnId === turnId
        ? this.pendingAssistantText.userText
        : this.activeTurnUserText;
    let delivered = this.getDeliveredTextForTurn(turnId);
    if (!delivered && audioElapsedMs >= this.config.eotEarlyBargeInMs && this.generatedTextForTurn.trim()) {
      // 兜底：若长句尚未播完首段或无头客户端未上报 playback_progress，按真实播报时长估算已听字数
      const approxChars = Math.max(12, Math.floor(audioElapsedMs / 220));
      delivered = this.generatedTextForTurn.trim().slice(0, approxChars);
    }
    if (delivered.trim()) {
      this.agent?.commitTurn?.(userText, delivered);
      this.emit({ type: "log", level: "info", source: "agent", message: `轮次 ${turnId} 被打断，已提交已播文本：${delivered.slice(0, 40)}…` });
    }
    this.pendingAssistantText = null;
    this.turnCommitted = true;
  }

  private commitCompletedTurn(turnId: number): void {
    if (this.turnCommitted || this.pendingAssistantText?.turnId !== turnId) return;
    const pending = this.pendingAssistantText;
    const committedText = pending.deliveredOnly
      ? this.getDeliveredTextForTurn(turnId) || pending.text
      : pending.text;
    if (committedText.trim()) {
      this.agent?.commitTurn?.(pending.userText, committedText);
    }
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
    this.closeReason = reason;
    this.clearEotTimers();
    this.pendingSegments = [];
    this.currentPartialText = "";
    this.earlyRollbackStash = null;
    this.activeTurnUserText = null;
    this.generatedTextForTurn = "";
    this.pendingAssistantText = null;
    this.audioSegments.clear();
    this.browserBufferMs = 0;
    if (this.lifetimeTimer) {
      clearTimeout(this.lifetimeTimer);
      this.lifetimeTimer = null;
    }
    if (this.asrKeepaliveTimer) {
      clearInterval(this.asrKeepaliveTimer);
      this.asrKeepaliveTimer = null;
    }
    if (this.wsKeepaliveTimer) {
      clearInterval(this.wsKeepaliveTimer);
      this.wsKeepaliveTimer = null;
    }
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
    this.onClosedCallback?.();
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
