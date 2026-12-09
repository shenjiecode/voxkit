/**
 * app.js — VoxKit 浏览器全双工音频客户端。
 *
 * 核心设计：
 *   - TTS PCM 经 **WebRTC loopback** 播放：
 *       PCM → AudioBufferSourceNode → mixerGain → MediaStreamDestination
 *            → pc1 → pc2 → <audio> 外放
 *     浏览器把 pc2 的远端轨道当作 AEC 参考信号，自动从常开麦克风里消除外放回声。
 *   - 麦克风关闭浏览器 `autoGainControl: false`，防止安静空隙把远场广播/旁人声拉爆；
 *     支持「安静 / 抗噪」两种模式：抗噪模式启用 3s 底噪 P15 动态近场门限 + 240ms pre-roll + 300ms hangover。
 *   - 本地起声检测（user_speech_activity）实时冻结服务端 EOT 倒计时并触发思考期软回滚；
 *     支持「按住长发言」按钮或长按空格键（eot_hold）暂停 EOT 截断。
 *   - 打断检测运行在 AudioWorklet 真实音频帧节拍上（与屏幕刷新率解耦），
 *     采用「滑动窗口 P75 自适应基线 × AEC 冷启动衰减系数」双因子阈值。
 *
 * 浏览器 → 服务端：
 *   binary  = PCM16 16kHz（安静模式直通 / 抗噪模式经近场 RMS 门限，关门时发静音保活帧）
 *   text    = client_ready | mic_profile | user_speech_started | user_speech_activity |
 *             eot_hold | input_text | buffer_level | playback_progress | playback_completed | stop | ping
 * 服务端 → 浏览器：
 *   binary  = PCM16 24kHz（TTS 下行，经 loopback 播放）
 *   text    = 事件（字幕 / eot_status / 音频状态 / segment_end / 打断 ACK / 日志 / 错误 / 结束）
 */

const INPUT_WORKLET = `
class VoxkitInputProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._frames = [];
    this._count = 0;
    this._target = 5; // 5 × 128 = 640 samples = 40ms @ 16kHz
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || !ch.length) return true;
    this._frames.push(new Float32Array(ch));
    this._count++;
    if (this._count >= this._target) {
      const merged = new Float32Array(this._count * 128);
      let off = 0;
      for (const f of this._frames) { merged.set(f, off); off += f.length; }
      this.port.postMessage(merged, [merged.buffer]);
      this._frames = [];
      this._count = 0;
    }
    return true;
  }
}
registerProcessor("voxkit-input-processor", VoxkitInputProcessor);
`;

const APP_VERSION = "v2.0-voxkit-hybrid-eot";
console.log(`[app.js] ${APP_VERSION} loaded`);

const INPUT_SAMPLE_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;
const AEC_WINDOW_DURATION_MS = 1600;
const AMBIENT_WINDOW_DURATION_MS = 3000;

// ============ DOM ============
const $ = (id) => document.getElementById(id);
const els = {
  capability: $("capability"),
  stateDot: $("stateDot"),
  stateText: $("stateText"),
  activity: $("activity"),
  orb: $("orb"),
  orbIcon: $("orbIcon"),
  orbLabel: $("orbLabel"),
  profileQuiet: $("profileQuiet"),
  profileNoisy: $("profileNoisy"),
  holdToTalk: $("holdToTalk"),
  micMeter: $("micMeter"),
  micRms: $("micRms"),
  outMeter: $("outMeter"),
  vadIndicator: $("vadIndicator"),
  userText: $("userText"),
  userSub: $("userSub"),
  assistantText: $("assistantText"),
  assistantSub: $("assistantSub"),
  textForm: $("textForm"),
  textInput: $("textInput"),
  log: $("log"),
  rawToggle: $("rawToggle"),
  clearLog: $("clearLog"),
};

// ============ 状态 ============
const state = {
  socket: null,
  micContext: null,
  playbackContext: null,
  mediaStream: null,
  inputNode: null,
  micAnalyser: null,
  outAnalyser: null,
  activeSources: new Set(),
  nextPlayTime: 0,

  // WebRTC loopback（AEC 关键）
  mixerGain: null,
  mediaStreamDest: null,
  pc1: null,
  pc2: null,
  audioEl: null,
  pcReady: false,

  sessionState: "idle",
  whoTalking: null, // null | "user" | "waiting_eot" | "thinking" | "assistant"
  micProfile: "quiet", // "quiet" | "noisy"
  holdToTalkActive: false,
  spaceHoldActive: false,
  eotState: null, // null | "waiting" | "holding" | "committed"

  aiPlaying: false,
  aiPlaybackStartTime: 0,
  activeAudioTurnId: null,
  interrupted: false,
  interruptedDropCount: 0,
  playbackCompletionTimer: null,
  playbackProgressTimers: new Set(),
  bufferReportTimer: null,
  wsPingTimer: null,

  // 浏览器侧自适应 RMS 打断（按 AudioWorklet 真实音频帧持续时间判定）
  bargeInRmsThreshold: 0.12,
  bargeInMinPlaybackMs: 1000,
  bargeInFramesNeeded: 6,
  bargeInFrameMs: 40,
  bargeInHighMs: 0,
  // AEC 残留自适应（滑动窗口，覆盖最近 ~1.6s 真实音频帧）
  aecWindow: [],
  aecResidualMultiplier: 1.8,
  coldstartInitialBoost: 3.0,
  coldstartTauMs: 6000,
  totalAiPlaybackMs: 0,
  aiPlaybackStartTs: 0,

  // 抗噪近场门限与本地起声检测（可由 /api/capability 覆盖）
  noisyGateFloorRms: 0.028,
  noisyGateAmbientMultiplier: 2.6,
  noisyGatePreRollMs: 240,
  noisyGateHangoverMs: 300,
  speechActivityRmsThreshold: 0.022,
  ambientRmsWindow: [],
  noisyPreRoll: [],
  noisySpeechConsecutiveMs: 0,
  noisyGateOpenUntil: 0,
  noisyGateLastOpen: true,
  noisyLastThreshold: 0.028,
  speechActivityHighMs: 0,
  lastSpeechActivitySentAt: 0,

  micGateLastRms: 0,

  showRaw: false,
  destroyed: false,

  userFinalText: "",
  userStreamingText: "",
  assistantFinalText: "",
  assistantStreamingText: "",
};

