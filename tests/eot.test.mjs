import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

// Node 22/24 原生 TypeScript 类型剥离支持：将 server/ 内相对 .js 映射到 .ts 源码，零构建即可直接 node --test。
if (typeof module.registerHooks === "function") {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        specifier.endsWith(".js") &&
        context.parentURL
      ) {
        const tsCandidate = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
        if (fs.existsSync(fileURLToPath(tsCandidate))) {
          return nextResolve(tsCandidate.href, context);
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

const {
  evaluateChineseEot,
  isStandaloneFiller,
  joinUtteranceSegments,
} = await import("../server/eot.ts");
const { OpenAIChatAgent } = await import("../server/agents/openai-chat-agent.ts");
const { VoiceSession } = await import("../server/voice-session.ts");
const { loadConfig } = await import("../server/config.ts");

test("evaluateChineseEot: complete Chinese questions & statements commit fast (~180ms)", () => {
  const cases = [
    "VoxKit 是开源的吗？",
    "帮我介绍一下它的架构。",
    "它在团队里到底怎么省 token 的？",
    "特别是它抗噪门限是怎么做的？",
    "效果还挺好的。",
    "你是谁？",
  ];
  for (const text of cases) {
    const decision = evaluateChineseEot(text, 1);
    assert.equal(
      decision.classification,
      "complete",
      `expected complete for: ${text} (got ${decision.classification}: ${decision.reason})`,
    );
    assert.equal(decision.waitMs, 180);
  }
});

test("evaluateChineseEot: incomplete Chinese continuation cues & fillers hold long (~1350ms)", () => {
  const cases = [
    "我想问一下，就是那个",
    "我想问一下，就是那个。",
    "我想问一下",
    "因为。",
    "然后，",
    "但是",
    "如果",
    "还有就是",
    "它把数据存在",
    "我想了解一下关于你们开源的",
    "（比如你们的",
    "那个？",
  ];
  for (const text of cases) {
    const decision = evaluateChineseEot(text, 1);
    assert.equal(
      decision.classification,
      "incomplete",
      `expected incomplete for: ${text} (got ${decision.classification}: ${decision.reason})`,
    );
    assert.equal(decision.waitMs, 1350);
  }
});

test("evaluateChineseEot: medium pause punctuation / short lead-ins wait ~650ms", () => {
  const cases = [
    "今天天气不错，",
    "今天天气不错",
    "你好。",
    "介绍一下",
  ];
  for (const text of cases) {
    const decision = evaluateChineseEot(text, 1);
    assert.equal(
      decision.classification,
      "medium",
      `expected medium for: ${text} (got ${decision.classification}: ${decision.reason})`,
    );
    assert.equal(decision.waitMs, 650);
  }
});

test("evaluateChineseEot: monologue momentum adds +350ms when >= 2 segments, capped at 1900ms", () => {
  const incompleteBoosted = evaluateChineseEot("我想问一下，就是那个", 2);
  assert.equal(incompleteBoosted.classification, "incomplete");
  assert.equal(incompleteBoosted.waitMs, 1700);

  const capped = evaluateChineseEot("我想问一下，就是那个", 3, {
    incompleteMs: 1700,
    monologueBoostMs: 400,
    maxWaitMs: 1900,
  });
  assert.equal(capped.waitMs, 1900);

  const completeBoosted = evaluateChineseEot("我想问一下，就是那个，VoxKit 是开源的吗？", 2);
  assert.equal(completeBoosted.classification, "complete");
  assert.equal(completeBoosted.waitMs, 530);
});

test("isStandaloneFiller: drops lone hesitation fillers but preserves valid short answers", () => {
  for (const filler of ["嗯", "嗯。", "啊！", "呃", "哦", "嗯嗯", "   "]) {
    assert.equal(isStandaloneFiller(filler), true, `expected filler: ${filler}`);
  }
  for (const valid of ["好的", "是的", "对", "不是", "行", "VoxKit"]) {
    assert.equal(isStandaloneFiller(valid), false, `expected valid utterance: ${valid}`);
  }
});

test("joinUtteranceSegments: softens spurious ASR period after continuation cues & adds ASCII spacing", () => {
  assert.equal(
    joinUtteranceSegments(["我想问一下，就是那个。", "VoxKit 抗噪模式到底怎么实现的？"]),
    "我想问一下，就是那个，VoxKit 抗噪模式到底怎么实现的？",
  );
  assert.equal(
    joinUtteranceSegments(["帮我介绍一下 VoxKit。", "特别是它怎么防止抢答的？"]),
    "帮我介绍一下 VoxKit。特别是它怎么防止抢答的？",
  );
  assert.equal(
    joinUtteranceSegments(["VoxKit", "v2"]),
    "VoxKit v2",
  );
});

test("OpenAIChatAgent: transactional history never mutates on aborted runTurn and commits delivered text cleanly", async () => {
  const agent = new OpenAIChatAgent({
    baseUrl: "http://127.0.0.1:9",
    apiKey: "test-key",
    model: "test-model",
    systemPrompt: "sys",
    openingPrompt: "open",
  });

  // Aborted before fetch -> zero history mutation
  const abort = new AbortController();
  abort.abort();
  await agent.runTurn({
    userText: "半句话",
    signal: abort.signal,
    onText: () => {},
  });
  assert.equal(agent.getHistory().length, 0);

  // Explicit commit with delivered text only
  agent.commitTurn("帮我介绍一下 VoxKit。特别是它怎么防止抢答的？", "VoxKit 采用自适应中文 EOT 与零损耗拼接。");
  assert.deepEqual(agent.getHistory(), [
    { role: "user", content: "帮我介绍一下 VoxKit。特别是它怎么防止抢答的？" },
    { role: "assistant", content: "VoxKit 采用自适应中文 EOT 与零损耗拼接。" },
  ]);

  // Empty assistant text never pollutes history
  agent.commitTurn("被打断的未听句", "   ");
  assert.equal(agent.getHistory().length, 2);

  // Sliding window keeps <= 20 aligned pairs starting with user
  for (let i = 0; i < 15; i++) {
    agent.commitTurn(`问题 ${i}`, `回答 ${i}`);
  }
  const history = agent.getHistory();
  assert.equal(history.length, 20);
  assert.equal(history[0].role, "user");
  assert.equal(history[history.length - 1].role, "assistant");
});

function createFakeSession(overrides = {}) {
  const sentEvents = [];
  const fakeSocket = {
    OPEN: 1,
    readyState: 1,
    send(payload) {
      if (typeof payload === "string") {
        sentEvents.push(JSON.parse(payload));
      }
    },
    close() {},
  };

  const config = {
    ...loadConfig(),
    dashscopeApiKey: "test-key",
    agentApiKey: "test-key",
    eotCompleteMs: 40,
    eotMediumMs: 90,
    eotIncompleteMs: 180,
    eotMonologueBoostMs: 40,
    eotMaxWaitMs: 240,
    eotHoldReleaseMs: 30,
    eotEarlyBargeInMs: 120,
    eotStitchWindowMs: 400,
    ...overrides,
  };

  const session = new VoiceSession(fakeSocket, config, { micProfile: "quiet" });
  const runs = [];
  const commits = [];
  let releasePendingTurn = null;

  const fakeAgent = {
    async runTurn({ userText, signal, onText }) {
      const entry = { userText, aborted: false };
      runs.push(entry);
      if (overrides.blockTurnUntilRelease) {
        await new Promise((resolve) => {
          const done = () => resolve();
          signal.addEventListener("abort", () => {
            entry.aborted = true;
            done();
          }, { once: true });
          releasePendingTurn = (text) => {
            if (!signal.aborted && text) onText(text);
            done();
          };
        });
        return;
      }
      onText(`回复:${userText ?? "open"}`);
    },
    commitTurn(userText, assistantText) {
      commits.push({ userText, assistantText });
    },
    dispose() {},
  };

  const fakeTts = {
    configured: false,
    async *streamSegments() {},
  };

  // Inject test doubles without opening real external sockets
  session.agent = fakeAgent;
  session.tts = fakeTts;
  session.asrReady = true;
  session.agentReady = true;
  session.clientReady = true;
  session.openingStarted = true;

  return {
    session,
    sentEvents,
    runs,
    commits,
    triggerAsr(text, definite, sentenceId = 1) {
      session.onAsrEvent({
        kind: "sentence",
        sentence: { sentenceId, text, definite },
      });
    },
    sendClientJson(obj) {
      session.onBrowserMessage(Buffer.from(JSON.stringify(obj)), false);
    },
    releaseTurn(text) {
      releasePendingTurn?.(text);
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("VoiceSession: multi-clause paused speech waits on incomplete EOT & stitches into ONE LLM turn", async () => {
  const ctx = createFakeSession();
  ctx.triggerAsr("我想问一下，就是那个", true, 1);

  await sleep(100);
  // Still inside 180ms incomplete EOT window -> MUST NOT have started LLM turn yet
  assert.equal(ctx.runs.length, 0);
  assert.ok(ctx.sentEvents.some((e) => e.type === "eot_status" && e.state === "waiting"));

  // Part 2 arrives before timer expires
  ctx.triggerAsr("VoxKit 抗噪模式", false, 2);
  ctx.triggerAsr("VoxKit 抗噪模式到底怎么实现的？", true, 2);

  await sleep(160);
  assert.equal(ctx.runs.length, 1);
  assert.equal(
    ctx.runs[0].userText,
    "我想问一下，就是那个，VoxKit 抗噪模式到底怎么实现的？",
  );
  ctx.session.forceClose("test_done");
});

test("VoiceSession: thinking-phase soft-rollback aborts Turn 1 silently and stitches Part 1 + Part 2", async () => {
  const ctx = createFakeSession({ blockTurnUntilRelease: true });

  // Part 1 complete -> commits after 40ms and enters thinking (blocked before any audio)
  ctx.triggerAsr("帮我介绍一下 VoxKit。", true, 1);
  await sleep(80);
  assert.equal(ctx.runs.length, 1);
  assert.equal(ctx.runs[0].userText, "帮我介绍一下 VoxKit。");
  assert.equal(ctx.commits.length, 0);

  // User resumes speaking Part 2 during thinking -> soft-rollback Turn 1!
  ctx.triggerAsr("特别是它怎么", false, 2);
  assert.equal(ctx.runs[0].aborted, true);
  assert.equal(ctx.commits.length, 0);

  ctx.triggerAsr("特别是它怎么防止抢答的？", true, 2);
  await sleep(140);

  assert.equal(ctx.runs.length, 2);
  assert.equal(ctx.runs[1].userText, "帮我介绍一下 VoxKit。特别是它怎么防止抢答的？");
  assert.equal(ctx.commits.length, 0);

  ctx.releaseTurn("VoxKit 通过自适应中文 EOT 和思考期软回滚避免抢答。");
  await sleep(20);
  assert.equal(ctx.commits.length, 1);
  assert.equal(ctx.commits[0].userText, "帮我介绍一下 VoxKit。特别是它怎么防止抢答的？");
  ctx.session.forceClose("test_done");
});

test("VoiceSession: eot_hold prevents premature commit across long pauses and commits promptly on release", async () => {
  const ctx = createFakeSession();

  ctx.sendClientJson({ type: "eot_hold", active: true });
  ctx.triggerAsr("帮我介绍一下 VoxKit。", true, 1);
  await sleep(260);
  // Held well past normal completeMs (40ms) -> 0 LLM turns fired!
  assert.equal(ctx.runs.length, 0);

  ctx.triggerAsr("它在嘈杂环境表现怎么样？", true, 2);
  await sleep(120);
  assert.equal(ctx.runs.length, 0);

  // Release hold -> commits promptly (~30ms)
  ctx.sendClientJson({ type: "eot_hold", active: false });
  await sleep(90);
  assert.equal(ctx.runs.length, 1);
  assert.equal(ctx.runs[0].userText, "帮我介绍一下 VoxKit。它在嘈杂环境表现怎么样？");
  ctx.session.forceClose("test_done");
});

test("VoiceSession: standalone single-char filler is ignored when pendingSegments is empty", async () => {
  const ctx = createFakeSession();
  ctx.triggerAsr("嗯。", true, 1);
  ctx.triggerAsr("啊！", true, 2);
  await sleep(120);
  assert.equal(ctx.runs.length, 0);
  ctx.session.forceClose("test_done");
});

test("VoiceSession: user_speech_activity extends EOT wait before ASR partial arrives", async () => {
  const ctx = createFakeSession({ eotCompleteMs: 50, eotMaxWaitMs: 220, eotStitchWindowMs: 220 });
  ctx.triggerAsr("你好。", true, 1); // medium = 90ms
  await sleep(40);
  // Browser detects rising-edge speech activity -> freezes/extends EOT window to 220ms
  ctx.sendClientJson({ type: "user_speech_activity", active: true });
  await sleep(90);
  assert.equal(ctx.runs.length, 0);

  ctx.triggerAsr("帮我查一下今天天气。", true, 2);
  await sleep(140);
  assert.equal(ctx.runs.length, 1);
  assert.equal(ctx.runs[0].userText, "你好，帮我查一下今天天气。");
  ctx.session.forceClose("test_done");
});

test("VoiceSession: early-speaking barge-in soft-rolls back & stitches; late barge-in commits delivered text only", async () => {
  // Case 1: Early speaking (< eotEarlyBargeInMs) -> soft-rollback + 0 history mutation + stitch
  const early = createFakeSession({ blockTurnUntilRelease: true, eotEarlyBargeInMs: 1200, eotStitchWindowMs: 1000 });
  early.triggerAsr("帮我介绍一下 VoxKit。", true, 1);
  await sleep(80);
  assert.equal(early.runs.length, 1);
  // Simulate audio just started 100ms ago (0 segments delivered)
  early.session.audioStartedForTurn = true;
  early.session.audioStartedAt = Date.now() - 100;
  early.session.deliveredSegmentsCount = 0;

  early.sendClientJson({ type: "user_speech_started" });
  assert.equal(early.commits.length, 0);

  // User finishes thought within stitch window -> merged into ONE turn
  early.triggerAsr("它怎么支持自定义 Agent？", true, 2);
  await sleep(140);
  assert.equal(early.runs.length, 2);
  assert.equal(early.runs[1].userText, "帮我介绍一下 VoxKit。它怎么支持自定义 Agent？");
  early.session.forceClose("test_done");

  // Case 2: Late speaking (>= eotEarlyBargeInMs + 1 segment delivered) -> commits ONLY delivered segment
  const late = createFakeSession({ blockTurnUntilRelease: true, eotEarlyBargeInMs: 120 });
  late.triggerAsr("介绍一下回声消除。", true, 1);
  await sleep(80);
  const activeTurnId = late.session.turnId;
  late.session.audioStartedForTurn = true;
  late.session.audioStartedAt = Date.now() - 2600;
  late.session.generatedTextForTurn = "VoxKit 通过浏览器内 WebRTC 自环消除回声。第二句还没来得及播报。";
  late.session.audioSegments.set(1, { turnId: activeTurnId, text: "VoxKit 通过浏览器内 WebRTC 自环消除回声。", delivered: false });
  late.session.audioSegments.set(2, { turnId: activeTurnId, text: "第二句还没来得及播报。", delivered: false });

  // Browser acks only segment 1 before barge-in
  late.sendClientJson({ type: "playback_progress", turnId: activeTurnId, segmentId: 1 });
  late.sendClientJson({ type: "user_speech_started" });

  assert.equal(late.commits.length, 1);
  assert.equal(late.commits[0].userText, "介绍一下回声消除。");
  assert.equal(late.commits[0].assistantText, "VoxKit 通过浏览器内 WebRTC 自环消除回声。");
  late.session.forceClose("test_done");
});

test("VoiceSession: responds to ping with pong, tracks lastCloseReason, and resets buffers on close", () => {
  const ctx = createFakeSession();
  ctx.sendClientJson({ type: "ping" });
  assert.ok(ctx.sentEvents.some((e) => e.type === "pong"));

  ctx.triggerAsr("我想问一下，就是那个", true, 1);
  ctx.session.forceClose("user_stop");

  assert.equal(ctx.session.lastCloseReason, "user_stop");
  assert.equal(ctx.session.isActive, false);
  assert.deepEqual(ctx.session.pendingSegments, []);
  assert.equal(ctx.session.currentPartialText, "");
  assert.equal(ctx.session.earlyRollbackStash, null);
  assert.equal(ctx.session.audioSegments.size, 0);
});

test("loadConfig: ships balanced trimmed EOT and Fun-ASR silence defaults", () => {
  const cfg = loadConfig();
  assert.equal(cfg.asrMaxSentenceSilenceMs, 650);
  assert.equal(cfg.eotCompleteMs, 180);
  assert.equal(cfg.eotMediumMs, 650);
  assert.equal(cfg.eotIncompleteMs, 1350);
  assert.equal(cfg.eotMonologueBoostMs, 350);
  assert.equal(cfg.eotMaxWaitMs, 1900);
});
