# agent-runtime 示例 — 接入可打包 Agent 运行时

这个可选示例展示如何将外部的 Agent Runtime（带 `loadAgentPackage` / `createSession` / `runTurn` 的打包式 agent 运行时）适配到 VoxKit 的 `VoiceAgent` 接口。

> 注意：核心 VoxKit 仅依赖 `ws`，不内置任何私有 runtime 包。如需使用此示例，请自行安装对应的 runtime 依赖并在 `server/agents/voice-agent.ts` 的 `createVoiceAgent` 工厂中注册自定义 `case`。