// ============ 日志 ============
function log(tag, msg, raw, level = "info") {
  const entry = document.createElement("div");
  entry.className = "log-entry";
  const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  entry.innerHTML = `
    <span class="log-time">${time}</span>
    <span class="log-tag ${level === "warn" ? "warn" : level === "error" ? "error" : tag}">${escapeHtml(tag)}</span>
    <span class="log-msg">${escapeHtml(msg)}${
      raw && state.showRaw ? `<br><span class="log-raw">${escapeHtml(JSON.stringify(raw))}</span>` : ""
    }</span>
  `;
  els.log.prepend(entry);
  while (els.log.children.length > 400) els.log.removeChild(els.log.lastChild);
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

// ============ Capability ============
async function loadCapability() {
  try {
    const res = await fetch("/api/capability");
    const data = await res.json();
    els.capability.textContent =
      `ASR ${data.asrModel} · Agent ${data.agentType}/${data.agentModel} · TTS ${data.cosyvoiceModel}/${data.cosyvoiceVoice} · ` +
      `${data.dashscopeConfigured ? "✅DashScope" : "❌DashScope"} · ${data.agentConfigured ? "✅LLM" : "❌LLM"}`;
    if (data.bargeIn) {
      state.bargeInRmsThreshold = data.bargeIn.rmsThreshold;
      state.bargeInMinPlaybackMs = data.bargeIn.minPlaybackMs || 1000;
      if (data.bargeIn.frames) state.bargeInFramesNeeded = data.bargeIn.frames;
      if (data.bargeIn.frameMs) state.bargeInFrameMs = data.bargeIn.frameMs;
    }
    if (data.aec) {
      state.aecResidualMultiplier = data.aec.residualMultiplier ?? 1.8;
      state.coldstartInitialBoost = data.aec.coldstartInitialBoost ?? 3.0;
      state.coldstartTauMs = data.aec.coldstartTauMs ?? 6000;
    }
    if (data.noisyGate) {
      state.noisyGateFloorRms = data.noisyGate.floorRms ?? 0.028;
      state.noisyGateAmbientMultiplier = data.noisyGate.ambientMultiplier ?? 2.6;
      state.noisyGatePreRollMs = data.noisyGate.preRollMs ?? 240;
      state.noisyGateHangoverMs = data.noisyGate.hangoverMs ?? 300;
      state.speechActivityRmsThreshold = data.noisyGate.speechActivityRmsThreshold ?? 0.022;
    }
    if (!data.dashscopeConfigured) {
      log("error", "服务端缺少 DASHSCOPE_API_KEY，ASR + TTS 无法工作");
    }
    if (!data.agentConfigured) {
      log("error", "服务端缺少 AGENT_API_KEY，VoiceAgent 无法工作");
    }
  } catch (err) {
    els.capability.textContent = "无法获取 capability";
    log("error", `加载 capability 失败: ${err.message}`);
  }
}

// ============ 状态机与控件 ============
function updateProfileUi() {
  const isNoisy = state.micProfile === "noisy";
  els.profileQuiet?.classList.toggle("active", !isNoisy);
  els.profileNoisy?.classList.toggle("active", isNoisy);
  els.profileNoisy?.classList.toggle("noisy", isNoisy);
}

function setMicProfile(profile) {
  const normalized = profile === "noisy" ? "noisy" : "quiet";
  if (state.micProfile === normalized) return;
  state.micProfile = normalized;
  state.ambientRmsWindow = [];
  state.noisyPreRoll = [];
  state.noisySpeechConsecutiveMs = 0;
  state.noisyGateOpenUntil = 0;
  state.noisyGateLastOpen = normalized !== "noisy";
  updateProfileUi();
  if (state.socket?.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify({ type: "mic_profile", profile: normalized }));
  }
  setSessionState(state.sessionState);
  log("audio", `拾音模式切换为: ${normalized === "noisy" ? "抗噪（近场动态 RMS 门限）" : "安静（直通）"}`);
}

function setHoldToTalk(active) {
  const next = Boolean(active);
  if (state.holdToTalkActive === next) return;
  if (next && state.sessionState !== "active") return;
  state.holdToTalkActive = next;
  els.holdToTalk?.classList.toggle("holding", next);

  if (next && state.socket?.readyState === WebSocket.OPEN && state.aiPlaying) {
    confirmBargeIn();
  }
  if (state.socket?.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify({ type: "eot_hold", active: next }));
    if (next && !state.aiPlaying) {
      state.eotState = "holding";
      setWhoTalking("waiting_eot");
      els.userSub.textContent = "(按住长发言中，松手发送…)";
      els.userSub.classList.add("eot-waiting");
    }
  }
}

