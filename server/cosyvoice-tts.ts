/**
 * CosyVoice duplex 流式 TTS Adapter。
 *
 * 一轮 AI 回复只建立一个 WebSocket：
 * run-task → 多次 continue-task → finish-task。
 * 服务端返回 binary PCM，并通过 sentence-end 事件标记可确认播放的文本边界。
 */

import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { TtsStreamEvent } from "./tts-types.js";

const COSYVOICE_ENDPOINT = "wss://dashscope.aliyuncs.com/api-ws/v1/inference/";

export interface CosyVoiceOptions {
  apiKey: string;
  model: string;
  voice: string;
  format?: string;
  sampleRate?: number;
  instruction?: string;
}

export class CosyVoiceTtsClient {
  private readonly opts: Required<Pick<CosyVoiceOptions, "apiKey" | "model" | "voice" | "format" | "sampleRate">>
    & { instruction?: string };

  constructor(opts: CosyVoiceOptions) {
    this.opts = { format: "pcm", sampleRate: 24000, ...opts };
  }

  get configured(): boolean {
    return Boolean(this.opts.apiKey);
  }

  /** 兼容单段调用。 */
  async *stream(text: string, signal?: AbortSignal): AsyncGenerator<Buffer> {
    async function* one(): AsyncGenerator<string> { if (text.trim()) yield text; }
    for await (const event of this.streamSegments(one(), signal)) {
      if (event.kind === "audio") yield event.pcm;
    }
  }

  /** 一轮回复共享一个 CosyVoice duplex WebSocket。 */
  async *streamSegments(segments: AsyncIterable<string>, signal?: AbortSignal): AsyncGenerator<TtsStreamEvent> {
    if (!this.opts.apiKey) throw new Error("DASHSCOPE_API_KEY 未配置（CosyVoice）");
    if (signal?.aborted) return;

    const taskId = randomUUID();
    const ws = new WebSocket(COSYVOICE_ENDPOINT, {
      headers: { Authorization: `bearer ${this.opts.apiKey}` },
    });

    const outputQueue: TtsStreamEvent[] = [];
    let wakeOutput: (() => void) | null = null;
    let finished = false;
    let failed: Error | null = null;
    let startedSettled = false;
    let resolveStarted!: () => void;
    let rejectStarted!: (error: Error) => void;
    const started = new Promise<void>((resolve, reject) => {
      resolveStarted = resolve;
      rejectStarted = reject;
    });

    const wake = () => {
      const wakeNow = wakeOutput;
      wakeOutput = null;
      wakeNow?.();
    };
    const push = (event: TtsStreamEvent) => {
      outputQueue.push(event);
      wake();
    };
    const fail = (error: Error) => {
      if (finished) return;
      failed = error;
      finished = true;
      if (!startedSettled) {
        startedSettled = true;
        rejectStarted(error);
      }
      wake();
    };

    const onAbort = () => {
      // 只标记 + 唤醒，不在这里 close。
      // close 一个 CONNECTING 状态的 ws 会异步 emit 'error'，若 cleanup 已 removeAllListeners 会坠进程。
      // 统一交给 cleanup 里的 safeClose 处理。
      fail(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    ws.on("open", () => {
      const parameters: Record<string, unknown> = {
        text_type: "PlainText",
        voice: this.opts.voice,
        format: this.opts.format,
        sample_rate: this.opts.sampleRate,
        volume: 50,
        rate: 1.0,
        pitch: 1.0,
      };
      if (this.opts.instruction) parameters.instruction = this.opts.instruction;
      ws.send(JSON.stringify({
        header: { action: "run-task", task_id: taskId, streaming: "duplex" },
        payload: {
          task_group: "audio",
          task: "tts",
          function: "SpeechSynthesizer",
          model: this.opts.model,
          parameters,
          input: {},
        },
      }));
    });

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        push({ kind: "audio", pcm: Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer) });
        return;
      }

      let event: any;
      try { event = JSON.parse(data.toString()); } catch { return; }
      const action = event?.header?.event;
      if (action === "task-started" && !startedSettled) {
        startedSettled = true;
        resolveStarted();
        return;
      }
      if (action === "result-generated") {
        const output = event?.payload?.output;
        if (output?.type === "sentence-end" && typeof output.original_text === "string") {
          push({ kind: "segment_end", text: output.original_text });
        }
        return;
      }
      if (action === "task-finished") {
        finished = true;
        wake();
        return;
      }
      if (action === "task-failed") {
        fail(new Error(event?.header?.error_message || event?.header?.error_code || "CosyVoice task failed"));
      }
    });

    ws.on("error", (error) => fail(error));
    ws.on("close", () => {
      if (!finished) fail(new Error("CosyVoice WebSocket 提前关闭"));
      else wake();
    });

    // 文本发送与音频接收并行：LLM 每产生一个可朗读片段就追加到同一任务。
    const sender = (async () => {
      await started;
      for await (const text of segments) {
        if (signal?.aborted || finished) return;
        if (!text.trim()) continue;
        ws.send(JSON.stringify({
          header: { action: "continue-task", task_id: taskId, streaming: "duplex" },
          payload: { input: { text } },
        }));
      }
      if (!signal?.aborted && !finished && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          header: { action: "finish-task", task_id: taskId, streaming: "duplex" },
          payload: { input: {} },
        }));
      }
    })().catch((error) => fail(error instanceof Error ? error : new Error(String(error))));

    try {
      while (!finished || outputQueue.length > 0) {
        if (outputQueue.length > 0) {
          yield outputQueue.shift()!;
          continue;
        }
        if (finished) break;
        await new Promise<void>((resolve) => { wakeOutput = resolve; });
      }
      await sender;
      if (failed && !signal?.aborted) throw failed;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      // removeAllListeners 后重挂一个 error noop，再 close：
      // 避免在 CONNECTING 状态 close 时异步 emit 'error' 落在空监听器上坠进程。
      try { ws.removeAllListeners(); } catch { /* noop */ }
      ws.on("error", () => { /* 吞掉关闭期的 error */ });
      try { ws.close(); } catch { /* noop */ }
    }
  }
}
