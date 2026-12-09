/**
 * fun-asr.ts — 阿里云 Fun-ASR Realtime WebSocket Adapter。
 *
 * 协议参考：
 *   https://help.aliyun.com/zh/model-studio/fun-asr-realtime-websocket-api
 *   https://help.aliyun.com/zh/model-studio/fun-asr-client-events
 *   https://help.aliyun.com/zh/model-studio/fun-asr-server-events
 *
 * 数据路径：
 *   VoxKit Server ──WS──►  wss://dashscope.aliyuncs.com/api-ws/v1/inference/
 *
 *   1. run-task 启动持续识别（duplex 流式，关闭 multi_threshold_mode_enabled 避免连续讲话被强制切碎）
 *   2. 等待 task-started
 *   3. 持续发送二进制 PCM16LE 16kHz 帧（每帧约 40ms = 1280 字节）
 *   4. 接收 result-generated：
 *        - heartbeat / 空文本直接静默过滤，不干扰上层 EOT 计时器
 *        - sentence_end = false → 临时字幕（展示 + 冻结 EOT 倒计时）
 *        - sentence_end = true  → 最终分句（交由自适应 EOT 控制器聚合后提交）
 *   5. 关闭时发 finish-task，等 task-finished。
 */

import { randomUUID } from "node:crypto";
import WebSocket from "ws";

const DEFAULT_FUN_ASR_ENDPOINT = "wss://dashscope.aliyuncs.com/api-ws/v1/inference/";

export interface FunAsrSentence {
  sentenceId: number;
  text: string;
  definite: boolean; // true = sentence_end（最终分句）
  beginTime?: number;
  endTime?: number;
}

export type FunAsrEvent =
  | { kind: "task_started"; taskId: string }
  | { kind: "task_failed"; message: string; code?: string }
  | { kind: "task_finished"; taskId: string }
  | { kind: "sentence"; sentence: FunAsrSentence }
  | { kind: "raw"; event: string; payload: unknown };

export interface FunAsrOptions {
  apiKey: string;
  endpoint?: string;
  model: string;
  sampleRate: number;
  languageHints: string[];
  maxSentenceSilenceMs: number;
  speechNoiseThreshold?: number; // [-1,1]，越高越多声音被判为噪声
  onEvent: (event: FunAsrEvent) => void;
  onClose: (code: number, reason: string) => void;
  onError: (error: Error) => void;
}

export class FunAsrClient {
  private ws: WebSocket | null = null;
  private readonly taskId = randomUUID();
  private readonly opts: FunAsrOptions;
  private finished = false;

  constructor(opts: FunAsrOptions) {
    this.opts = opts;
  }

  async connect(): Promise<void> {
    if (!this.opts.apiKey) throw new Error("DASHSCOPE_API_KEY 未配置");
    const ws = new WebSocket(this.opts.endpoint || DEFAULT_FUN_ASR_ENDPOINT, {
      headers: {
        Authorization: `bearer ${this.opts.apiKey}`,
        "X-DashScope-DataInspection": "enable",
      },
      handshakeTimeout: 10_000,
    });
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", (err: Error) => reject(err));
    });

    ws.on("message", (data, isBinary) => this.handleMessage(data, isBinary));
    ws.on("close", (code, reasonBuf) => {
      if (!this.finished) {
        this.opts.onClose(code, reasonBuf?.toString?.() ?? "");
      }
    });
    ws.on("error", (err) => this.opts.onError(err));

    this.sendRunTask();
  }

  private sendRunTask(): void {
    this.sendJson({
      header: {
        action: "run-task",
        task_id: this.taskId,
        streaming: "duplex",
      },
      payload: {
        task_group: "audio",
        task: "asr",
        function: "recognition",
        model: this.opts.model,
        parameters: {
          format: "pcm",
          sample_rate: this.opts.sampleRate,
          language_hints: this.opts.languageHints,
          semantic_punctuation_enabled: false,
          punctuation_prediction_enabled: true,
          max_sentence_silence: this.opts.maxSentenceSilenceMs,
          multi_threshold_mode_enabled: false,
          heartbeat: true,
          ...(this.opts.speechNoiseThreshold !== undefined
            ? { speech_noise_threshold: this.opts.speechNoiseThreshold }
            : {}),
        },
        input: {},
      },
    });
  }

  /** 上行一帧 PCM16LE 二进制音频。 */
  sendAudio(pcm: Buffer): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(pcm);
  }

  async close(): Promise<void> {
    if (!this.ws) return;
    const ws = this.ws;
    if (ws.readyState === WebSocket.OPEN) {
      this.finished = true;
      try {
        this.sendJson({
          header: { action: "finish-task", task_id: this.taskId, streaming: "duplex" },
          payload: { input: {} },
        });
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => resolve(), 2000);
          ws.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      } catch {
        /* fallthrough */
      }
    }
    try { ws.close(); } catch { /* noop */ }
  }

  terminate(): void {
    this.finished = true;
    try { this.ws?.terminate(); } catch { /* noop */ }
  }

  private sendJson(obj: unknown): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(obj));
  }

  private handleMessage(data: WebSocket.RawData, isBinary: boolean): void {
    if (isBinary) return;
    let event: any;
    try {
      event = JSON.parse(data.toString());
    } catch {
      return;
    }
    const header = event?.header ?? {};
    const payload = event?.payload ?? {};
    const action: string = header.event ?? header.action ?? "";

    switch (action) {
      case "task-started":
        this.opts.onEvent({ kind: "task_started", taskId: header.task_id ?? this.taskId });
        return;

      case "task-failed":
        this.opts.onEvent({
          kind: "task_failed",
          code: payload?.error?.code ?? header?.error_code,
          message: payload?.error?.message ?? header?.error_message ?? "fun-asr task failed",
        });
        // 透传原始 payload 方便调试
        this.opts.onEvent({ kind: "raw", event: "task-failed-raw", payload: event });
        return;

      case "task-finished":
        this.opts.onEvent({ kind: "task_finished", taskId: header.task_id ?? this.taskId });
        return;

      case "result-generated": {
        // 先过滤 heartbeat 包，避免空句子干扰 EOT 计时器
        if (
          payload?.output?.heartbeat ||
          payload?.heartbeat ||
          event?.heartbeat ||
          payload?.output?.sentence?.heartbeat ||
          payload?.result?.sentence?.heartbeat
        ) {
          return;
        }
        // Fun-ASR sentence 路径：文档常见 payload.output.sentence；个别快照返回 payload.result.sentence
        const sentence = payload?.output?.sentence ?? payload?.result?.sentence;
        if (sentence) {
          const text = String(sentence.text ?? "");
          if (!text.trim()) return;
          // 官方字段名是 sentence_end（不是 definite / is_sentence_end）
          const isEnd = Boolean(sentence.sentence_end ?? sentence.definite ?? sentence.is_sentence_end ?? false);
          this.opts.onEvent({
            kind: "sentence",
            sentence: {
              sentenceId: Number(sentence.sentence_id ?? 0),
              text,
              definite: isEnd,
              beginTime: sentence.begin_time,
              endTime: sentence.end_time,
            },
          });
          return;
        }
        this.opts.onEvent({ kind: "raw", event: "result-generated", payload: event });
        return;
      }

      default:
        this.opts.onEvent({ kind: "raw", event: action || "unknown", payload: event });
    }
  }
}
