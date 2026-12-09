/**
 * app.js — VoxKit 浏览器全双工音频客户端。
 *
 * 核心设计：
 *   - TTS PCM 经 **WebRTC loopback** 播放：
 *       PCM → AudioBufferSourceNode → mixerGain → MediaStreamDestination
 *            → pc1 → pc2 → <audio> 外放
 *     浏览器把 pc2 的远端轨道当作 AEC 参考信号，自动从常开麦克风里消除外放回声。
 *   - 麦克风常开、AEC 兜底，无需 micMuted 半双工门控。
 *   - 打断检测运行在 AudioWorklet 真实音频帧节拍上（与屏幕刷新率解耦），
 *     采用「滑动窗口 P75 自适应基线 × AEC 冷启动衰减系数」双因子阈值。
 *   - 打断截断：mixerGain.gain=0.0001 立即切断 loopback 输入 → pc2 瞬间静音。
 *
 * 浏览器 → 服务端：
 *   binary  = PCM16 16kHz（麦克风常开，AEC 后持续上行）
 *   text    = client_ready | user_speech_started | input_text | buffer_level |
 *             playback_progress | playback_completed | stop | ping
 * 服务端 → 浏览器：
 *   binary  = PCM16 24kHz（TTS 下行，经 loopback 播放）
 *   text    = 事件（字幕 / 音频状态 / segment_end / 打断 ACK / 日志 / 错误 / 结束）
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

const APP_VERSION = "v1.0-voxkit";
console.log(`[app.js] ${APP_VERSION} loaded`);

const INPUT_SAMPLE_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;
const AEC_WINDOW_DURATION_MS = 1600;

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
  activeSources: new Set(),
  nextPlayTime: 0,

  // WebRTC loopback（AEC 关键）
  mixerGain: null,         // TTS → MediaStreamDestination 的总增益（打断时置极小值）
  mediaStreamDest: null,   // loopback 输入
  pc1: null, pc2: null,
  audioEl: null,           // 播放 pc2 远端流的 <audio>
  pcReady: false,

  sessionState: "idle",
  whoTalking: null,
  aiPlaying: false,
  aiPlaybackStartTime: 0,
  activeAudioTurnId: null,
  interrupted: false,
  interruptedDropCount: 0,
  playbackCompletionTimer: null,
  playbackProgressTimers: new Set(),
  bufferReportTimer: null,

  // 浏览器侧自适应 RMS 打断（按 AudioWorklet 真实音频帧持续时间判定）
  bargeInRmsThreshold: 0.12,   // 静态下限（残余很小时兜底）
  bargeInMinPlaybackMs: 1000,  // grace 期，同时是 AEC 残余校准期
  bargeInFramesNeeded: 6,      // 连续帧数（乘以 bargeInFrameMs = 所需持续时长）
  bargeInFrameMs: 40,          // 单帧时长基线（ms，从 capability 读）
  bargeInHighMs: 0,            // 当前连续超阈值累计时长（ms）
  // AEC 残留自适应（滑动窗口，覆盖最近 ~1.6s 真实音频帧）
  aecWindow: [],
  aecResidualMultiplier: 1.8,  // 动态阈值 = max(静态, P75×此值)（从 capability 读）
  coldstartInitialBoost: 3.0,  // 冷启动起始倍数（从 capability 读）
  coldstartTauMs: 6000,        // 冷启动时间常数 ms（从 capability 读）
  // AEC 冷启动累计播放时长
  totalAiPlaybackMs: 0,
  aiPlaybackStartTs: 0,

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

// ============ 状态机 ============
function setSessionState(s) {
  state.sessionState = s;
  const labelMap = {
    idle: "未连接",
    connecting: "正在建立 WebRTC loopback + 连接 Fun-ASR…",
    active: "语音会话进行中（麦克风常开 · AEC 兜底）",
    closed: "会话已结束",
    error: "出错",
  };
  els.stateText.textContent = labelMap[s] || s;
  els.stateDot.className = "state-dot " + (s === "idle" ? "" : s);
  els.stateDot.dataset.state = s;
  els.stateDot.dataset.talking = state.whoTalking || "";

  els.orb.classList.remove("active", "user-talking", "assistant-talking");
  if (s === "active") {
    els.orb.classList.add("active");
    if (state.whoTalking === "user") els.orb.classList.add("user-talking");
    if (state.whoTalking === "assistant") els.orb.classList.add("assistant-talking");
  }
  els.orb.disabled = s === "connecting";
  els.orbIcon.textContent = s === "active" ? "■" : "▶";

  if (s === "idle") els.orbLabel.textContent = "点击开始语音对话";
  else if (s === "active") els.orbLabel.textContent = "点击圆圈结束语音";
  else if (s === "connecting") els.orbLabel.textContent = "建立连接中…";
  else if (s === "closed") els.orbLabel.textContent = "已结束，可重新开始";
}

function setWhoTalking(who) {
  state.whoTalking = who;
  setSessionState(state.sessionState);
  els.activity.textContent = who === "user" ? "🎤 用户说话中" : who === "assistant" ? "🔊 AI 说话中" : "";
}

// ============ 音频：输入（麦克风常开，AEC 后持续上行） ============
async function setupInput() {
  state.micContext = new AudioContext({ sampleRate: INPUT_SAMPLE_RATE });
  if (state.micContext.state === "suspended") await state.micContext.resume();

  // echoCancellation=true 是 AEC 的入口；浏览器会用 pc2 远端流作为参考。
  state.mediaStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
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
    // 麦克风常开、直接上行。AEC 已在外放期消除 AI 回声，无需门控/静音替换。
    const float32 = ev.data;
    const rms = computeFloat32Rms(float32);
    state.micGateLastRms = rms;
    const sampleRate = state.micContext?.sampleRate || INPUT_SAMPLE_RATE;
    const frameDurationMs = (float32.length / sampleRate) * 1000;
    checkBargeIn(rms, frameDurationMs);
    const pcm16 = float32ToInt16(float32);
    state.socket.send(pcm16.buffer);
  };

  log("audio", `输入就绪 @ ${state.micContext.sampleRate}Hz，AEC=on，麦克风常开`);
}

// ============ 音频：输出（WebRTC loopback，AEC 关键） ============
async function setupOutput() {
  state.playbackContext = new AudioContext({ sampleRate: OUTPUT_SAMPLE_RATE });
  if (state.playbackContext.state === "suspended") await state.playbackContext.resume();

  // TTS 播放链：
  //   BufferSource → mixerGain → MediaStreamDestination → pc1 → pc2 → <audio> → 扬声器
  // mixerGain=0.0001 时切断 loopback 输入，pc2 立即静音（打断截断）。
  state.mixerGain = state.playbackContext.createGain();
  state.mixerGain.gain.value = 1.0;
  state.mediaStreamDest = state.playbackContext.createMediaStreamDestination();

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
  const samples = view.byteLength / 2;
  if (samples === 0) return;
  const audioBuffer = ctx.createBuffer(1, samples, OUTPUT_SAMPLE_RATE);
  const channel = audioBuffer.getChannelData(0);
  for (let i = 0; i < samples; i++) channel[i] = view.getInt16(i * 2, true) / 32768;
  const src = ctx.createBufferSource();
  src.buffer = audioBuffer;
  src.connect(state.mixerGain); // → MediaStreamDestination → pc1 → pc2 → <audio>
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
// 两个机制叠加：
//   1. 滑动窗口 P75 实时跟踪 AEC 残留（覆盖最近 ~1.6s 真实音频帧）。
//      动态阈值 = max(静态下限, 窗口 P75 × multiplier)。AEC 残留大 → P75 高 → 阈值抬高；残留小 → 阈值低。
//   2. AEC 冷启动系数：开场几秒 AEC 未收敛，残留大且不稳，对阈值乘 (1 + initialBoost × exp(-t/tau))。

/** 累计 AI 播放时长（AEC 只在远端有音频时学习，所以按播放时长而非会话时长） */
function accumulateAiPlayback() {
  if (state.aiPlaybackStartTs) {
    state.totalAiPlaybackMs += Date.now() - state.aiPlaybackStartTs;
    state.aiPlaybackStartTs = 0;
  }
}

