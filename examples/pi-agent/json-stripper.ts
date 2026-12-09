/**
 * json-stripper.ts —— 流式从 LLM 输出里剥离纯文本 message。
 *
 * pi message-only 模式要求 agent 输出 `{"message":"..."}` JSON。
 * 但 TTS 要的是纯文本，不能念出 `{"message":"` 或转义符号。
 *
 * 本剥离器是一个流式状态机：喂入 text_delta 增量，吐出纯文本增量。
 *
 * 状态：
 *   PROLOGUE   —— 还在前缀区，累积寻找 `{"..." : "` 的 message 字段开头
 *   IN_MESSAGE —— 已进入 message 字符串，逐字符输出，处理 \" \\ \n 等转义
 *   TAIL       —— 遇到结束引号，丢弃剩余（`" }` 等）
 *
 * 容错：如果累积超过阈值仍没匹配到 message 前缀，判定 agent 没遵守 JSON，
 * 切换到 PASSTHROUGH 模式，把已缓冲 + 后续增量原样输出。
 */

const MAX_PROLOGUE = 80; // 前缀区最大缓存字符数；超过则判定非 JSON 直通

type State = "PROLOGUE" | "IN_MESSAGE" | "TAIL" | "PASSTHROUGH";

export class JsonMessageStripper {
  private state: State = "PROLOGUE";
  private prologue = ""; // 前缀累积
  private escaped = false; // IN_MESSAGE 下一个字符是否是转义

  /** 喂入一段 text_delta，返回应输出的纯文本增量（可能为空字符串）。 */
  feed(chunk: string): string {
    if (this.state === "PASSTHROUGH") return chunk;
    if (this.state === "TAIL") return "";

    let out = "";

    for (const ch of chunk) {
      if (this.state === "PROLOGUE") {
        this.prologue += ch;
        // 尝试匹配 message 字段的值开始位置：
        // 形如 {"message" : "  或  {"text":"
        const m = this.prologue.match(/[{,]\s*"(?:message|text)"\s*:\s*"\s*/);
        if (m) {
          this.state = "IN_MESSAGE";
          // 把匹配末尾之后的内容（如果有）继续当 IN_MESSAGE 处理
          const rest = this.prologue.slice(m[0].length);
          this.prologue = "";
          // rest 里的字符也要走 IN_MESSAGE 逻辑
          for (const c of rest) {
            const o = this.consumeInMessage(c);
            if (o !== null) out += o;
            if (this.state !== "IN_MESSAGE") break;
          }
          continue;
        }
        if (this.prologue.length > MAX_PROLOGUE) {
          // 不是 JSON，直通已缓冲 + 后续
          this.state = "PASSTHROUGH";
          return this.prologue + chunk.slice(chunk.indexOf(ch) + 1);
        }
        continue;
      }

      if (this.state === "IN_MESSAGE") {
        const o = this.consumeInMessage(ch);
        if (o !== null) out += o;
        continue;
      }
    }

    return out;
  }

  /** IN_MESSAGE 状态消费一个字符，返回要输出的字符或 null（表示丢弃/状态切换）。 */
  private consumeInMessage(ch: string): string | null {
    if (this.escaped) {
      this.escaped = false;
      // JSON 字符串转义还原
      switch (ch) {
        case '"': return '"';
        case "\\": return "\\";
        case "/": return "/";
        case "n": return "\n";
        case "t": return "\t";
        case "r": return "\r";
        default: return ch; // 未知转义，原样
      }
    }
    if (ch === "\\") {
      this.escaped = true;
      return null;
    }
    if (ch === '"') {
      // message 字符串结束，进 TAIL（丢弃剩余 `" }`）
      this.state = "TAIL";
      return null;
    }
    return ch;
  }

  reset(): void {
    this.state = "PROLOGUE";
    this.prologue = "";
    this.escaped = false;
  }
}
