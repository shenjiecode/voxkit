/**
 * tide-voice definition —— 减弱版 concerns + 归档 gate。
 *
 * 与 packages/agents/tide/extensions/config.ts 的区别：
 *   - concerns 从 5 个长描述精简到 2 个短描述（减少 system prompt 长度 → 更快首 token）。
 *     完整方法论已由 SOUL.md 承载，concern 在此只做"提示性强化"和事后旁观。
 *   - gate 保留（归档需明确同意；不影响响应速度，仅在调用归档工具时评估）。
 *   - outputMode 仍为 message-only。
 */

import type { ActionGate, Concern } from "@bitbay-agents/core";
import { defineConversationAgent } from "@bitbay-agents/core";

const GATES: ActionGate[] = [
  {
    id: "archive-only-after-explicit-consent",
    rule: "只有受访者明确确认访谈内容并同意结束保存后才能归档",
    why: "归档是正式业务动作；阶段性总结、沉默或仅表示内容准确都不等于同意结束保存。",
    evaluate({ toolName, input }) {
      if (toolName !== "tide_archive_interview") return { block: false };
      if (input.consentConfirmed !== true) {
        return {
          block: true,
          reason: "归档被拦截：尚未声明受访者已明确同意结束并保存。",
          message: "先用口语总结邀请受访者纠正，再明确询问是否可以结束并保存；得到肯定答复后才归档。",
        };
      }
      return { block: false };
    },
  },
];

const CONCERNS: Concern<Record<string, unknown>>[] = [
  {
    id: "voice-pacing",
    name: "口语节奏：短、聚焦、可朗读",
    description:
      "每轮 message 适合直接朗读，1–4 个自然短句，一轮只问一个主要问题。不用标题、编号、表格、代码块。不用 JSON 控制符号。",
    checks: [],
  },
  {
    id: "evidence-over-self-score",
    name: "要证据不要自评",
    description:
      "不直接问自评分。引导对方讲真实事件，区分个人能力和外部条件、运气。一个案例默认只深挖两轮，再切换镜头。",
    checks: [],
  },
];

export const definition = defineConversationAgent({
  concerns: CONCERNS,
  gates: GATES,
  outputMode: "message-only",
});
