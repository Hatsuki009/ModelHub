# Changelog

All notable changes to **ModelHub** will be documented in this file.

## [0.3.1] - 2026-12-05

### 优化与新增（Improved & Added）
- **Windows 完全无黑框静默启动**：通过 `scripts/launch-modelhub-silent.vbs` 与最小化快捷方式启动，彻底消除控制台闪烁窗口，后台稳定常驻。
- **多 Bot / 记忆核反代零侵入接管模式**：支持通过原生逻辑别名 + 主备 Failover 链无缝串联本地记忆反代（如 `fishmem` `/p/<personaId>/s/<sessionId>/v1`）与云端上游，实现单向无环路由与反代离线毫秒级自动直连降级，不侵入任何客户端插件源码。

---

## [0.3.0] - 2026-12-03

### 新增（Added）
- **静态加密保险库（AES-256-GCM + Windows DPAPI + 权限收紧）**：
  - 新增 `src/vault.mjs`：`data/providers.json` 中的所有 `apiKey` 与 `data/settings.json` 中的 `localTokens` 均以 AES-256-GCM 密文落盘（`enc:v1:...`），磁盘不再出现任何明文密钥；
  - Windows 下主密钥自动经 `ProtectedData` (`CurrentUser` DPAPI) 封存至 `data/.vault.key`，POSIX 与 Windows 同步收紧敏感目录与文件权限；
  - 100% 向下兼容旧版明文配置文件，首次加载自动透明加密迁移。
- **可选本地主密码登录系统**：
  - 新增 `/api/auth/{status,login,logout,setup,change-password,disable}` 与前端全屏毛玻璃解锁界、顶栏 `🔒 锁定` 按钮和设置页主密码管理面板；
  - 采用 `scrypt` 哈希、`HttpOnly; SameSite=Strict` 会话 Cookie、连续输错 5 次锁定 30 秒防爆破机制；开启后保护全部管理 API 与页面，同时不影响本机 `/v1/*` 网关调用。
- **本地 Prompt 敏感信息脱敏与回复自动还原（On-device Privacy Masking）**：
  - 新增 `src/privacy.mjs`：发往上游前在内存自动替换 API Keys、PEM 私钥块、URL/配置凭据、邮箱、手机号为语义一致占位符（`__MH_KEY_1__` 等），收到非流式与 **SSE 跨分片流式** 回复（含 `content`、`reasoning_content`、`tool_calls` 参数）后自动还原原文；
  - 设置页内置分类开关与实时本地试测预览盒，支持请求头 `X-ModelHub-Privacy-Mask: on|off` 单次动态控制，响应头附带 `X-ModelHub-Privacy-Masked` 计数，账本仅记录脱敏次数、绝不落盘正文。
- **Anthropic Messages API 双向协议桥接（`/v1/messages`）**：
  - 新增 `src/anthropic.mjs`：完整支持 `POST /v1/messages`（非流式 + 完整 Anthropic SSE 事件状态机、`system`、`tools`、`tool_use`、`tool_result`、`thinking`、多模态图片）及 `POST /v1/messages/count_tokens`，让 **Claude Code** 等 Anthropic 生态客户端直连 ModelHub 并路由至任意 OpenAI 兼容上游；
  - 与三级绑定、主备容灾 Failover、本地隐私脱敏还原、在途请求追踪和实测用量账本无缝融合。
- **安全防误杀退出/重启弹窗与静默后台常驻**：
  - 新增在途请求（程序 / 工作区 / 会话）实时追踪、`POST /api/admin/shutdown`、`POST /api/admin/restart`、管理台安全重启/退出检测弹窗与 `npm run restart:safe`（`scripts/safe-restart.mjs`）；
  - 新增 `scripts/launch-modelhub-silent.vbs` 与 `data/modelhub.log` 静默后台常驻日志，关闭浏览器页面不再中断网关服务。

### 安全加固与测试（Security & Testing）
- 新增 **`Host` 头白名单校验**，在默认本机模式下拦截非回环 `Host` 请求，防御 DNS Rebinding 攻击。
- 新增 `test/vault.test.mjs` 与 `test/v030-features.test.mjs`，自动化测试覆盖扩展至 **23/23 全部通过**。

---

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