/** AEC 冷启动系数（按累计 AI 播放时长指数衰减） */
function coldStartMultiplier() {
  const currentTurnMs = state.aiPlaybackStartTs ? (Date.now() - state.aiPlaybackStartTs) : 0;
  const totalMs = state.totalAiPlaybackMs + currentTurnMs;
  return 1 + state.coldstartInitialBoost * Math.exp(-totalMs / state.coldstartTauMs);
}

/** 数组 P75（第 75 百分位）。用 P75 而非 max：真人插话是峰值，P75 不被单次峰值带偏，能反映持续的 AEC 残留背景。 */
function percentile75(arr) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length * 0.75)];
}

function checkBargeIn(rms, frameDurationMs) {
  if (!state.aiPlaying || state.interrupted || state.sessionState !== "active") {
    state.bargeInHighMs = 0;
    return;
  }
  const sinceStart = Date.now() - state.aiPlaybackStartTime;

  // 滑动窗口按真实音频时长（~1.6s）定容，避免随屏幕刷新率漂移
  const windowGoal = Math.max(10, Math.round(AEC_WINDOW_DURATION_MS / Math.max(1, frameDurationMs)));
  state.aecWindow.push(rms);
  while (state.aecWindow.length > windowGoal) state.aecWindow.shift();

  // grace 期：填窗口，但不检测打断
  if (sinceStart < state.bargeInMinPlaybackMs) {
    state.bargeInHighMs = 0;
    return;
  }

  // 动态阈值 = max(静态下限, 窗口 P75 × multiplier) × 冷启动系数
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
  accumulateAiPlayback(); // AI 外放停止，计入 AEC 收敛累计
  const stoppedCount = state.activeSources.size;
  state.interrupted = true;
  state.interruptedDropCount = 0;
  state.bargeInHighMs = 0;
  clearPlaybackAckTimers();
  stopAllPlayback();
  // 切断 loopback 输入 → pc2 无流 → <audio> 立即静音（比 stop() 更可靠）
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
  return Math.sqrt(sum / float32.length);
}

