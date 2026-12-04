# free-model-gateway

**零依赖的本地免费模型网关**：把 Kilo AI 公共网关的免费模型池（以及你自己带 Key 的任意 OpenAI 兼容端点）统一暴露为三种协议，并附一个 MCP 服务器，供 **Codex / Claude Code / WorkBuddy / OpenAI SDK** 直接接入。

- 无账号、无 API Key、无构建步骤，Node ≥ 22 直接运行
- `POST /v1/chat/completions`（原生）、`POST /v1/responses`（翻译）、`POST /v1/messages`（Anthropic，翻译）
- `combo:free` 降级链：前一个模型在产出正文前失败，自动切下一个，调用方无感
- `node bin/fmg.mjs mcp`：MCP stdio 服务器，让 WorkBuddy 这类不能换模型端的 Agent 以工具形式调用免费模型

> 本项目是对 [Ebony-Vinyl/dsh-our-free-model](https://github.com/Ebony-Vinyl/dsh-our-free-model)（DeepSeek Harness 的「Our Free Model」插件）中**合规、可独立运行**的那部分车道的提炼移植。来源分析与取舍见下文「从哪里来」。

---

## ⚠️ 先读这个

- **免费池会被上游记录 prompt。** Kilo 网关的模型卡原文：*"Prompts may be logged by the upstream provider and used to improve their services. Not suitable for production or sensitive data workloads."* —— 不要把密码、密钥、个人信息、商业机密发给它。
- **免费 ≠ 无限 ≠ 永久。** 额度由上游单方面提供，会 429、会下线、会改政策。本项目不承诺任何可用性。
- **本网关只是客户端**，不托管模型、不过滤输出；使用即视为你同意 Kilo 及各上游的服务条款。

---

## 从哪里来：DeepSeek Harness「Our Free Model」用的是什么

你机器上 DeepSeek Harness 里的「我们的免费模型」**不是 DeepSeek 官方的免费 API**，而是第三方开源插件 `dsh-our-free-model`（Ebony-Vinyl，MIT，已装在 `~/.dsh/profiles/desktop/`，默认模型是 `combo:recommended-free`）。它聚合了五类来源：

| 车道 | 实际上游 | 鉴权方式 | 本项目是否移植 |
| --- | --- | --- | --- |
| 匿名免费车道 | **OpenCode Zen 网关** `opencode.ai/inference/v1/*` | `Bearer public` + **伪装成 OpenCode 官方客户端**（伪造 session id / project id、注入官方系统提示词与 13 个工具定义、把你的工具改名），移植自 `opencode2api` | ❌ 不移植 |
| Kilo 免费车道 | **Kilo AI 公共网关** `api.kilo.ai/api/gateway` | **无需任何凭据、无客户端指纹门**，`isFree: true` 的模型直接可用 | ✅ 移植 |
| EAC 协付车道 | 插件作者自建网关 | GitHub 登录 + Star 仓库才放行；凭据 AES 密封在插件内 | ❌ 不移植 |
| 十个账号车道 | LobsterAI / Qoder / TRAE / Cline / Loomy / Raccoon / MiniMax / ZCode / Gemini | 逆向各产品的 OAuth，用你自己账号的订阅额度 | ❌ 不移植 |
| 聚合车道 | 76 家提供商 | 你自己填 Key | ✅ 以 BYOK 形式移植（任意 OpenAI 兼容端点） |

**为什么 OpenCode 车道不移植**：它本质是冒充 OpenCode 官方 CLI 去消耗 OpenCode 给自家用户的免费额度——靠伪造指纹绕过网关的 FreeTierError 门禁。这既违反 OpenCode 的条款，也在工程上脆弱（指纹一变全挂）。你本机的探测结果已经说明了问题：`availability.json` 里 11 个 OpenCode 免费模型全部是 `throttled`（"Free models work in OpenCode; subscribe to OpenCode Go"），另 1 个 `region-blocked`；`stats.json` 累计 119 次请求失败 74 次。想用 OpenCode 的免费模型，正确做法是直接用 OpenCode 本体。

**为什么 Kilo 车道值得移植**：它的免费池是真正公开的——不带任何 Key、不带任何客户端伪装，普通 `curl` 就能调（本项目所有真实联调都是这样跑的）。代价是上游声明会记录 prompt，所以只适合一次性、非敏感的工作。

---

## 快速开始

```powershell
git clone git@github.com:Zephyr-Song/free-model-gateway.git D:\WorkBuddy\free-model-gateway
cd D:\WorkBuddy\free-model-gateway
node bin/fmg.mjs serve          # 默认 http://127.0.0.1:18777
```

另开一个终端：

```bash
# 当前可用模型（实时从 Kilo 拉取 isFree 清单 + 自定义降级链）
curl http://127.0.0.1:18777/v1/models

curl http://127.0.0.1:18777/v1/chat/completions -H "content-type: application/json" -d '{"model":"combo:free","messages":[{"role":"user","content":"用一句话介绍苏州"}]}'
```

MCP 模式（`node bin/fmg.mjs mcp`）由 MCP 客户端拉起，不需要手动调用，见下文「接入 WorkBuddy」。

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `FMG_PORT` / `FMG_HOST` | 监听端口 / 地址（默认 `18777` / `127.0.0.1`）。改绑 `0.0.0.0` 请务必同时设 `FMG_API_KEY` |
| `FMG_API_KEY` | 设置后客户端必须带 `Authorization: Bearer <key>`（或 Anthropic 风格 `x-api-key`） |
| `FMG_DEFAULT_MODEL` | 客户端不传 `model` 时的默认值（默认 `combo:free`） |
| `FMG_CONFIG` | 配置文件路径（默认 `~/.free-model-gateway/config.json`，可不存在） |
| `FMG_KILO=0` | 关闭 Kilo 车道 |
| `FMG_VERBOSE=1` | stderr 打印每次请求与降级过程 |

配置文件（可选，参考 [`config.example.json`](config.example.json)）可定义 `port` / `host` / `apiKey` / `defaultModel` / `combos` / `providers[]`。Key 只存在进程内，`/v1/models` 与日志都不回显。

---

## 接入 Codex

**Codex ≥ 0.171 只接受 `wire_api = "responses"`**（`"chat"` 已被移除，会直接报错拒绝加载），所以网关的 Responses 翻译层是 Codex 接入的必经之路；新版 Codex 还要求 profile 单独放在 `~/.codex/<profile>.config.toml`，不再接受 `config.toml` 里的 `[profiles.*]` 表。两段配置见 [`clients/codex-config.toml`](clients/codex-config.toml)：

```toml
# ~/.codex/config.toml
[model_providers.free-model]
base_url = "http://127.0.0.1:18777/v1"
wire_api = "responses"
env_key = "USERNAME"               # Codex 要求变量名已设置；Windows 自带 USERNAME，其值作 bearer token，网关无 Key 时不校验

# ~/.codex/free-model.config.toml
model_provider = "free-model"
model = "combo:free"
```

然后 `codex --profile free-model`。已在本机 Codex v0.171.0 实测：完整一轮 `codex exec`（含推理与工具事件）正常收尾。`reasoning.effort` 会按模型声明的方言下发（`reasoning_effort` 或 `reasoning: { effort }`）。

## 接入 WorkBuddy

WorkBuddy **不支持把主模型换成自定义端点**（它绑定自家模型服务，`settings.json` 没有任何 model / baseUrl 字段），所以不能像 Codex 那样"换脑"。可行路径是 **MCP 工具桥接**：WorkBuddy 遇到需要免费模型的子任务时，调用本网关提供的工具。

[`clients/workbuddy-mcp.json`](clients/workbuddy-mcp.json) 合并进 `~/.workbuddy/mcp.json`：

```json
{
  "mcpServers": {
    "free-model-gateway": {
      "command": "node",
      "args": ["D:/WorkBuddy/free-model-gateway/bin/fmg.mjs", "mcp"]
    }
  }
}
```

在 WorkBuddy 的连接器管理页点「信任」启用后，Agent 多出两个工具：

| 工具 | 作用 |
| --- | --- |
| `list_models` | 列出可用模型与降级链 |
| `chat(prompt, model?, system?, max_tokens?)` | 一次补全，文本进文本出；默认走 `combo:free` |

MCP 模式不需要先启动 HTTP 服务，它直接在进程内调用同一条车道链。

## 接入 Claude Code / 其它

```powershell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:18777"
$env:ANTHROPIC_AUTH_TOKEN = "none"      # 未设 FMG_API_KEY 时任意非空即可
```

OpenAI SDK：`base_url="http://127.0.0.1:18777/v1", api_key="none"`。

---

## 带自己的 Key：BYOK 车道

在配置文件 `providers[]` 里加入任意 OpenAI Chat Completions 端点，其模型就以 `provider/model` 出现在 `/v1/models`，也可作为降级链成员：

```json
{
  "combos": { "free": ["openrouter/meta-llama/llama-3.3-70b-instruct:free", "nvidia/nemotron-3.5-lightning:free"] },
  "providers": [
    { "name": "openrouter", "baseUrl": "https://openrouter.ai/api/v1", "apiKeyEnv": "OPENROUTER_API_KEY" },
    { "name": "ollama", "baseUrl": "http://127.0.0.1:11434/v1" }
  ]
}
```

常见零成本选项：OpenRouter 的 `:free` 模型（免费 Key）、NVIDIA NIM、Groq / Cerebras / SambaNova 免费层、本机 Ollama / LM Studio / llama.cpp。

---

## API

| 端点 | 说明 |
| --- | --- |
| `GET /health` | 存活探针，免鉴权 |
| `GET /v1/models` | 全部车道 + 降级链 |
| `POST /v1/chat/completions` | 原生透传，流式 / 非流式 |
| `POST /v1/responses` | 翻译为 Chat Completions；流式输出完整 Codex 事件序列（`output_item` / `output_text` / `function_call_arguments` / `completed`） |
| `POST /v1/messages` | Anthropic Messages 翻译；`thinking` 与 `tool_use` 块、真实 `stop_reason`、流内 `error` 事件 |

设计上几个与原插件一致、值得知道的点：

- **带工具的请求走 `combo:tools`。** Codex 每轮携带很大的工具定义；部分免费模型只回一句 "Let me read that file" 或仅输出 `<skill>` 标记而不发 `tool_calls`，界面上就像"不回答"。请求含 `tools` 时网关改用能稳定发工具调用的免费模型（`nvidia/nemotron-3-ultra-550b-a55b:free` → `scaledown/toolcall:free`）。客户端的 `ultra` 思考强度会被压到 `high`（免费池只认到 high）。
- **图片/截图自动走视觉模型。** 默认免费链首位的 `nvidia/nemotron-3.5-lightning:free` 是纯文本模型，收到图片会报 "multimodal processing is not enabled"；请求里出现 `image_url` / `input_image` 时网关自动切到 `combo:vision`（首位 `nvidia/nemotron-3.5-super-vl:free`，实测能正确描述截图），可在配置里改这条链。
- **未知模型 ID 自动映射到 `combo:free`。** Codex 桌面端的模型选择器可能钉住一个本网关不提供的模型名（例如 `gpt-6.2-sol`），转发给 Kilo 会得到 "You need to sign in to use this model."。网关先查所有车道的模型清单，查不到就走默认免费链，不把未知 ID 转给上游。用 `FMG_MAP_UNKNOWN=0` 或配置 `mapUnknownToDefault: false` 可改为直接返回 404。
- **永远以流式访问上游**，非流式响应由网关聚合——三条协议共用一条代码路径。
- **降级只在"未产出正文前"生效。** 思考增量不算正文（"想了一分钟才撞配额墙"正是最该切换的场景）；一旦有正文或工具调用增量落地，之后的失败按正常方式结束本轮，不会重放（避免重复输出或重复执行工具）。
- **思考强度按方言下发。** Kilo 的模型有的只认 `reasoning_effort`，有的只认 `reasoning: { effort }`；网关按清单里 `supported_parameters` 选一种，另一种删掉，避免 400。
- **SSE 心跳。** 流式期间每 15 秒写一帧 `: ping` 注释，客户端的 idle 超时不会把"上游仍在推理"误判为断连。
- **MCP `chat` 的预算恢复。** 推理模型把思考与正文算在同一个 `max_tokens` 里；若首轮 `finish_reason = length` 且正文为空，自动以 4 倍预算重试一次。

---

## 与原插件的差异

| | dsh-our-free-model | free-model-gateway |
| --- | --- | --- |
| 运行形态 | DeepSeek Harness 插件（cordis 容器） | 独立 Node 进程，无宿主依赖 |
| OpenCode 匿名车道 | 有（客户端伪装） | 无（条款原因，见上） |
| Kilo 免费车道 | 有 | 有 |
| EAC / 账号车道 | 有 | 无 |
| 协议 | Chat / Responses / Messages | 同 |
| 降级链 combo | 有 | 有（简化为 fallback） |
| 本地转发口 | `127.0.0.1:18899` | `127.0.0.1:18777` |
| MCP 服务器 | 无 | 有（面向 WorkBuddy） |
| 省 Token（RTK / 提示词瘦身）、公告、自升级、看板 | 有 | 无（与本项目的目的无关） |

> 如果你只想在 DSH 里用、且不介意开着 DSH，其实**不必移植**：在 DSH 设置 → Our Free Model → 本地转发里打开 `127.0.0.1:18899`，它本身就是 OpenAI / Anthropic / Responses 三协议兼容的本地端点，Codex 直接指向它即可。本项目的价值在于**脱离 DSH 独立运行 + 给 WorkBuddy 一个 MCP 入口**。

---

## 开发

```powershell
npm test        # 17 个离线用例：本地 mock 上游，不出网
```

目录：

```
bin/fmg.mjs                 CLI：serve（默认）| mcp | models
src/server.mjs              HTTP 服务与三条协议的路由
src/router.mjs              降级链与"未产出正文前才切换"规则
src/config.mjs              配置合并与车道注册表
src/lanes/kilo.mjs          Kilo 免费车道
src/lanes/byok.mjs          带 Key 的任意 OpenAI 兼容车道
src/protocols/responses.mjs Responses ↔ Chat
src/protocols/messages.mjs  Anthropic Messages ↔ Chat
src/mcp.mjs                 MCP stdio 服务器
test/gateway.test.mjs       离线套件（node:test）
```

## 许可证

MIT。与 Kilo AI、OpenCode、DeepSeek 及任何模型提供方无隶属关系；各商标归其所有者。
