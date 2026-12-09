/**
 * eot.ts — 自适应中文话轮结束（End-of-Turn）判定与语句拼接器。
 *
 * 将「流式 ASR 断句（Fun-ASR sentence_end）」与「话轮提交（Turn Commit）」解耦：
 *   - ASR 保持低延迟流式（~650ms 静音出分句），保证字幕实时；
 *   - EOT 控制器根据当前已累积语句的标点、语义完整性、中文延续词/语气词及长发言动量，
 *     动态给出 180ms / 650ms / 1350ms（含 +350ms 动量加成，上限 1900ms）的等待宽限期；
 *   - 任意新语音活动或非最终 ASR 字幕到来时立即重置计时器，零信息损耗拼接完整发言。
 */

export type EotClassification = "complete" | "medium" | "incomplete";

export interface EotConfig {
  completeMs: number;
  mediumMs: number;
  incompleteMs: number;
  monologueBoostMs: number;
  maxWaitMs: number;
}

export interface EotDecision {
  classification: EotClassification;
  waitMs: number;
  reason: string;
}

export const DEFAULT_EOT_CONFIG: EotConfig = {
  completeMs: 180,
  mediumMs: 650,
  incompleteMs: 1350,
  monologueBoostMs: 350,
  maxWaitMs: 1900,
};

/** 仅由单一叹词/犹豫词组成的噪声片段（在无前序语句时丢弃，不触发 LLM）。 */
const STANDALONE_FILLER_RE = /^[嗯呃啊哦唔哎额哈诶]+$/;

/**
 * 强延续词/连词/填充词：即便 Fun-ASR 在 750ms 停顿后自动补了句号「。」，
 * 以这些词结尾的中文片段大概率只是思考停顿，必须长等待。
 */
const STRONG_CONTINUATION_END_RE =
  /(?:就是说|也就是说|换句话说|比如说|我想问一下|我想了解一下|帮我看看|帮我看一下|顺便问一下|一方面|另一方面|不仅如此|除此之外|就是|然后|但是|不过|而且|并且|因为|所以|如果|要是|假如|虽然|尽管|或者|还是|另外|还有|比如|关于|至于|其实|反正|那个|这个|首先|其次|第一|第二|第三|最后|的话|的时候|之后|之前|嗯|呃|啊|哦)$/i;

/**
 * 强悬挂介词/连词/结构助词：几乎不可能作为完整句末出现。
 */
const DANGLING_PREPOSITION_END_RE = /(?:把|被|给|让|对|从|在|向|跟|和|与|地|得)$/;

/**
 * 软悬挂助词：仅在缺少明确句末标点（。？！?!）或以逗号/顿号收尾时视为未讲完，
 * 避免误伤「它是开源的。」「怎么省 token 的？」「效果还挺好的。」等完整句。
 */
const SOFT_DANGLING_PARTICLE_END_RE = /(?:的|了|呢|嘛)$/;

