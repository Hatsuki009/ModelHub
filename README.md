# ModelHub

> **Zero-dependency local OpenAI & Anthropic-compatible LLM API Gateway & visual manager** — unify DeepSeek, GLM, Gemini, OpenAI, and Ollama keys in one local endpoint (`127.0.0.1:3738`) with **AES-256-GCM + DPAPI encrypted key vault**, **optional local master-password lock**, **on-device prompt secret/PII masking & streaming restore**, **Anthropic `/v1/messages` protocol bridge (for Claude Code)**, alias failover, token/TTFT usage ledger, Client → Workspace → Session model bindings, and safe zero-interruption restart.

**零外部依赖的本地多端兼容模型 API 管理器与 OpenAI / Anthropic 双协议网关**。

把各家模型接口（DeepSeek 官方/中转、GLM、Gemini OpenAI 兼容端点、OpenAI、本机 Ollama 等）的 Base URL、API Key 与逻辑别名统一收口到本机 `http://127.0.0.1:3738`，避免在每个 IDE、Agent / Harness 或脚本里重复填 Key。

---

## 核心特性

1. **双协议本地网关：OpenAI (`/v1/*`) + Anthropic Messages (`/v1/messages`)**
   - **OpenAI 兼容**：完整支持 `GET /v1/models`、`POST /v1/chat/completions`（流式 SSE 与非流式，原样透传 `reasoning_content` / `tool_calls`）及 `POST /v1/embeddings`。
   - **Anthropic Messages 协议桥接**：原生支持 `POST /v1/messages`（流式 SSE / 非流式 / `system` / `tools` / `tool_use` / `tool_result` / `thinking`）与 `POST /v1/messages/count_tokens`，让 **Claude Code** 等 Anthropic 生态客户端无缝跑在 DeepSeek、GLM、Gemini、Ollama 或任意 OpenAI 兼容上游上。
   - 默认严格绑定回环地址 `127.0.0.1`，并内置 **`Host` 头白名单防 DNS Rebinding 校验**。
2. **安全密钥保险库 + 可选本地主密码登录锁**
   - **静态加密落盘**：`data/providers.json` 的 API Key 与 `data/settings.json` 的本地访问令牌全部采用 **AES-256-GCM** 加密存储；主密钥在 Windows 上由当前用户 **DPAPI** 封存，在 POSIX 上收紧为 `0600` 权限，且自动兼容并透明迁移旧版明文配置。
   - **可选本地主密码保护**：支持在「⚙️ 网关设置」设置一个易记的主密码锁住管理台与管理 API（`scrypt` 哈希、`HttpOnly; SameSite=Strict` 会话 Cookie、连续输错 5 次自动锁定 30 秒防爆破），同时不影响本机 `/v1/*` 模型调用。
3. **本地隐私脱敏与回复自动还原（On-device Secret / PII Masking）**
   - 可在设置页一键开启（单次请求亦可通过 `X-ModelHub-Privacy-Mask: on|off` 覆盖）：发往上游前在本地内存自动识别并替换 API Key、PEM 私钥、URL/配置凭据、邮箱、手机号为语义一致占位符（如 `__MH_KEY_1__`）；收到上游回复（含 **SSE 跨分片流式** 与 `tool_calls` 参数）后无缝还原回原文，映射表仅驻单次请求内存，绝不落盘。
4. **零构建本地可视化管理界面与无黑框后台常驻**
   - 纯 Node.js ESM（零第三方 npm 依赖，Node `>= 18` 开箱即用），浏览器打开 `http://127.0.0.1:3738` 即可操作；关掉网页不中断网关。
   - **安全重启 / 退出检测弹窗**：点击顶栏「⏻ 重启 / 退出」或执行 `npm run restart:safe` 时，先检测在途模型请求，如有活跃任务精确提示具体程序与会话并锁定操作，绝不误杀打断正在运行的 Agent 任务。
   - **从 DSH 一键只读导入**：自动扫描本机 `~/.dsh/.credentials.yaml` 与 `profiles/*/cordis.patch.yml`，脱敏预览并勾选导入供应商与密钥，绝不改动 DSH 原文件。
5. **逻辑别名与自动主备切换（Failover）**
   - 三层模型解析：`逻辑别名（如 chat-fast / chat-pro / extract-cheap）` → `显式寻址（providerId/model）` → `直名匹配`。
   - 支持为每个逻辑别名配置主路线与多个备选节点，主上游连接失败、超时或命中 `408/429/5xx` 自动容灾降级。