function setSessionState(s) {
  state.sessionState = s;
  const profileTag = state.micProfile === "noisy" ? "抗噪近场门限" : "安静直通";
  const labelMap = {
    idle: "未连接",
    connecting: "正在建立 WebRTC loopback + 连接 Fun-ASR…",
    active: `语音会话进行中（${profileTag} · Hybrid EOT · AEC）`,
    closed: "会话已结束",
    error: "出错",
  };
  els.stateText.textContent = labelMap[s] || s;
  els.stateDot.className = "state-dot " + (s === "idle" ? "" : s);
  els.stateDot.dataset.state = s;
  els.stateDot.dataset.talking = state.whoTalking || "";

  els.orb.classList.remove("active", "user-talking", "waiting-eot", "assistant-talking");
  if (s === "active") {
    els.orb.classList.add("active");
    if (state.whoTalking === "user") els.orb.classList.add("user-talking");
    if (state.whoTalking === "waiting_eot") els.orb.classList.add("waiting-eot");
    if (state.whoTalking === "assistant") els.orb.classList.add("assistant-talking");
  }
  els.orb.disabled = s === "connecting";
  els.orbIcon.textContent = s === "active" ? "■" : "▶";
  if (els.holdToTalk) els.holdToTalk.disabled = s !== "active";

  if (s === "idle") els.orbLabel.textContent = "点击开始语音对话";
  else if (s === "active") {
    if (state.whoTalking === "waiting_eot") {
      els.orbLabel.textContent = state.holdToTalkActive ? "按住长发言中，松手发送…" : "继续说，我在听…";
    } else {
      els.orbLabel.textContent = "点击圆圈结束语音";
    }
  } else if (s === "connecting") els.orbLabel.textContent = "建立连接中…";
  else if (s === "closed") els.orbLabel.textContent = "已结束，可重新开始";
}

function setWhoTalking(who) {
  state.whoTalking = who;
  setSessionState(state.sessionState);
  const map = {
    user: "🎤 用户说话中",
    waiting_eot: state.holdToTalkActive ? "✋ 按住长发言中，松手发送…" : "👂 继续说，我在听…",
    thinking: "💭 正在思考…",
    assistant: "🔊 AI 说话中",
  };
  els.activity.textContent = map[who] || "";
}

// ============ 音频：输入（关闭 AGC + 可选抗噪近场门限 + 起声检测） ============
async function setupInput() {
  state.micContext = new AudioContext({ sampleRate: INPUT_SAMPLE_RATE });
  if (state.micContext.state === "suspended") await state.micContext.resume();

  // 关闭 autoGainControl，避免环境安静时浏览器自动把远场广播/旁人语音拉高
  state.mediaStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: false,
      channelCount: 1,
    },
  });

  const blob = new Blob([INPUT_WORKLET], { type: "application/javascript" });
  const url = URL.createObjectURL(blob);
  await state.micContext.audioWorklet.addModule(url);
  URL.revokeObjectURL(url);

  const source = state.micContext.createMediaStreamSource(state.mediaStream);
  state.inputNode = new AudioWorkletNode(state.micContext, "voxkit-input-processor");
  source.connect(state.inputNode);
  state.micAnalyser = state.micContext.createAnalyser();
  state.micAnalyser.fftSize = 256;
  source.connect(state.micAnalyser);

  state.inputNode.port.onmessage = (ev) => {
    if (state.socket?.readyState !== WebSocket.OPEN) return;
    const float32 = ev.data;
    const rms = computeFloat32Rms(float32);
    state.micGateLastRms = rms;
    const sampleRate = state.micContext?.sampleRate || INPUT_SAMPLE_RATE;
    const frameDurationMs = (float32.length / sampleRate) * 1000;

    if (!state.aiPlaying) {
      const ambientGoal = Math.max(
        15,
        Math.round(AMBIENT_WINDOW_DURATION_MS / Math.max(1, frameDurationMs)),
      );
      state.ambientRmsWindow.push(rms);
      while (state.ambientRmsWindow.length > ambientGoal) state.ambientRmsWindow.shift();
    }

    const ambientFloor = percentile(state.ambientRmsWindow, 0.15);
    const noisyThreshold = Math.max(
      state.noisyGateFloorRms,
      ambientFloor * state.noisyGateAmbientMultiplier,
    );
    state.noisyLastThreshold = noisyThreshold;

    checkBargeIn(rms, frameDurationMs);
    checkSpeechActivity(rms, frameDurationMs, ambientFloor, noisyThreshold);
    forwardMicFrame(float32, rms, frameDurationMs, noisyThreshold);
  };

  log("audio", `输入就绪 @ ${state.micContext.sampleRate}Hz，AEC=on，AGC=off，模式=${state.micProfile}`);
}

function checkSpeechActivity(rms, frameDurationMs, ambientFloor, noisyThreshold) {
  if (state.aiPlaying || state.sessionState !== "active") {
    state.speechActivityHighMs = 0;
    return;
  }

  const threshold =
    state.micProfile === "noisy" && !state.holdToTalkActive
      ? noisyThreshold
      : Math.max(state.speechActivityRmsThreshold, ambientFloor * 2.2);

  if (rms >= threshold) {
    state.speechActivityHighMs += frameDurationMs;
    const now = Date.now();
    if (state.speechActivityHighMs >= 80 && now - state.lastSpeechActivitySentAt >= 300) {
      state.lastSpeechActivitySentAt = now;
      if (state.socket?.readyState === WebSocket.OPEN) {
        state.socket.send(JSON.stringify({ type: "user_speech_activity", active: true }));
      }
    }
  } else {
    state.speechActivityHighMs = 0;
  }
}

