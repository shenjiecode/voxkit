/**
 * index.ts — VoxKit HTTP + WebSocket 服务入口。
 *
 * 浏览器侧通过 WebRTC loopback AEC 实现免耳机回声消除、自适应打断与抗噪近场门限；
 * 服务端负责 Fun-ASR + 自适应中文 EOT + VoiceAgent + CosyVoice 流式级联与会话编排。
 *
 *   http server  ──  静态文件 / API  ──►  public/
 *   ws server    ──  /ws             ──►  VoiceSession
 *
 * 启动：npm run dev（tsx watch server/index.ts）
 * 默认端口：7210
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { loadConfig } from "./config.js";
import { VoiceSession, type MicProfile } from "./voice-session.js";

// Node 22+ 原生加载 .env（零依赖；文件不存在时静默跳过）
try { (process as any).loadEnvFile?.(); } catch { /* no .env */ }

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../public");

const config = loadConfig();
const activeSessions = new Set<VoiceSession>();

const server = http.createServer((req, res) => {
  const urlPath = (req.url ?? "/").split("?")[0];

  if (urlPath === "/health") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(
      JSON.stringify({
        ok: true,
        engine: "voxkit",
        activeSessions: activeSessions.size,
      }),
    );
    return;
  }
  if (urlPath === "/api/capability") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(
      JSON.stringify({
        engine: "voxkit",
        asrModel: config.asrModel,
        asrSampleRate: config.asrSampleRate,
        agentType: config.agentType,
        agentModel: config.agentModel,
        cosyvoiceModel: config.cosyvoiceModel,
        cosyvoiceVoice: config.cosyvoiceVoice,
        dashscopeConfigured: Boolean(config.dashscopeApiKey),
        agentConfigured: Boolean(config.agentApiKey),
        bargeIn: {
          rmsThreshold: config.bargeInRmsThreshold,
          frames: config.bargeInFrames,
          frameMs: config.bargeInFrameMs,
          minPlaybackMs: config.bargeInMinPlaybackMs,
        },
        aec: {
          residualMultiplier: config.aecResidualMultiplier,
          coldstartInitialBoost: config.coldstartInitialBoost,
          coldstartTauMs: config.coldstartTauMs,
        },
        noisyGate: {
          floorRms: config.noisyGateFloorRms,
          ambientMultiplier: config.noisyGateAmbientMultiplier,
          preRollMs: config.noisyGatePreRollMs,
          hangoverMs: config.noisyGateHangoverMs,
          speechActivityRmsThreshold: config.speechActivityRmsThreshold,
        },
        eot: {
          completeMs: config.eotCompleteMs,
          mediumMs: config.eotMediumMs,
          incompleteMs: config.eotIncompleteMs,
          monologueBoostMs: config.eotMonologueBoostMs,
          maxWaitMs: config.eotMaxWaitMs,
        },
      }),
    );
    return;
  }
  serveStatic(req, res);
});

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse): void {
  let urlPath = (req.url ?? "/").split("?")[0];
  if (urlPath === "/") urlPath = "/index.html";
  const filePath = path.join(PUBLIC_DIR, urlPath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("forbidden");
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const types: Record<string, string> = {
      ".html": "text/html; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".svg": "image/svg+xml",
      ".ico": "image/x-icon",
    };
    res.writeHead(200, {
      "content-type": types[ext] ?? "application/octet-stream",
      // 防止浏览器缓存旧版 app.js/css（调试阶段需要每次加载最新）
      "cache-control": "no-store, no-cache, must-revalidate",
      "pragma": "no-cache",
    });
    res.end(data);
  });
}

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 64 * 1024 });

wss.on("connection", (socket, req) => {
  const parsedUrl = new URL(req.url ?? "/ws", `http://${req.headers.host ?? "localhost"}`);
  const micProfileParam = parsedUrl.searchParams.get("micProfile");
  const micProfile: MicProfile = micProfileParam === "noisy" ? "noisy" : "quiet";

  let session!: VoiceSession;
  session = new VoiceSession(socket, config, {
    micProfile,
    onClosed: () => activeSessions.delete(session),
  });
  activeSessions.add(session);
  console.log(`[voice-session] ${session.id} connected (micProfile=${micProfile}, active=${activeSessions.size})`);

  socket.on("message", (data, isBinary) => {
    session.onBrowserMessage(data as Buffer, isBinary);
  });
  socket.on("close", () => {
    session.onBrowserClose();
    activeSessions.delete(session);
    const durationSec = ((Date.now() - session.createdAt) / 1000).toFixed(1);
    console.log(
      `[voice-session] ${session.id} closed (reason=${session.lastCloseReason}, durationSec=${durationSec}, active=${activeSessions.size})`,
    );
  });
  socket.on("error", (err) => {
    console.error(`[voice-session] ${session.id} socket error:`, err.message);
  });

  void session.start().catch((err) => {
    console.error(`[voice-session] ${session.id} start failed:`, err);
    activeSessions.delete(session);
  });
});

server.listen(config.port, () => {
  console.log("─".repeat(64));
  console.log(" voxkit · 浏览器双工语音框架");
  console.log("─".repeat(64));
  console.log(`  HTTP  : http://localhost:${config.port}`);
  console.log(`  WS    : ws://localhost:${config.port}/ws`);
  console.log(`  ASR   : ${config.asrModel} @ ${config.asrSampleRate}Hz (max_silence=${config.asrMaxSentenceSilenceMs}ms, noise=${config.asrSpeechNoiseThreshold}/${config.asrNoisySpeechNoiseThreshold})`);
  console.log(`  EOT   : complete=${config.eotCompleteMs}ms, medium=${config.eotMediumMs}ms, incomplete=${config.eotIncompleteMs}ms (+${config.eotMonologueBoostMs}ms, cap=${config.eotMaxWaitMs}ms)`);
  console.log(`  Agent : ${config.agentType} (${config.agentModel})`);
  console.log(`  TTS   : ${config.cosyvoiceModel} (voice=${config.cosyvoiceVoice})`);
  console.log(`  DashScope : ${config.dashscopeApiKey ? "✅" : "❌"}  Agent Key : ${config.agentApiKey ? "✅" : "❌"}`);
  console.log("─".repeat(64));
});

// 快速退出：收到信号后尝试关闭活跃会话和 server，300ms 后强制退出。
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("\n正在关闭…");
  for (const session of [...activeSessions]) {
    session.forceClose("server_shutdown");
  }
  try { server.close(); } catch { /* noop */ }
  try { wss.close(); } catch { /* noop */ }
  setTimeout(() => process.exit(0), 300).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
