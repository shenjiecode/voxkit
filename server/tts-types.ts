/** 统一的流式 TTS 事件。 */
export type TtsStreamEvent =
  | { kind: "audio"; pcm: Buffer }
  | { kind: "segment_end"; text: string };

/**
 * 一轮回复只调用一次 streamSegments。
 * 例如 CosyVoice 可在同一个 duplex WebSocket 中持续接收多段文本并流式返回 PCM。
 */
export interface StreamingTtsClient {
  configured: boolean;
  streamSegments(segments: AsyncIterable<string>, signal?: AbortSignal): AsyncGenerator<TtsStreamEvent>;
}