function forwardMicFrame(float32, rms, frameDurationMs, noisyThreshold) {
  if (!state.socket || state.socket.readyState !== WebSocket.OPEN) return;
  const pcm16 = float32ToInt16(float32);

  // 安静模式或用户主动按住长发言时直通上行
  if (state.micProfile !== "noisy" || state.holdToTalkActive) {
    state.noisyGateLastOpen = true;
    state.socket.send(pcm16.buffer);
    return;
  }

  // 抗噪模式：近场动态环境底噪门限 + 240ms pre-roll 环形缓冲 + 300ms hangover 尾音保护
  const now = Date.now();
  const maxPreRollFrames = Math.max(
    1,
    Math.ceil(state.noisyGatePreRollMs / Math.max(1, frameDurationMs)),
  );
  const wasOpen = now < state.noisyGateOpenUntil;

  if (rms >= noisyThreshold) {
    state.noisySpeechConsecutiveMs += frameDurationMs;
    if (wasOpen || state.noisySpeechConsecutiveMs >= 80) {
      if (!wasOpen && state.noisyPreRoll.length > 0) {
        for (const frame of state.noisyPreRoll) {
          state.socket.send(frame);
        }
        state.noisyPreRoll = [];
      }
      state.noisyGateOpenUntil = now + state.noisyGateHangoverMs;
      state.noisyGateLastOpen = true;
      state.socket.send(pcm16.buffer);
      return;
    }
  } else {
    state.noisySpeechConsecutiveMs = 0;
    if (wasOpen) {
      state.noisyGateLastOpen = true;
      state.socket.send(pcm16.buffer);
      return;
    }
  }

  // 门限关闭：保留 pre-roll 供下次起声补全辅音，同时发静音帧保活 Fun-ASR
  state.noisyGateLastOpen = false;
  state.noisyPreRoll.push(pcm16.buffer);
  while (state.noisyPreRoll.length > maxPreRollFrames) state.noisyPreRoll.shift();
  const silent = new Int16Array(float32.length);
  state.socket.send(silent.buffer);
}

// ============ 音频：输出（WebRTC loopback，AEC 关键） ============
async function setupOutput() {
  state.playbackContext = new AudioContext({ sampleRate: OUTPUT_SAMPLE_RATE });
  if (state.playbackContext.state === "suspended") await state.playbackContext.resume();

  state.mixerGain = state.playbackContext.createGain();
  state.mixerGain.gain.value = 1.0;
  state.outAnalyser = state.playbackContext.createAnalyser();
  state.outAnalyser.fftSize = 256;
  state.mediaStreamDest = state.playbackContext.createMediaStreamDestination();

  state.mixerGain.connect(state.outAnalyser);
  state.mixerGain.connect(state.mediaStreamDest);

  // 建立 WebRTC 自环 pc1 ↔ pc2（同一浏览器内，不经网络）
  state.audioEl = new Audio();
  state.audioEl.autoplay = true;
  state.pc1 = new RTCPeerConnection();
  state.pc2 = new RTCPeerConnection();
  state.pc1.onicecandidate = (e) => e.candidate && state.pc2.addIceCandidate(e.candidate).catch(() => {});
  state.pc2.onicecandidate = (e) => e.candidate && state.pc1.addIceCandidate(e.candidate).catch(() => {});
  state.pc1.onconnectionstatechange = () => {
    log("pc", `pc1 connectionState=${state.pc1.connectionState}`);
  };
  state.pc2.ontrack = (e) => {
    log("pc2", "收到远端轨道 → <audio> 播放（浏览器把它当 AEC 参考）");
    state.audioEl.srcObject = e.streams[0];
    state.audioEl.play().catch((err) => log("audio", `<audio> 播放失败: ${err.message}`, null, "error"));
  };
  state.mediaStreamDest.stream.getAudioTracks().forEach((t) =>
    state.pc1.addTrack(t, state.mediaStreamDest.stream),
  );

  const offer = await state.pc1.createOffer();
  await state.pc1.setLocalDescription(offer);
  await state.pc2.setRemoteDescription(offer);
  const answer = await state.pc2.createAnswer();
  await state.pc2.setLocalDescription(answer);
  await state.pc1.setRemoteDescription(answer);

  state.nextPlayTime = state.playbackContext.currentTime + 0.08;
  log("audio", `输出就绪 @ ${state.playbackContext.sampleRate}Hz（WebRTC loopback AEC 已启用）`);
}

function enqueuePlaybackPcm(pcm16Buffer) {
  if (!state.playbackContext) return;
  if (state.interrupted) {
    state.interruptedDropCount = (state.interruptedDropCount ?? 0) + 1;
    return;
  }
  const ctx = state.playbackContext;
  const view = new DataView(pcm16Buffer);
  const samples = Math.floor(view.byteLength / 2);
  if (samples === 0) return;
  const audioBuffer = ctx.createBuffer(1, samples, OUTPUT_SAMPLE_RATE);
  const channel = audioBuffer.getChannelData(0);
  for (let i = 0; i < samples; i++) channel[i] = view.getInt16(i * 2, true) / 32768;
  const src = ctx.createBufferSource();
  src.buffer = audioBuffer;
  src.connect(state.mixerGain);
  const startAt = Math.max(state.nextPlayTime, ctx.currentTime + 0.02);
  src.start(startAt);
  state.nextPlayTime = startAt + audioBuffer.duration;
  state.activeSources.add(src);
  src.onended = () => state.activeSources.delete(src);
}

