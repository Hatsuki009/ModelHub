# Changelog

All notable changes to **ModelHub** will be documented in this file.

## [0.2.0] - 2026-12-03

### 新增（Added）
- **首次使用自动开页 + 图形化启动向导**：首次运行 `npm start` 自动在默认浏览器打开本地管理台，并弹出可视化向导一键勾选配置「系统开机自启」「终端 CLI 伴随启动」「DSH 启动脚本伴随启动」。
- **跨平台开机静默自启**：支持 Windows Startup 静默 VBS（零黑框、防重复启动）、macOS LaunchAgent 与 Linux systemd user unit，可在设置页可视化一键开关或通过 `scripts/setup-autostart.mjs` 管理。
- **多工具伴随启动（DSH / Codex / Claude 等）**：
  - 新增 `scripts/ensure-modelhub.mjs` 防重复后台确保运行器与 `scripts/with-modelhub.mjs` 通用 CLI 伴随包装器；
  - 支持给 PowerShell / Bash / Zsh 注入可无痕卸载的伴随启动标记块，在终端执行 `dsh` / `codex` / `claude` 等命令时自动静默确保 ModelHub 在线；
  - 支持给 DSH / QQ-Bridge 桌面启动脚本自动备份并挂载静默伴随启动。
- **DSH 全量统一网关提供商同步**：一键将 ModelHub 所有逻辑别名、已启用供应商模型及工作区路由入口同步至 DSH 的 `modelhub` 提供商，所有请求一致经由本地网关转发与记账。
- **QQ-Bridge 线路托管与活跃会话模型对照**：支持一键迁移 `qq-bridge` 主备链至 ModelHub 逻辑别名（保留终极兜底与一键无损还原），并在界面顶部实时展示 QQ 活跃会话对应 DSH 当前模型与解析主路线。
- **AI Agent 一键部署提示词**：在 `README.md` 与本地管理台「多端接入指南」新增可直接复制发给 AI Agent 的一键部署指令。

### 优化与安全（Improved & Security）
- **对 DSH 会话原文件严格只读**：移除界面中改写 `~/.dsh/sessions/*.zstd` 的自动写入入口，彻底杜绝并发写入导致会话日志损坏的风险；新增 `/api/bindings/resolve` 毫秒级 `bindingRevision` 与新会话自动登记支持，供外部桥接通过 DSH 官方接口安全热切换。
- **跨版本 Node 兼容**：`zstd` 能力改为运行时动态探测，保证 Node.js `>= 18` 全版本零依赖稳定运行。
- **自动化测试覆盖扩展**：新增开机自启、伴随启动、DSH 同步与 QQ-Bridge 托管测试，全套测试达到 **17/17 通过**。

---

## [0.1.0] - 2026-12-02

### 初始发布（Initial Release）
- 零外部依赖纯 Node.js ESM 本地 OpenAI 兼容网关（`http://127.0.0.1:3738/v1`，含 `/v1/models`、`/v1/chat/completions` 流式 SSE/非流式与 `/v1/embeddings`）。
- 零构建本地可视化管理台：供应商与脱敏密钥集中管理、一键连通测速与模型拉取、逻辑别名与主备自动切换（Failover）、按月 JSONL 实测 Token/TTFT/来源账本与多端接入指南。
- 客户端 → 工作区 → 会话三级默认模型绑定与本机只读 DSH 供应商一键导入。