const TERMINAL_STRONG_PUNCT_RE = /[？！?!]$/;
const TERMINAL_PERIOD_RE = /。$/;
const TRAILING_PAUSE_PUNCT_RE = /[，,、：:；;…]+$/;
const STRIP_SOFT_TAIL_RE = /[。，,、；;：:…\s]+$/g;
const STRIP_ALL_PUNCT_RE = /[。，,、？！?!；;：:…\s"'“”‘’「」《》（）()]+/g;

const UNCLOSED_PAIRS: ReadonlyArray<[string, string]> = [
  ["（", "）"],
  ["(", ")"],
  ["「", "」"],
  ["《", "》"],
  ["“", "”"],
];

function hasUnclosedDelimiter(text: string): boolean {
  for (const [open, close] of UNCLOSED_PAIRS) {
    let depth = 0;
    for (const ch of text) {
      if (ch === open) depth += 1;
      else if (ch === close && depth > 0) depth -= 1;
    }
    if (depth > 0) return true;
  }
  return false;
}

/** 计算有效语义字符数（去除空白与标点）。 */
export function countContentChars(text: string): number {
  return text.replace(STRIP_ALL_PUNCT_RE, "").length;
}

/** 判断是否为应当忽略的孤立语气填充词（如「嗯。」「啊」「呃」）。 */
export function isStandaloneFiller(text: string): boolean {
  const cleaned = text.replace(STRIP_ALL_PUNCT_RE, "").trim();
  if (!cleaned) return true;
  return cleaned.length <= 2 && STANDALONE_FILLER_RE.test(cleaned);
}

/**
 * 将多个连续分句自然拼接成一段完整用户发言：
 * - 若前段因 ASR 停顿误加句号「。」且结尾属于延续/未完句，自动转为逗号「，」避免语义割裂；
 * - 英文/数字拼接边界自动补空格；
 * - 自动去重空串与多余空白。
 */
export function joinUtteranceSegments(segments: ReadonlyArray<string>): string {
  const cleaned = segments.map((s) => s.trim()).filter(Boolean);
  if (cleaned.length === 0) return "";
  if (cleaned.length === 1) return cleaned[0];

  let acc = cleaned[0];
  for (let i = 1; i < cleaned.length; i++) {
    const next = cleaned[i];
    // 若上一段以句号「。」结尾，且去标点后以强延续词/介词收尾，把误加句号柔和化为逗号
    if (TERMINAL_PERIOD_RE.test(acc)) {
      const stripped = acc.replace(STRIP_SOFT_TAIL_RE, "");
      if (
        STRONG_CONTINUATION_END_RE.test(stripped) ||
        DANGLING_PREPOSITION_END_RE.test(stripped) ||
        countContentChars(stripped) <= 5
      ) {
        acc = `${stripped}，`;
      }
    }
    const endsWithPunct = /[。，,、？！?!；;：:…]$/.test(acc);
    const needSpace = /[A-Za-z0-9]$/.test(acc) && /^[A-Za-z0-9]/.test(next);
    const needChineseComma = !endsWithPunct && /[\u4e00-\u9fff]$/.test(acc);
    acc = needSpace ? `${acc} ${next}` : needChineseComma ? `${acc}，${next}` : `${acc}${next}`;
  }
  return acc;
}

/**
 * 评估当前累积语句的 EOT 分类与等待时长。
 */
export function evaluateChineseEot(
  text: string,
  segmentCount: number,
  config: Partial<EotConfig> = {},
): EotDecision {
  const cfg: EotConfig = { ...DEFAULT_EOT_CONFIG, ...config };
  const trimmed = text.trim();
  const contentLen = countContentChars(trimmed);

  const applyBoost = (baseMs: number): number => {
    const boosted = segmentCount >= 2 ? baseMs + cfg.monologueBoostMs : baseMs;
    return Math.min(cfg.maxWaitMs, Math.max(0, boosted));
  };

  if (!trimmed || contentLen === 0) {
    return {
      classification: "incomplete",
      waitMs: applyBoost(cfg.incompleteMs),
      reason: "empty",
    };
  }

  // 1. 未闭合括号/书名号/引号 → 明显未讲完
  if (hasUnclosedDelimiter(trimmed)) {
    return {
      classification: "incomplete",
      waitMs: applyBoost(cfg.incompleteMs),
      reason: "unclosed_delimiter",
    };
  }

  const endsStrongPunct = TERMINAL_STRONG_PUNCT_RE.test(trimmed);
  const endsPeriod = TERMINAL_PERIOD_RE.test(trimmed);
  const endsPausePunct = TRAILING_PAUSE_PUNCT_RE.test(trimmed);

  // 2. 强句末标点（？/！）：只要不是极短的单纯填充词/延续词（如「那个？」），快速提交
  if (endsStrongPunct) {
    const withoutStrong = trimmed.replace(/[？！?!\s]+$/g, "");
    if (contentLen <= 3 && STRONG_CONTINUATION_END_RE.test(withoutStrong)) {
      return {
        classification: "incomplete",
        waitMs: applyBoost(cfg.incompleteMs),
        reason: "short_filler_question",
      };
    }
    if (contentLen >= 3) {
      return {
        classification: "complete",
        waitMs: applyBoost(cfg.completeMs),
        reason: "terminal_question_or_exclamation",
      };
    }
    return {
      classification: "medium",
      waitMs: applyBoost(cfg.mediumMs),
      reason: "very_short_question",
    };
  }

  // 3. 剥离句末软标点（。，、；…）后检测中文延续词与悬挂介词
  const stripped = trimmed.replace(STRIP_SOFT_TAIL_RE, "");

  if (STRONG_CONTINUATION_END_RE.test(stripped)) {
    return {
      classification: "incomplete",
      waitMs: applyBoost(cfg.incompleteMs),
      reason: "trailing_continuation_cue",
    };
  }

  if (DANGLING_PREPOSITION_END_RE.test(stripped)) {
    return {
      classification: "incomplete",
      waitMs: applyBoost(cfg.incompleteMs),
      reason: "dangling_preposition",
    };
  }

  // 无句号/问号/叹号时，以「的/了/呢/嘛」收尾通常为半句定语或语气停顿
  if (!endsPeriod && SOFT_DANGLING_PARTICLE_END_RE.test(stripped)) {
    return {
      classification: "incomplete",
      waitMs: applyBoost(cfg.incompleteMs),
      reason: "soft_dangling_particle",
    };
  }

  // 4. 明确句号「。」结尾且有效字数 >= 4 → 视为完整句，快速提交
  if (endsPeriod && contentLen >= 4) {
    return {
      classification: "complete",
      waitMs: applyBoost(cfg.completeMs),
      reason: "terminal_period",
    };
  }

  // 5. 逗号/顿号结尾、无标点、或短起手（<= 5 字如「你好。」「我想问」）→ 中等等待
  if (endsPausePunct || contentLen <= 5 || !endsPeriod) {
    return {
      classification: "medium",
      waitMs: applyBoost(cfg.mediumMs),
      reason: endsPausePunct ? "pause_punctuation" : contentLen <= 5 ? "short_lead_in" : "no_terminal_punct",
    };
  }

  return {
    classification: "complete",
    waitMs: applyBoost(cfg.completeMs),
    reason: "default_complete",
  };
}