function stopAllPlayback() {
  for (const src of state.activeSources) {
    try { src.stop(); } catch { /* noop */ }
  }
  state.activeSources.clear();
  state.nextPlayTime = state.playbackContext ? state.playbackContext.currentTime + 0.02 : 0;
}

function clearPlaybackAckTimers() {
  if (state.playbackCompletionTimer) {
    clearTimeout(state.playbackCompletionTimer);
    state.playbackCompletionTimer = null;
  }
  for (const timer of state.playbackProgressTimers) clearTimeout(timer);
  state.playbackProgressTimers.clear();
}

function schedulePlaybackProgress(evt) {
  if (!state.playbackContext || evt.turnId !== state.activeAudioTurnId || state.interrupted) return;
  const remainingMs = Math.max(0, (state.nextPlayTime - state.playbackContext.currentTime) * 1000);
  const timer = setTimeout(() => {
    state.playbackProgressTimers.delete(timer);
    if (state.interrupted || evt.turnId !== state.activeAudioTurnId) return;
    if (state.socket?.readyState === WebSocket.OPEN) {
      state.socket.send(JSON.stringify({ type: "playback_progress", turnId: evt.turnId, segmentId: evt.segmentId }));
    }
  }, remainingMs + 40);
  state.playbackProgressTimers.add(timer);
}

// ============ 自适应 RMS 打断（AudioWorklet 真实帧节拍 + 滑动窗口 P75 + AEC 冷启动系数） ============
function accumulateAiPlayback() {
  if (state.aiPlaybackStartTs) {
    state.totalAiPlaybackMs += Date.now() - state.aiPlaybackStartTs;
    state.aiPlaybackStartTs = 0;
  }
}

function coldStartMultiplier() {
  const currentTurnMs = state.aiPlaybackStartTs ? (Date.now() - state.aiPlaybackStartTs) : 0;
  const totalMs = state.totalAiPlaybackMs + currentTurnMs;
  return 1 + state.coldstartInitialBoost * Math.exp(-totalMs / state.coldstartTauMs);
}

function percentile(arr, q) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * q)));
  return sorted[idx];
}

function percentile75(arr) {
  return percentile(arr, 0.75);
}

function checkBargeIn(rms, frameDurationMs) {
  if (!state.aiPlaying || state.interrupted || state.sessionState !== "active") {
    state.bargeInHighMs = 0;
    return;
  }
  const sinceStart = Date.now() - state.aiPlaybackStartTime;

  const windowGoal = Math.max(10, Math.round(AEC_WINDOW_DURATION_MS / Math.max(1, frameDurationMs)));
  state.aecWindow.push(rms);
  while (state.aecWindow.length > windowGoal) state.aecWindow.shift();

  if (sinceStart < state.bargeInMinPlaybackMs) {
    state.bargeInHighMs = 0;
    return;
  }

  const p75 = percentile75(state.aecWindow);
  const dynamicBase = Math.max(state.bargeInRmsThreshold, p75 * state.aecResidualMultiplier);
  const coldMult = coldStartMultiplier();
  const threshold = dynamicBase * coldMult;
  const requiredDurationMs = state.bargeInFramesNeeded * state.bargeInFrameMs;

  if (rms > threshold) {
    state.bargeInHighMs += frameDurationMs;
    if (state.bargeInHighMs >= requiredDurationMs) {
      log(
        "audio",
        `RMS ${rms.toFixed(3)} 持续 ${Math.round(state.bargeInHighMs)}ms 超阈值 ${threshold.toFixed(3)}（P75 ${p75.toFixed(3)}×${state.aecResidualMultiplier}=${dynamicBase.toFixed(3)} × 冷启动 ${coldMult.toFixed(2)}，累计 ${((state.totalAiPlaybackMs + (state.aiPlaybackStartTs ? Date.now() - state.aiPlaybackStartTs : 0)) / 1000).toFixed(1)}s）→ 打断`,
      );
      confirmBargeIn();
    }
  } else {
    state.bargeInHighMs = 0;
  }
}

function confirmBargeIn() {
  accumulateAiPlayback();
  const stoppedCount = state.activeSources.size;
  state.interrupted = true;
  state.interruptedDropCount = 0;
  state.bargeInHighMs = 0;
  clearPlaybackAckTimers();
  stopAllPlayback();
  if (state.mixerGain && state.playbackContext) {
    state.mixerGain.gain.cancelScheduledValues(state.playbackContext.currentTime);
    state.mixerGain.gain.setValueAtTime(0.0001, state.playbackContext.currentTime);
  }
  state.aiPlaying = false;
  setWhoTalking("user");
  log("audio", `▶ 打断：mixerGain=0 切断 loopback + 停 ${stoppedCount} 源 + interrupted=true`);
  if (state.socket?.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify({ type: "user_speech_started" }));
  }
}

// ============ UI 电平显示循环（只负责视觉更新，不参与打断判定） ============
function computeRms(analyser) {
  const buf = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteTimeDomainData(buf);
  let sum = 0;
  for (const v of buf) { const n = (v - 128) / 128; sum += n * n; }
  return Math.sqrt(sum / buf.length);
}
function computeFloat32Rms(float32) {
  let sum = 0;
  for (let i = 0; i < float32.length; i++) sum += float32[i] * float32[i];
  return float32.length > 0 ? Math.sqrt(sum / float32.length) : 0;
}