6. **客户端 → 工作区 → 会话 三级默认模型管理**
   - 继承优先级：**会话单独指定 ＞ 工作区默认 ＞ 客户端默认 ＞ 沿用请求原模型**。
   - 会话默认按所属工作区运行，改动工作区默认模型后自动批量跟随；单个会话也可随时覆盖或一键恢复默认。
   - 支持一键**只读**发现本机 DSH（`~/.dsh/sessions`）与 [MemoryCore](https://github.com/Hatsuki009/memory-core)（原 `fishmem`）Studio 会话（Node `>= 22.15` 原生 zstd 还原真实工作区路径、标题与当前使用模型，**绝不改动任何 DSH 会话原文件**）。
   - 支持一键将 ModelHub 全部逻辑别名与已启用供应商模型同步注册到 DSH 的 `modelhub` 统一网关提供商（写前自动备份 `cordis.patch.yml`），实现所有请求一致经由 ModelHub 转发与记账。
   - 支持 `GET /api/bindings/resolve?client=&workspace=&session=&register=1` 返回毫秒级修订号 `bindingRevision`，供外部桥接/Agent（如 `qq-bridge`）在发消息前通过官方接口毫秒级热同步模型，并内置可选的 `qq-bridge` 模型线路一键托管/还原与活跃会话对照面板。
7. **实测用量、耗时与来源账本**
   - 按月追加落盘 `data/ledger-YYYY-MM.jsonl`，仅记录元数据（时间、来源、模型、实际路由、首字延迟 TTFT、总耗时、实测/估算 Token 及诚实标注 `upstream` / `estimated`、脱敏次数、主备切换状态），**默认不保存对话正文**。
   - 支持 `X-ModelHub-Source` 请求头与 API Key 前缀（如 `mh-claude-code`、`mh-cursor`、`mh-dsh`、`mh-fishmem-studio`）自动区分多端来源。

---

## 快速开始

### 方式一：让你的 AI Agent 一键部署（推荐）

直接复制下面任一段指令发给你的 AI（Cursor / Claude Code / DSH / Antigravity 等带终端权限的 Agent），即可自动完成克隆、测试与启动：

**通用版（Windows / macOS / Linux）：**
```text
请帮我在本机部署并启动开源本地模型 API 管理器 ModelHub（https://github.com/Hatsuki009/ModelHub.git）：
1. 检查本机 Node.js 版本（需 >= 18，推荐 >= 22.15）；
2. 克隆仓库到本地合适目录（零第三方依赖，无需 npm install）；
3. 运行 `npm test` 确认全部测试通过；
4. 后台启动 `node bin/modelhub.mjs --host 127.0.0.1 --port 3738`（Windows 可运行 `scripts/launch-modelhub.ps1` 与 `scripts/create-shortcut.ps1` 建桌面图标）；
5. 验证 `http://127.0.0.1:3738/api/health` 返回 200 后，告诉我打开 `http://127.0.0.1:3738` 配置 API Key，并将客户端 OpenAI Base URL 指向 `http://127.0.0.1:3738/v1`。
```

**DSH 用户版（只读导入已有供应商，绝不私改 `~/.dsh` 原文件）：**
```text
请克隆 https://github.com/Hatsuki009/ModelHub.git 到本地（零依赖，无需 npm install），跑通 `npm test` 后后台启动 `http://127.0.0.1:3738`（Windows 可运行 `scripts/launch-modelhub.ps1` 和 `scripts/create-shortcut.ps1`），验证 `/api/health` 正常后：
1. 不要主动修改我本机 ~/.dsh 下的原文件；
2. 引导我打开 http://127.0.0.1:3738，在「供应商与密钥」点「从 DSH 一键导入」只读导入供应商，再按需在「会话默认模型」点「同步模型清单到 DSH」接入 modelhub 统一网关。
```

### 方式二：手动命令行启动

- **环境要求**：Node.js `>= 18`（推荐 `>= 22.15` 以启用原生 zstd 解析 DSH 会话元数据），零 `npm install`，克隆即可运行。

**跨平台命令行（Windows / macOS / Linux）：**
```bash
git clone https://github.com/Hatsuki009/ModelHub.git
cd ModelHub
npm start
# 或自定义参数：
node bin/modelhub.mjs --host 127.0.0.1 --port 3738 --data-dir ./data
```

**Windows 一键启动、开机自启与桌面快捷方式：**
```powershell
# 首次运行 npm start 或本脚本会自动打开浏览器并弹出「开机自启 / 伴随启动」图形化向导
powershell -ExecutionPolicy Bypass -File .\scripts\launch-modelhub.ps1

# 在桌面生成「ModelHub 网关」一键快捷方式 (.lnk)
powershell -ExecutionPolicy Bypass -File .\scripts\create-shortcut.ps1
```

**开机自启、伴随启动与安全无打断重启（DSH / Codex / Claude 等）：**
- **图形化配置（推荐）**：首次打开 `http://127.0.0.1:3738` 会自动弹出启动向导；之后随时可在 **「⚙️ 网关设置 → 🚀 开机自启与伴随启动」** 中一键开关。
- **命令行管理（跨平台）**：
  ```bash
  node scripts/setup-autostart.mjs enable-boot                 # 开启无黑框开机静默自启
  node scripts/setup-autostart.mjs enable-companion dsh,codex  # 终端运行 dsh/codex 时自动伴随拉起 ModelHub
  node scripts/with-modelhub.mjs codex                         # 单次伴随包装任意 CLI 命令
  npm run restart:safe                                         # 检测无在途模型请求后再优雅重启，绝不打断运行中的任务
  ```

启动后访问：
- 可视化管理台：`http://127.0.0.1:3738`
- OpenAI 兼容网关：`http://127.0.0.1:3738/v1`

---

## 多端接入示例

### Claude Code / Anthropic SDK（`/v1/messages` 协议桥接）
直接将 `ANTHROPIC_BASE_URL` 指向 ModelHub，即可用 Claude Code 无缝驱动 DeepSeek / GLM / Gemini / Ollama 或任意逻辑别名：
```powershell
# PowerShell
$env:ANTHROPIC_BASE_URL="http://127.0.0.1:3738"
$env:ANTHROPIC_AUTH_TOKEN="mh-claude-code"
claude --model chat-pro
```
```bash
# Bash / Zsh
ANTHROPIC_BASE_URL=http://127.0.0.1:3738 ANTHROPIC_AUTH_TOKEN=mh-claude-code claude --model chat-pro
```

### Cursor / OpenAI 兼容 IDE
- **Override OpenAI Base URL**：`http://127.0.0.1:3738/v1`
- **API Key**：`mh-cursor`（用于账本自动归类来源；如开启了严格本地令牌校验，则填入管理台生成的本地令牌）
- **Custom Models**：`chat-fast`、`chat-pro` 或任意 `providerId/model`

### 搭配 MemoryCore（本地长期记忆核）使用

ModelHub 可作为 **[MemoryCore](https://github.com/Hatsuki009/memory-core)**（npm 包 [`memory-core`](https://www.npmjs.com/package/memory-core)）的统一上游网关，形成「`客户端 → MemoryCore (3739) → ModelHub (3738) → 各家模型`」的零侵入组合：

```bash
# 免安装一键启动 MemoryCore（或全局安装：npm install -g memory-core）
npx memory-core

# 或为 Claude Code / Cursor 一键接入 MemoryCore MCP
npx memory-core connect claude --write
```

### DSH / MemoryCore Studio / 脚本
```bash
export OPENAI_BASE_URL="http://127.0.0.1:3738/v1"
export OPENAI_API_KEY="mh-script"
```

携带三元组上下文头以启用「客户端 → 工作区 → 会话」三级默认模型路由：
```bash
curl http://127.0.0.1:3738/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer mh-my-agent" \
  -H "X-ModelHub-Workspace: /path/to/workspace" \
  -H "X-ModelHub-Session: session-001" \
  -d '{"model":"auto","messages":[{"role":"user","content":"你好"}]}'
```

---

## 目录结构

```text
ModelHub/
├── bin/
│   └── modelhub.mjs          # CLI 启动入口
├── src/
│   ├── server.mjs            # HTTP 服务：/v1/* 网关 + /api/* 管理接口 + 静态 UI
│   ├── store.mjs             # 原子配置读写与密钥脱敏
│   ├── router.mjs            # 三层模型解析与 /v1/models 聚合
│   ├── proxy.mjs             # 非流式 / SSE 流式转发、主备 Failover 与用量旁路采集
│   ├── probe.mjs             # 供应商测速连通与上游模型拉取
│   ├── ledger.mjs            # 按月 JSONL 账本与多维统计聚合
│   ├── dsh-importer.mjs      # 本机 DSH 只读扫描与一键导入
│   ├── dsh-sync.mjs          # DSH modelhub 统一网关供应商注册与同步
│   ├── qq-bridge-sync.mjs    # QQ-Bridge 模型线路托管、一键还原与活跃会话观测
│   ├── bindings.mjs          # 客户端 → 工作区 → 会话三级模型策略与本地会话发现
│   └── defaults.mjs          # 默认网关配置、供应商骨架与逻辑别名模板
├── ui/                       # 零构建原生 HTML / CSS / ESM 管理台
├── scripts/                  # Windows 一键启动与桌面快捷方式脚本
├── test/                     # Node 内置测试套件 (node --test)
└── data/                     # 本地运行期配置与账本（已在 .gitignore 忽略，绝不入库）
```

---

## 运行测试

```bash
npm test
```

## 安全说明

- 所有真实 API Key、本地访问令牌、会话绑定与用量账本均仅存储在本地 `data/` 目录，默认已写入 `.gitignore`。
- 网关默认强制校验回环监听地址（`127.0.0.1` / `localhost` / `::1`），防止意外暴露至局域网或公网。
- 管理端所有接口永不明文回显已保存的 API Key。

## 更新日志

详见 [CHANGELOG.md](./CHANGELOG.md)。

## License

[MIT](./LICENSE)
