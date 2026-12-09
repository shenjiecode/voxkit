/**
 * config.ts — voxkit 配置。
 *
 * 三段级联：Fun-ASR（阿里云百炼）+ 自适应中文 EOT + VoiceAgent（默认 OpenAI 兼容 LLM）+ CosyVoice（阿里云百炼）。
 * 所有可调参数都在这里，通过环境变量覆盖（见 .env.example）。
 */

import * as path from "node:path";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

export interface VoxKitConfig {
  port: number;

  // === Fun-ASR Realtime（阿里云百炼，与 CosyVoice 共用 DASHSCOPE_API_KEY） ===
  dashscopeApiKey: string;
  asrModel: string;
  asrSampleRate: number;
  asrLanguageHints: string[];
  asrMaxSentenceSilenceMs: number;
  asrSpeechNoiseThreshold: number;
  asrNoisySpeechNoiseThreshold: number;

  // === 自适应中文 EOT 与零损耗拼接参数 ===
  eotCompleteMs: number;
  eotMediumMs: number;
  eotIncompleteMs: number;
  eotMonologueBoostMs: number;
  eotMaxWaitMs: number;
  eotHoldReleaseMs: number;
  eotEarlyBargeInMs: number;
  eotStitchWindowMs: number;

  // === 客户端抗噪近场门限（经 /api/capability 下发） ===
  noisyGateFloorRms: number;
  noisyGateAmbientMultiplier: number;
  noisyGatePreRollMs: number;
  noisyGateHangoverMs: number;
  speechActivityRmsThreshold: number;

  // === CosyVoice 流式 TTS（与 ASR 共用 DASHSCOPE_API_KEY） ===
  cosyvoiceModel: string;
  cosyvoiceVoice: string;
  cosyvoiceInstruction?: string;

  // === VoiceAgent（默认 OpenAI 兼容 Chat Completions） ===
  agentType: string;            // "openai-chat" | 自定义
  agentBaseUrl: string;
  agentApiKey: string;
  agentModel: string;
  agentSystemPrompt?: string;   // 不传则用 OpenAIChatAgent 内置的"聊天搭子"

  // === 浏览器打断检测（经 capability 下发） ===
  bargeInRmsThreshold: number;
  bargeInFrames: number;
  bargeInFrameMs: number;
  bargeInMinPlaybackMs: number;

  // === AEC 自适应阈值（浏览器侧） ===
  aecResidualMultiplier: number;
  coldstartInitialBoost: number;
  coldstartTauMs: number;

  // === 浏览器播放队列流控（服务端节流 TTS） ===
  bufferHighMs: number;
  bufferLowMs: number;

  sessionMaxMs: number;
}