function meterLoop() {
  if (state.destroyed) return;
  if (state.micAnalyser) {
    const rms = state.micGateLastRms || computeRms(state.micAnalyser);
    els.micMeter.style.width = Math.min(100, rms * 400) + "%";
    if (state.micProfile === "noisy" && !state.holdToTalkActive) {
      els.micMeter.classList.toggle("open", state.noisyGateLastOpen);
      els.micMeter.classList.toggle("gated", !state.noisyGateLastOpen);
      if (els.micRms) {
        els.micRms.textContent = `rms=${rms.toFixed(3)} · 抗噪门限=${state.noisyLastThreshold.toFixed(3)} (${state.noisyGateLastOpen ? "开" : "关"})`;
      }
    } else {
      els.micMeter.classList.remove("open", "gated");
      if (els.micRms) els.micRms.textContent = `rms=${rms.toFixed(3)}`;
    }
    if (state.aiPlaying && rms > state.bargeInRmsThreshold) {
      els.vadIndicator.classList.add("active");
    } else {
      els.vadIndicator.classList.remove("active");
    }
  }
  if (state.outAnalyser && state.aiPlaying) {
    const outRms = computeRms(state.outAnalyser);
    els.outMeter.style.width = Math.min(100, outRms * 380) + "%";
  } else if (els.outMeter) {
    els.outMeter.style.width = "0%";
  }
  requestAnimationFrame(meterLoop);
}
requestAnimationFrame(meterLoop);

// ============ WebSocket ============
function connectWs() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${proto}//${location.host}/ws?micProfile=${encodeURIComponent(state.micProfile)}`);
  socket.binaryType = "arraybuffer";
  state.socket = socket;

  socket.onopen = () => log("info", `WebSocket 已连接 (micProfile=${state.micProfile})`);
  socket.onmessage = (ev) => {
    if (ev.data instanceof ArrayBuffer) {
      enqueuePlaybackPcm(ev.data);
      return;
    }
    let evt;
    try { evt = JSON.parse(ev.data); } catch { return; }
    handleServerEvent(evt);
  };
  socket.onclose = () => {
    log("warn", "WebSocket 已关闭");
    teardownAudio();
    if (state.sessionState !== "closed" && state.sessionState !== "error") setSessionState("closed");
  };
  socket.onerror = () => log("error", "WebSocket 错误");
}

function handleServerEvent(evt) {
  switch (evt.type) {
    case "status":
      if (["connecting", "active", "closed", "error"].includes(evt.state)) setSessionState(evt.state);
      log("event", `status: ${evt.state}`);
      break;

    case "ready":
      log("event", `会话就绪 sessionId=${evt.sessionId} micProfile=${evt.micProfile ?? state.micProfile}`);
      break;

    case "pong":
      break;

    case "user_transcript":
      if (evt.final) {
        state.userFinalText = evt.text;
        state.userStreamingText = "";
        els.userText.textContent = evt.text;
        els.userSub.textContent = "(已提交)";
        els.userSub.classList.remove("eot-waiting");
        setWhoTalking("thinking");
        log("event", `用户(终): ${evt.text}`);
      } else {
        state.userStreamingText = evt.text;
        // 服务端已发拼接预览文本，直接展示且绝不清空前段
        els.userText.textContent = evt.text;
        if (!state.holdToTalkActive) {
          els.userSub.textContent = `(识别中 #${evt.sentenceId ?? "?"})`;
          els.userSub.classList.remove("eot-waiting");
          if (!state.aiPlaying) setWhoTalking("user");
        }
      }
      break;

    case "eot_status": {
      state.eotState = evt.state;
      if (evt.text) {
        els.userText.textContent = evt.text;
      }
      if (evt.state === "committed") {
        els.userSub.textContent = "(已提交)";
        els.userSub.classList.remove("eot-waiting");
        if (!state.aiPlaying) setWhoTalking("thinking");
      } else if (evt.state === "holding") {
        els.userSub.textContent = "(按住长发言中，松手发送…)";
        els.userSub.classList.add("eot-waiting");
        if (!state.aiPlaying) setWhoTalking("waiting_eot");
      } else {
        els.userSub.textContent = "(继续说，我在听…)";
        els.userSub.classList.add("eot-waiting");
        if (!state.aiPlaying) setWhoTalking("waiting_eot");
      }
      break;
    }

    case "assistant_transcript":
      if (evt.final) {
        state.assistantFinalText = evt.text;
        state.assistantStreamingText = "";
        els.assistantText.textContent = evt.text;
        els.assistantSub.textContent = "(完成)";
      } else {
        state.assistantStreamingText = evt.text;
        els.assistantText.textContent = evt.text;
        els.assistantSub.textContent = "(生成中…)";
      }
      break;

    case "assistant_audio_started":
      clearPlaybackAckTimers();
      if (state.activeSources.size > 0) stopAllPlayback();
      state.activeAudioTurnId = evt.turnId;
      state.aiPlaying = true;
      state.interrupted = false;
      if (state.interruptedDropCount) {
        log("audio", `上一轮打断后丢弃了 ${state.interruptedDropCount} 个在途 PCM 帧`);
        state.interruptedDropCount = 0;
      }
      state.aiPlaybackStartTime = Date.now();
      state.aecWindow = [];
      state.bargeInHighMs = 0;
      if (state.mixerGain && state.playbackContext) {
        state.mixerGain.gain.cancelScheduledValues(state.playbackContext.currentTime);
        state.mixerGain.gain.setValueAtTime(1.0, state.playbackContext.currentTime);
      }
      setWhoTalking("assistant");
      accumulateAiPlayback();
      state.aiPlaybackStartTs = Date.now();
      const coldMult = coldStartMultiplier();
      log("audio", `AI 开始说话（turn=${evt.turnId}，冷启动系数 ×${coldMult.toFixed(2)}，累计播放 ${(state.totalAiPlaybackMs / 1000).toFixed(1)}s）`);
      break;

    case "assistant_audio_segment_end":
      schedulePlaybackProgress(evt);
      break;

    case "assistant_audio_stopped": {
      if (evt.turnId !== state.activeAudioTurnId) {
        log("audio", `忽略旧音频停止事件 turn=${evt.turnId}`);
        break;
      }
      if (evt.reason === "interrupted") {
        clearPlaybackAckTimers();
        stopAllPlayback();
        accumulateAiPlayback();
        state.aiPlaying = false;
        state.interrupted = true;
        if (state.whoTalking === "assistant") setWhoTalking("user");
        log("audio", `AI 已中断 (turn=${evt.turnId})`);
        break;
      }
      if (state.playbackContext) {
        const remainingMs = Math.max(0, (state.nextPlayTime - state.playbackContext.currentTime) * 1000);
        log("audio", `TTS 发完 (turn=${evt.turnId})，loopback 还在播 ~${Math.round(remainingMs)}ms`);
        if (state.playbackCompletionTimer) clearTimeout(state.playbackCompletionTimer);
        const expectedTurnId = evt.turnId;
        state.playbackCompletionTimer = setTimeout(() => {
          state.playbackCompletionTimer = null;
          if (state.interrupted || expectedTurnId !== state.activeAudioTurnId) return;
          accumulateAiPlayback();
          state.aiPlaying = false;
          if (state.whoTalking === "assistant") setWhoTalking(null);
          if (state.socket?.readyState === WebSocket.OPEN) {
            state.socket.send(JSON.stringify({ type: "playback_completed", turnId: expectedTurnId }));
            log("audio", `loopback 播放完毕，已 ACK turn=${expectedTurnId}`);
          }
        }, remainingMs + 50);
      } else {
        state.aiPlaying = false;
        if (state.whoTalking === "assistant") setWhoTalking(null);
      }
      break;
    }

    case "barge_in_ack":
      log("event", `服务端确认 barge-in (turn=${evt.turnId})`);
      break;

    case "log":
      log(evt.source || "log", evt.message, evt.raw, evt.level);
      break;

    case "error":
      log("error", `[${evt.code}] ${evt.message}`);
      break;

    case "ended":
      log("warn", `会话结束 reason=${evt.reason}`);
      teardownAudio();
      setSessionState("closed");
      break;

    default:
      log("info", `未知事件: ${evt.type}`, evt);
  }
}