function meterLoop() {
  if (state.destroyed) return;
  if (state.micAnalyser) {
    const rms = state.micGateLastRms || computeRms(state.micAnalyser);
    els.micMeter.style.width = Math.min(100, rms * 400) + "%";
    if (els.micRms) els.micRms.textContent = `rms=${rms.toFixed(3)}`;
    if (state.aiPlaying && rms > state.bargeInRmsThreshold) {
      els.vadIndicator.classList.add("active");
    } else {
      els.vadIndicator.classList.remove("active");
    }
  }
  requestAnimationFrame(meterLoop);
}
requestAnimationFrame(meterLoop);

// ============ WebSocket ============
function connectWs() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${proto}//${location.host}/ws`);
  socket.binaryType = "arraybuffer";
  state.socket = socket;

  socket.onopen = () => log("info", "WebSocket 已连接");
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
      log("event", `会话就绪 sessionId=${evt.sessionId}`);
      break;

    case "user_transcript":
      if (evt.final) {
        state.userFinalText = evt.text;
        state.userStreamingText = "";
        els.userText.textContent = evt.text;
        els.userSub.textContent = `(最终句 #${evt.sentenceId ?? "?"})`;
        setWhoTalking("user");
        log("event", `用户(终): ${evt.text}`);
      } else {
        state.userStreamingText = evt.text;
        els.userText.textContent = state.userFinalText ? state.userFinalText + " " + evt.text : evt.text;
        els.userSub.textContent = `(临时字幕 #${evt.sentenceId ?? "?"})`;
      }
      break;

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
      // 重置 AEC 滑动窗口（每轮重新填）
      state.aecWindow = [];
      state.bargeInHighMs = 0;
      // 恢复 mixerGain（打断时被设为极小值）
      if (state.mixerGain && state.playbackContext) {
        state.mixerGain.gain.cancelScheduledValues(state.playbackContext.currentTime);
        state.mixerGain.gain.setValueAtTime(1.0, state.playbackContext.currentTime);
      }
      setWhoTalking("assistant");
      // 累加上一轮播放（如果是新轮抢占上一轮），并开启本轮计时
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
        accumulateAiPlayback(); // interrupted：AI 外放停止
        state.aiPlaying = false;
        state.interrupted = true;
        if (state.whoTalking === "assistant") setWhoTalking("user");
        log("audio", `AI 已中断 (turn=${evt.turnId})`);
        break;
      }
      // completed：等 Web Audio 队列真正播完，再发带 turnId 的 ACK。
      if (state.playbackContext) {
        const remainingMs = Math.max(0, (state.nextPlayTime - state.playbackContext.currentTime) * 1000);
        log("audio", `TTS 发完 (turn=${evt.turnId})，loopback 还在播 ~${Math.round(remainingMs)}ms`);
        if (state.playbackCompletionTimer) clearTimeout(state.playbackCompletionTimer);
        const expectedTurnId = evt.turnId;
        state.playbackCompletionTimer = setTimeout(() => {
          state.playbackCompletionTimer = null;
          if (state.interrupted || expectedTurnId !== state.activeAudioTurnId) return;
          accumulateAiPlayback(); // 正常播完队列，计入 AEC 收敛累计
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
    // 明确通知服务端浏览器音轨与 WebRTC loopback 已就绪，避免开场音频竞态丢失
    state.socket.send(JSON.stringify({ type: "client_ready" }));
    log("info", "浏览器音频链路就绪，已发送 client_ready，等待会话激活");
  } catch (err) {
    log("error", `启动失败: ${err.message}`);
    try { state.socket?.close(); } catch { /* noop */ }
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
  state.socket.send(JSON.stringify({ type: "input_text", text }));
  log("event", `发送文字: ${text}`);
}

function teardownAudio() {
  if (state.bufferReportTimer) { clearInterval(state.bufferReportTimer); state.bufferReportTimer = null; }
  clearPlaybackAckTimers();
  stopAllPlayback();
  try { state.pc1?.close(); } catch { /* noop */ }
  try { state.pc2?.close(); } catch { /* noop */ }
  state.pc1 = state.pc2 = null;
  state.pcReady = false;
  try { state.inputNode?.disconnect(); } catch { /* noop */ }
  try { state.micAnalyser?.disconnect(); } catch { /* noop */ }
  try { state.mixerGain?.disconnect(); } catch { /* noop */ }
  try { state.mediaStreamDest?.disconnect(); } catch { /* noop */ }
  state.mediaStream?.getTracks().forEach((t) => t.stop());
  state.mediaStream = null;
  state.inputNode = null;
  state.micAnalyser = null;
  state.mixerGain = null;
  state.mediaStreamDest = null;
  state.micContext?.close().catch(() => {});
  state.playbackContext?.close().catch(() => {});
  state.micContext = null;
  state.playbackContext = null;
  state.aiPlaying = false;
  state.activeAudioTurnId = null;
  state.interrupted = false;
  state.bargeInHighMs = 0;
  state.totalAiPlaybackMs = 0;
  state.aiPlaybackStartTs = 0;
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

// ============ 绑定 ============
els.orb.addEventListener("click", onOrbClick);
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
loadCapability();
setSessionState("idle");
log("info", "页面就绪。点击圆圈开始语音对话。麦克风常开 + WebRTC loopback AEC，不戴耳机也不会回声。");
