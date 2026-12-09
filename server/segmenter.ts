/**
 * segmenter.ts —— 把流式 LLM 文本切成适合 TTS 的片段。
 */

export class SentenceSegmenter {
  private buffer = "";
  private pendingShort = "";
  private static readonly MIN_SEGMENT_CHARS = 10;
  private static readonly MAX_SEGMENT_CHARS = 80;

  push(token: string): string[] {
    this.buffer += token;
    const segments: string[] = [];

    // 优先按自然句尾切分；过短的小句先与下一句合并，避免 TTS 碎片化。
    const sentenceEnd = /[。！？；]/;
    while (true) {
      const match = this.buffer.match(sentenceEnd);
      if (!match || match.index === undefined) break;
      const sentence = this.buffer.slice(0, match.index + 1).trim();
      this.buffer = this.buffer.slice(match.index + 1);
      this.collect(sentence, segments);
    }

    // 长时间没有句尾时，优先在逗号处切；仍过长则强切。
    while (this.buffer.length > SentenceSegmenter.MAX_SEGMENT_CHARS) {
      const searchArea = this.buffer.slice(0, SentenceSegmenter.MAX_SEGMENT_CHARS + 1);
      const comma = Math.max(searchArea.lastIndexOf("，"), searchArea.lastIndexOf(","));
      const cutAt = comma >= SentenceSegmenter.MIN_SEGMENT_CHARS
        ? comma + 1
        : SentenceSegmenter.MAX_SEGMENT_CHARS;
      const part = this.buffer.slice(0, cutAt).trim();
      this.buffer = this.buffer.slice(cutAt);
      this.collect(part, segments, true);
    }

    return segments;
  }

  private collect(text: string, output: string[], force = false): void {
    if (!text) return;
    const combined = `${this.pendingShort}${text}`.trim();
    if (!force && combined.length < SentenceSegmenter.MIN_SEGMENT_CHARS) {
      this.pendingShort = combined;
      return;
    }
    this.pendingShort = "";
    output.push(combined);
  }

  /** 流结束时，吐出短句缓存和残余。 */
  flush(): string | null {
    const rest = `${this.pendingShort}${this.buffer}`.trim();
    this.pendingShort = "";
    this.buffer = "";
    return rest.length > 0 ? rest : null;
  }

  reset(): void {
    this.buffer = "";
    this.pendingShort = "";
  }
}