// ============ 开始 / 结束 ============
async function startSession() {
  try {
    teardownAudio();
    if (state.socket) {
      try { state.socket.close(); } catch { /* noop */ }
      state.socket = null;
    }
    state.userFinalText = "";
    state.userStreamingText = "";
    state.assistantFinalText = "";
    state.assistantStreamingText = "";
    els.userText.textContent = "";
    els.userSub.textContent = "(等待说话…)";
    els.assistantText.textContent = "";
    els.assistantSub.textContent = "(等待回复…)";

    setSessionState("connecting");
    log("info", "初始化音频（需要用户手势）");
    connectWs();
    await waitForOpen(state.socket);
    await setupOutput(); // 先建 loopback，再开麦（让 AEC 参考就位）
    await setupInput();
    state.bufferReportTimer = setInterval(() => {
      if (state.socket?.readyState !== WebSocket.OPEN || !state.playbackContext) return;
      const bufferMs = Math.max(0, (state.nextPlayTime - state.playbackContext.currentTime) * 1000);
      state.socket.send(JSON.stringify({ type: "buffer_level", ms: Math.round(bufferMs) }));
    }, 200);
    // 20s 应用层 ping 保活，防止移动浏览器或反向代理静默断连
    state.wsPingTimer = setInterval(() => {
      if (state.socket?.readyState !== WebSocket.OPEN) return;
      try {
        state.socket.send(JSON.stringify({ type: "ping" }));
      } catch { /* noop */ }
    }, 20_000);
    state.socket.send(JSON.stringify({ type: "client_ready", micProfile: state.micProfile }));
    log("info", "浏览器音频链路就绪，已发送 client_ready，等待会话激活");
  } catch (err) {
    log("error", `启动失败: ${err.message}`);
    try { state.socket?.close(); } catch { /* noop */ }
    state.socket = null;
    setSessionState("error");
    teardownAudio();
  }
}

function waitForOpen(socket) {
  return new Promise((resolve, reject) => {
    if (socket.readyState === WebSocket.OPEN) return resolve();
    const timer = setTimeout(() => reject(new Error("WebSocket 连接超时")), 5000);
    socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("WebSocket 错误")); }, { once: true });
  });
}

function stopSession() {
  if (state.holdToTalkActive) setHoldToTalk(false);
  if (state.socket?.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify({ type: "stop" }));
  }
  log("info", "用户请求结束语音会话");
}

async function onOrbClick() {
  if (["idle", "closed", "error"].includes(state.sessionState)) {
    await startSession();
  } else if (state.sessionState === "active") {
    stopSession();
  }
}