export function loadConfig(): VoxKitConfig {
  const dashscopeApiKey = process.env.DASHSCOPE_API_KEY ?? "";
  if (!dashscopeApiKey) {
    console.warn("[config] DASHSCOPE_API_KEY 未配置；Fun-ASR + CosyVoice 无法工作。");
  }
  const agentApiKey = process.env.AGENT_API_KEY ?? "";
  if (!agentApiKey) {
    console.warn("[config] AGENT_API_KEY 未配置；VoiceAgent 无法工作。");
  }

  return {
    port: Number(process.env.PORT ?? 7210),
    dashscopeApiKey,
    asrModel: process.env.ASR_MODEL ?? "fun-asr-realtime-2026-02-28",
    asrSampleRate: Number(process.env.ASR_SAMPLE_RATE ?? 16_000),
    asrLanguageHints: (process.env.ASR_LANGUAGE_HINTS ?? "zh").split(",").map((s) => s.trim()).filter(Boolean),
    asrMaxSentenceSilenceMs: Number(process.env.ASR_MAX_SENTENCE_SILENCE_MS ?? 750),
    asrSpeechNoiseThreshold:
      process.env.ASR_SPEECH_NOISE_THRESHOLD !== undefined
        ? Number(process.env.ASR_SPEECH_NOISE_THRESHOLD)
        : 0.35,
    asrNoisySpeechNoiseThreshold:
      process.env.ASR_NOISY_SPEECH_NOISE_THRESHOLD !== undefined
        ? Number(process.env.ASR_NOISY_SPEECH_NOISE_THRESHOLD)
        : 0.65,

    eotCompleteMs: Number(process.env.EOT_COMPLETE_MS ?? 300),
    eotMediumMs: Number(process.env.EOT_MEDIUM_MS ?? 850),
    eotIncompleteMs: Number(process.env.EOT_INCOMPLETE_MS ?? 1650),
    eotMonologueBoostMs: Number(process.env.EOT_MONOLOGUE_BOOST_MS ?? 400),
    eotMaxWaitMs: Number(process.env.EOT_MAX_WAIT_MS ?? 2200),
    eotHoldReleaseMs: Number(process.env.EOT_HOLD_RELEASE_MS ?? 150),
    eotEarlyBargeInMs: Number(process.env.EOT_EARLY_BARGE_IN_MS ?? 1200),
    eotStitchWindowMs: Number(process.env.EOT_STITCH_WINDOW_MS ?? 2500),

    noisyGateFloorRms: Number(process.env.NOISY_GATE_FLOOR_RMS ?? 0.028),
    noisyGateAmbientMultiplier: Number(process.env.NOISY_GATE_AMBIENT_MULTIPLIER ?? 2.6),
    noisyGatePreRollMs: Number(process.env.NOISY_GATE_PRE_ROLL_MS ?? 240),
    noisyGateHangoverMs: Number(process.env.NOISY_GATE_HANGOVER_MS ?? 300),
    speechActivityRmsThreshold: Number(process.env.SPEECH_ACTIVITY_RMS_THRESHOLD ?? 0.022),

    cosyvoiceModel: process.env.COSYVOICE_MODEL ?? "cosyvoice-v3-flash",
    cosyvoiceVoice: process.env.COSYVOICE_VOICE ?? "longanhuan",
    cosyvoiceInstruction: process.env.COSYVOICE_INSTRUCTION,

    agentType: process.env.AGENT_TYPE ?? "openai-chat",
    agentBaseUrl: (process.env.AGENT_BASE_URL ?? "https://api.deepseek.com/v1").replace(/\/$/, ""),
    agentApiKey,
    agentModel: process.env.AGENT_MODEL ?? "deepseek-chat",
    agentSystemPrompt: process.env.AGENT_SYSTEM_PROMPT_FILE
      ? readPromptFile(process.env.AGENT_SYSTEM_PROMPT_FILE)
      : undefined,

    bargeInRmsThreshold: Number(process.env.BARGE_IN_RMS_THRESHOLD ?? 0.12),
    bargeInFrames: Number(process.env.BARGE_IN_FRAMES ?? 6),
    bargeInFrameMs: Number(process.env.BARGE_IN_FRAME_MS ?? 40),
    bargeInMinPlaybackMs: Number(process.env.BARGE_IN_MIN_PLAYBACK_MS ?? 1000),

    aecResidualMultiplier: Number(process.env.AEC_RESIDUAL_MULTIPLIER ?? 1.8),
    coldstartInitialBoost: Number(process.env.COLDSTART_INITIAL_BOOST ?? 3.0),
    coldstartTauMs: Number(process.env.COLDSTART_TAU_MS ?? 6000),

    bufferHighMs: Number(process.env.BUFFER_HIGH_MS ?? 1200),
    bufferLowMs: Number(process.env.BUFFER_LOW_MS ?? 700),

    sessionMaxMs: Number(process.env.SESSION_MAX_MS ?? 1800000),
  };
}

function readPromptFile(filePath: string): string | undefined {
  try {
    const abs = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(PROJECT_ROOT, filePath);
    return fs.readFileSync(abs, "utf-8");
  } catch (err) {
    console.warn(`[config] 读取 AGENT_SYSTEM_PROMPT_FILE=${filePath} 失败:`, (err as Error).message);
    return undefined;
  }
}