function sendText(text) {
  if (!text.trim()) return;
  if (state.socket?.readyState !== WebSocket.OPEN) {
    log("warn", "WebSocket 未连接，无法发送文字");
    return;
  }
  if (state.aiPlaying) {
    accumulateAiPlayback();
    state.interrupted = true;
    state.bargeInHighMs = 0;
    clearPlaybackAckTimers();
    stopAllPlayback();
    if (state.mixerGain && state.playbackContext) {
      state.mixerGain.gain.cancelScheduledValues(state.playbackContext.currentTime);
      state.mixerGain.gain.setValueAtTime(0.0001, state.playbackContext.currentTime);
    }
    state.aiPlaying = false;
  }
  state.socket.send(JSON.stringify({ type: "input_text", text }));
  setWhoTalking("thinking");
  log("event", `发送文字: ${text}`);
}

function teardownAudio() {
  if (state.bufferReportTimer) { clearInterval(state.bufferReportTimer); state.bufferReportTimer = null; }
  if (state.wsPingTimer) { clearInterval(state.wsPingTimer); state.wsPingTimer = null; }
  clearPlaybackAckTimers();
  stopAllPlayback();
  try { state.pc1?.close(); } catch { /* noop */ }
  try { state.pc2?.close(); } catch { /* noop */ }
  state.pc1 = state.pc2 = null;
  state.pcReady = false;
  if (state.audioEl) {
    try {
      state.audioEl.pause();
      state.audioEl.srcObject = null;
    } catch { /* noop */ }
    state.audioEl = null;
  }
  try { state.inputNode?.disconnect(); } catch { /* noop */ }
  try { state.micAnalyser?.disconnect(); } catch { /* noop */ }
  try { state.outAnalyser?.disconnect(); } catch { /* noop */ }
  try { state.mixerGain?.disconnect(); } catch { /* noop */ }
  try { state.mediaStreamDest?.disconnect(); } catch { /* noop */ }
  state.mediaStream?.getTracks().forEach((t) => t.stop());
  state.mediaStream = null;
  state.inputNode = null;
  state.micAnalyser = null;
  state.outAnalyser = null;
  state.mixerGain = null;
  state.mediaStreamDest = null;
  state.micContext?.close().catch(() => {});
  state.playbackContext?.close().catch(() => {});
  state.micContext = null;
  state.playbackContext = null;
  state.aiPlaying = false;
  state.activeAudioTurnId = null;
  state.interrupted = false;
  state.interruptedDropCount = 0;
  state.holdToTalkActive = false;
  state.spaceHoldActive = false;
  state.eotState = null;
  state.bargeInHighMs = 0;
  state.aecWindow = [];
  state.ambientRmsWindow = [];
  state.noisyPreRoll = [];
  state.noisySpeechConsecutiveMs = 0;
  state.noisyGateOpenUntil = 0;
  state.noisyGateLastOpen = state.micProfile !== "noisy";
  state.speechActivityHighMs = 0;
  state.lastSpeechActivitySentAt = 0;
  state.totalAiPlaybackMs = 0;
  state.aiPlaybackStartTs = 0;
  state.micGateLastRms = 0;
  state.whoTalking = null;
  els.holdToTalk?.classList.remove("holding");
  els.userSub?.classList.remove("eot-waiting");
  els.micMeter.classList.remove("open", "gated");
  els.micMeter.style.width = "0%";
  els.outMeter.style.width = "0%";
}

function float32ToInt16(float32) {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function isEditableTarget(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

// ============ 绑定 ============
els.orb.addEventListener("click", onOrbClick);
els.profileQuiet?.addEventListener("click", () => setMicProfile("quiet"));
els.profileNoisy?.addEventListener("click", () => setMicProfile("noisy"));

if (els.holdToTalk) {
  const startHold = (e) => {
    if (els.holdToTalk.disabled) return;
    e.preventDefault();
    setHoldToTalk(true);
  };
  const endHold = () => {
    if (state.holdToTalkActive) setHoldToTalk(false);
  };
  els.holdToTalk.addEventListener("pointerdown", startHold);
  els.holdToTalk.addEventListener("pointerup", endHold);
  els.holdToTalk.addEventListener("pointercancel", endHold);
  els.holdToTalk.addEventListener("pointerleave", endHold);
  window.addEventListener("blur", endHold);
}

window.addEventListener("keydown", (e) => {
  if (e.code !== "Space" || e.repeat || isEditableTarget(e.target)) return;
  if (state.sessionState !== "active") return;
  e.preventDefault();
  state.spaceHoldActive = true;
  setHoldToTalk(true);
});

window.addEventListener("keyup", (e) => {
  if (e.code !== "Space" || !state.spaceHoldActive) return;
  e.preventDefault();
  state.spaceHoldActive = false;
  setHoldToTalk(false);
});

els.rawToggle.addEventListener("change", (e) => { state.showRaw = e.target.checked; });
els.clearLog.addEventListener("click", () => { els.log.innerHTML = ""; });
els.textForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = els.textInput.value;
  els.textInput.value = "";
  sendText(text);
});

window.addEventListener("beforeunload", () => {
  state.destroyed = true;
  teardownAudio();
  try { state.socket?.close(); } catch { /* noop */ }
});

// ============ 启动 ============
updateProfileUi();
loadCapability();
setSessionState("idle");
log("info", "页面就绪。点击圆圈开始语音对话；支持自适应中文 EOT、抗噪近场门限与按住长发言（Space）。");
