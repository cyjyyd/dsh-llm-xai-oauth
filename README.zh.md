# dsh-llm-xai-oauth

[![npm](https://img.shields.io/npm/v/dsh-llm-xai-oauth?style=flat-square&color=4b6fff)](https://www.npmjs.com/package/dsh-llm-xai-oauth)
[![npm downloads](https://img.shields.io/npm/dm/dsh-llm-xai-oauth?style=flat-square)](https://www.npmjs.com/package/dsh-llm-xai-oauth)
[![CI](https://github.com/cyjyyd/dsh-llm-xai-oauth/actions/workflows/ci.yml/badge.svg)](https://github.com/cyjyyd/dsh-llm-xai-oauth/actions/workflows/ci.yml)
[![dshfind](https://dshfind.com/api/badge/cyjyyd/dsh-llm-xai-oauth)](https://dshfind.com/zh/plugins/cyjyyd/dsh-llm-xai-oauth?ref=badge)

已经在付 SuperGrok / X Premium 的话，用这个插件把订阅接进 DeepSeek Harness：
原生 `xai` 路由、`grok-4.7`、设备码登录、token 刷新不依赖某个 TUI 开着。不需要 xAI API Key。

**headless、web、任意终端 profile 都能用。** SSH 终端 [dsh-ssh-tui](https://github.com/cyjyyd/dsh-ssh-tui) 可以叠在上面，不是前置条件。

English: [README.md](README.md)

[dshfind 插件目录](https://dshfind.com/zh/plugins/cyjyyd/dsh-llm-xai-oauth) 已收录（请用 npm 安装，不要用页面上过期的 git 源）：

[![dshfind](https://dshfind.com/api/card/cyjyyd/dsh-llm-xai-oauth?lang=zh)](https://dshfind.com/zh/plugins/cyjyyd/dsh-llm-xai-oauth?ref=badge)

从 **npm** 装（开发时才用 GitHub 源）：

```bash
dsh plugin --profile headless add dsh-llm-xai-oauth@latest
npx dsh-llm-xai-oauth login
npx dsh-llm-xai-oauth daemon --install
dsh --profile headless --provider xai --model grok-4.7
```

profile 换成 `web` 或 `tui` 即可。**更新必须带 `@latest`。** 写成裸的 `add dsh-llm-xai-oauth` 时，pnpm 会沿用 lockfile 里钉死的旧版。

## 你要先知道的三件事

1. **这是订阅 OAuth，不是 API Key。** 装好插件后，dsh 走 `https://cli-chat-proxy.grok.com`，用 `~/.grok-bridge/auth.json` 里的 access token。
2. **access token 大约 1 小时过期。** 只开着 dsh 时，插件会在过期前 5 分钟、以及遇到 401 时刷新。dsh 没开着的时候，这个刷新不会发生。
3. **所以要另开一个刷新进程。** 用 `dsh-llm-xai-oauth daemon`，不要指望 TUI / headless 进程帮你整夜续期。

`/usage` 报 401、发消息也 401，几乎都是：token 已经过期，而当时没有进程在刷新。

## 5 分钟配好

下面默认你已经能运行 `dsh`（`npm i -g @deepseek-ai/dsh`，支持 `0.2.1-rc.2` 至 `0.2.1-rc.5`，`0.2.2-rc.1`、`0.2.2-rc.3`、`0.2.2-rc.5`，以及 `0.3.0-rc.1`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.3.0-rc.5`；0.3.0 线需要 Node.js `^24.22.3 || >=26.13.1`，0.2.x 宿主仍支持 Node.js ≥ 22.19）。dsh `0.2.0` 与所有 `0.1.x` 已不再支持——它们的设置接口与消息结构在上游已移除。未经验证的预发布版会被拒绝。审计过程见[兼容性审计记录](https://github.com/cyjyyd/dsh-llm-xai-oauth/blob/main/docs/compatibility-audit-0.2.2-rc.1.md)，`0.3.0-rc.1` 的验证见 0.5.0 发布说明，`0.3.0-rc.3` 的验证见 0.5.1 发布说明，`0.3.0-rc.4` 与 `0.3.0-rc.5` 的验证见 0.6.0 发布说明（[英文](docs/release-notes-0.6.0.md)、[中文](docs/release-notes-0.6.0.zh.md)）。

`0.6.0` 候选在没有可信目录明确声明 `api_backend: "responses"` 时仍默认走 Chat Completions；Chat 用量按 inclusive 或 split 总量归并，矛盾或非法用量保守拒绝。这些路径仅有本地合成 fixture 与 loopback mock 验证，不代表真实 xAI 线协议、订阅计费或原生 Grok Build 等价性。`0.4.0-alpha.1` 不受支持；原生 Grok CLI 不是本插件的版本 gate。

### 1. 把插件装进 profile

```bash
dsh plugin --profile headless add dsh-llm-xai-oauth@latest
dsh plugin --profile web add dsh-llm-xai-oauth@latest
dsh plugin --profile tui add dsh-llm-xai-oauth@latest
```

确认 bundle 在（要看到 `id: llm-xai-oauth`。没有这条，`/model` 里不会出现可调用的 SuperGrok 路由）：

```bash
dsh --profile headless --dump-config | grep llm-xai-oauth
```

本机仓库只给开发用。日常请走 npm；目录里过期的 `github:` 装法在 pnpm ≥ 10 上还会拦 `prepare` 脚本。

### 2. 登录一次（有浏览器的机器上）

本机已经用过 grok-bridge 或官方 Grok CLI、并且 `~/.grok-bridge/auth.json` / `~/.grok/auth.json` 还在，**这一步会自动复用，不再弹浏览器**。

否则在能打开 `auth.x.ai` 的终端里：

```bash
npx dsh-llm-xai-oauth login
# 已有 token 也要重登：
npx dsh-llm-xai-oauth login --force
```

终端会打印一个 URL 和用户码。用浏览器打开、授权 SuperGrok / X Premium。成功后写入：

- token：`~/.grok-bridge/auth.json`（权限 `0600`）
- dsh 默认模型：`$DSH_HOME/settings.yaml` 的 `agent-default-model` → `xai` / `grok-4.7`  
  （如果已经是 `xai`，不会改你选的 grok 模型和思考强度）

没有 TTY 的 headless / CI 不会提示登录。TTY 上也可以设 `DSH_XAI_OAUTH_NO_LOGIN=1` 跳过。

### 桌面端与 Web：在设置页登录

Desktop 和 Web 用的是同一套页面，操作完全相同。装好并重启后：

1. 打开左下角 **账号菜单 → 设置 → 模型**。模型列表底部有一张独立的 **SuperGrok** 卡片，它不在「添加模型提供商」里。
2. 未登录时点 **登录 SuperGrok**。这一步只向 xAI 申请设备码，卡片上显示用户码和授权地址，**不会自动打开浏览器**。
3. 再点 **打开授权页面**，在 xAI 页面确认 SuperGrok / X Premium。确认后卡片变成「已登录 · 剩余 xx%」。
4. 回到任意会话。输入框下方、上下文占用旁边会出现 **SuperGrok 剩余额度**。绿色表示剩余充足，大约用掉一半时变黄，接近用尽时变红。

![模型设置页底部的 SuperGrok 登录卡片](https://raw.githubusercontent.com/cyjyyd/dsh-llm-xai-oauth/3d7fbb076a331e7dd556f639205bb9e17a5b2a7d/docs/desktop-models.png)

![输入框下方的 SuperGrok 剩余额度条](https://raw.githubusercontent.com/cyjyyd/dsh-llm-xai-oauth/3d7fbb076a331e7dd556f639205bb9e17a5b2a7d/docs/desktop-quota.png)

上图来自 Desktop 0.2.2。Web 的 **设置 → 模型** 和输入框下方是同一套组件，位置相同。当前会话如果仍显示旧的上下文窗口值，是这次进程启动前写下的记录；重启 Desktop 后，下一次请求会按当前目录/配置写入（无可靠声明时默认保守标准 256K，只有显式配置 `contextTier: "long"` 才启用 long 窗口）。已打开的旧会话不会自己改掉。

安装位置不同：

| 界面 | 怎么安装 |
| --- | --- |
| Desktop | 打开 **插件**，添加 `dsh-llm-xai-oauth`，然后重启 Desktop。不要手改 profile 的 `package.json`。 |
| Web | `dsh plugin --profile web add dsh-llm-xai-oauth@latest`，重启 Web 后再打开 **设置 → 模型**。 |

登录成功后，token 仍只写在本机 `~/.grok-bridge/auth.json`。只有当前会话选择 `xai` 路由时，输入框下方才显示额度条，并每分钟向本机 Host 拉一次状态（额度用到 80% 以后改为 30 秒，等待授权时 2 秒）。返回给页面的内容只有登录阶段、用户码、授权地址和剩余百分比，**不包含** access token 或 refresh token。会话里也可以输入 `/xai-login` 和 `/xai-usage`，这两条命令只给人用，模型调不到。

### Models 卡片与 Composer 的账户状态

两个界面共享同一页面的一份账户快照。在 **设置 → 模型** 里发起的登录、取消或终态刷新会立即同步到输入框下方的额度胶囊，胶囊发起的操作也会同步回卡片，无需等待另一个界面自己的 60/300 秒定时器。两个界面同时挂载时共用一条轮询，provider 请求频率不会增加：等待设备码时 2 秒，正常 60 秒，当前计费周期在未来结束时 300 秒。同步只发生在同一页面（同一浏览器客户端）；不提供跨标签页、跨窗口或服务端推送。

额度来自非官方接口。读不到时，设置卡片和输入框下方都显示「额度暂时无法读取」，不影响对话。没有图形界面时，命令行登录仍然可用。Desktop 和 Web 请优先用上面的卡片。`npx dsh-llm-xai-oauth login` 会自己准备依赖；不要到 profile 的 `node_modules` 里手跑这份 CLI，因为 profile 不安装宿主依赖。

### Windows：独立可视化引导页

Windows 桌面端不带控制台，只在终端里打印设备码等于没人看得到。所以在 `win32` 上插件改为在本地起一个页面、用默认浏览器打开，在同一页里完成设备码授权：

- 页面上直接给出设备码、复制按钮和「打开授权页面」按钮；
- 轮询授权状态，xAI 一确认就变成「已连接」，不用手动刷新；
- 浅色 / 深色两套主题，和 DeepSeek Harness 桌面端一致。

引导页会一直服务到页面画出最终状态并回执为止（最多等 5 秒），所以授权成功一定看得见，不会出现端口先关掉、页面还停在「等待中」的情况。如果浏览器起不来（启动失败或默认浏览器被策略拦截），按钮会就地提示失败并把授权地址打到 stderr，而不是报一个其实没发生的成功。

页面只监听 `127.0.0.1` 的随机端口，并且挂在一条 128 位随机路径下，本机其他进程读不到待授权的设备码。除 xAI 接口外不依赖任何外部资源。

任意平台都可以手动开启或关闭：

```bash
npx dsh-llm-xai-oauth login --ui    # 在 Linux/macOS 上也走可视化引导
GROK_BRIDGE_NO_BROWSER=1 npx dsh-llm-xai-oauth login   # 完全不打开浏览器
```

如果打不开浏览器，引导页地址会打到 stderr，可以自己复制去打开。


看当前 token 还剩多久：

```bash
npx dsh-llm-xai-oauth status
```

### 3. 挂上自动刷新（和 dsh 无关）

access token 短。TUI、headless、定时任务如果在 token 过期后才启动，读到的就是过期 token，`/usage` 和对话都会 401。

**推荐：用户级 systemd**

```bash
npx dsh-llm-xai-oauth daemon --install
```

它会写入 `~/.config/systemd/user/dsh-llm-xai-oauth.service` 并 `enable --now`。这个进程每分钟看一次 `auth.json`，过期前 5 分钟刷新，不需要 dsh 在跑。

没有 systemd、或不想装 user unit，二选一：

```bash
# 前台看着跑
npx dsh-llm-xai-oauth daemon

# 或 cron，每 20 分钟刷一次（token 仍有效时是空操作）
*/20 * * * * npx --yes dsh-llm-xai-oauth refresh >/tmp/dsh-xai-refresh.log 2>&1
```

卸掉 user unit：

```bash
npx dsh-llm-xai-oauth daemon --uninstall
```

临时手动刷一次：

```bash
npx dsh-llm-xai-oauth refresh
npx dsh-llm-xai-oauth refresh --force
```

### 4. 用 SuperGrok 跑一条

```bash
# 先看默认模型是不是 xai
grep -A3 agent-default-model ~/.dsh/settings.yaml

dsh --profile tui --provider xai --model grok-4.7
dsh --profile headless "Reply with exactly: xai-harness-ok. Do not use tools."
```

在 [dsh-ssh-tui](https://github.com/cyjyyd/dsh-ssh-tui) 里：`/model` 选 grok；`/usage` 读 SuperGrok 本周剩余额度。TUI 现在会在过期前刷新 token；若仍 401，会再强制刷新一次后重试。**这救得了“刚打开 TUI 时 token 刚过期”，救不了“机器睡了一夜、没有任何刷新进程”。** 第 3 步的 daemon 才是那个进程。

## 日常怎么切模型

```yaml
# $DSH_HOME/settings.yaml
agent-default-model:
  provider: xai
  model: grok-4.7
  reasoningEffort: high
```

或启动参数 / TUI `/model`。启动时插件会用当前 token 打 `GET {baseURL}/models`，`/model` 列表以订阅实时目录为准（现在一般是 `grok-4.7` 带 xhigh、`grok-4.5` 到 high）。静态回退仍含 `grok-4.3`。

在 `0.6.0` 候选中，适配器按可信目录声明的 `api_backend` 选择线协议：`responses` 走 `POST /v1/responses`，在多轮工具调用中重放加密推理、函数调用和工具结果；`chat_completions` 或未提供/未知的值时保留现有 `POST /v1/chat/completions` 路径。Responses 路径仍是实验性的：目前只有本地合成回放证据，没有真实 Grok 或订阅代理验证，也不会对未知模型默认启用。Chat Completions 用量接受 inclusive（`reasoning <= completion`）与 split（`total = prompt + completion + reasoning`）总量，reasoning 作为 output 子集归并不重复计费，矛盾或非法用量保守拒绝。

| 模型 | 上下文 | 输出上限 | 思考强度 |
| --- | --- | --- | --- |
| `grok-4.7` | 保守标准回退 256K；500K 仅作显式 `contextTier: "long"` opt-in 的 long 估计；实时列表窗口为权威标准档 | 64K | off / low / medium / high / xhigh |
| `grok-4.5` | 保守标准回退 256K；500K 仅作显式 `contextTier: "long"` opt-in 的 long 估计（未实测） | 64K | off / low / medium / high |
| `grok-4.3` | 保守标准回退 256K；1M 仅作显式 `contextTier: "long"` opt-in 的 long 估计（未实测） | 30K | off / low / medium / high |

DeepSeek 风格选择器里的 `max` 会映射成 `xhigh`。

可选配置是 `baseURL`、`proxyUrl`、`reasoningEffort`、`models` 和重试 / 空闲超时。它们写在 profile patch 里，和 dsh `0.2.x` 的其它设置同一处；字段是 volatile 的，改完不用重启，下一次请求再生效。Desktop / Web 上也可以在 **设置 → 模型** 的 SuperGrok 卡片里直接修改 `proxyUrl`。

在 `0.6.0` 中，上下文窗口按来源区分：实时 `/models` 返回的 `context_window` 是服务声明的标准档，作为权威值，不会被更大的回退静默覆盖；显式配置的 `contextWindow` / `standardContextWindow` / `longContextWindow` 保留，且只有显式 `contextTier: "long"` opt-in 才启用 long 档。列表和配置都没有声明窗口时（包括未知/未列出的旧模型），使用保守的已知标准上限 256K 兜底（也是 harness 的通用默认），不再把未经可靠声明的 500K 当作已验证窗口。内置 500K/1M 仅作为 opt-in long 档的估计值记录，不是实时实测能力。不假定订阅代理提供长上下文或原生压缩端点。

超长 SuperGrok 会话会把所选窗口填满，下一轮 `max_tokens` 装不下时代理常回笼统的 HTTP 400 `INVALID_REQUEST`。从 0.1.3 起，适配器用上一轮用量推算下一次 prompt；剩余上下文装不下请求的补全时，会抛 `CONTEXT_WINDOW_EXCEEDED`，让 harness 走溢出压缩再试。从 `0.6.0` 起，尚无可靠样本时也会用当前请求估算（含保守的本地图像估算），样本按会话、账户不可逆指纹、模型、后端、上下文窗口与显式上下文档位隔离，带 30 分钟有界 TTL 与显式清理。作用域在实际请求 attempt 发出时冻结：流式过程中切换 catalogue 不会把旧请求样本记入新作用域，pre-output 401/403 的新 attempt 重新读取实际 token 与当前作用域且不扩大 refresh。压缩 / 标题请求仍会发出并把 `max_tokens` 钳到剩余窗口，且不覆盖正式样本。工具结果必须与原 `call_id` 一一对应；不同 canonical 工具调用共用同一个 `call_id` 时会在完成可执行工具或成功 `tool-calls` finish 前以 `MALFORMED_RESPONSE` 失败关闭（同一 item/index 的重复事件仍合法幂等）。已开始输出的回复不会自动刷新或重放。

## 401 / 过期排查

```bash
npx dsh-llm-xai-oauth status
ls -l ~/.grok-bridge/auth.json
# systemd 用户服务
systemctl --user status dsh-llm-xai-oauth.service
journalctl --user -u dsh-llm-xai-oauth.service -n 50
```

| 现象 | 常见原因 | 处理 |
| --- | --- | --- |
| `/usage` 或发消息 HTTP 401 | access token 过期，当时没人 refresh | `refresh --force`，并装 daemon |
| 长会话发消息 HTTP 400 `INVALID_REQUEST` | 剩余上下文小于 `max_tokens`；旧版插件不会触发压缩 | 升到 0.1.3+；若本轮已经失败可 `/compact` |
| status 显示 `no refresh_token` | 文件残缺或不是 OAuth 登录产物 | `login --force` |
| dump-config 没有 `llm-xai-oauth` | 插件没进这个 profile | 再执行第 1 步 |
| 有 token 但仍走 DeepSeek | `agent-default-model` 不是 xai | `/model` 切过去，或看 settings.yaml |
| daemon --install 失败 | 没有用户 systemd / linger | 改用 cron，或 `loginctl enable-linger $USER` |

如果上一个进程在写 token 存储时被强制结束，存储可能留下锁文件。插件会报告确切的 `refresh.lock`
路径，且不会自动删除；请按
[docs/manual-lock-recovery.md](https://github.com/cyjyyd/dsh-llm-xai-oauth/blob/3d7fbb076a331e7dd556f639205bb9e17a5b2a7d/docs/manual-lock-recovery.md) 人工恢复。自动崩溃恢复已延期到单独评审的改动。

`proxyUrl` 只为本插件的 xAI 请求设置出站 HTTP(S) 代理（推理、实时模型目录、OAuth 登录 / 刷新和额度读取）。它优先于 `HTTPS_PROXY` / `HTTP_PROXY`；留空则回退到这些环境变量，填 `direct` / `none` / `off` 可强制直连。其它提供商仍按各自配置路由。

## 它不是什么

- 不是 xAI API Key 提供商。计量接口 `api.x.ai` 仍走通用 catalog。
- 不是 Codex / Claude / Copilot 聚合器。
- 不是 OAuth 回调端口。Desktop / Web 的登录卡片和命令行用的都是设备码；本机已有 token 会直接复用。Windows 上若界面还没打开，启动时仍可能弹出独立引导页。
- 剩余额度来自非官方的 `GET /v1/billing?format=credits`。字段 `creditUsagePercent` 是**已用**百分比，界面显示的是 `100 - 已用`。xAI 改掉这个接口后，额度会显示为暂不可用，登录和对话不受影响。
- 对话请求带 `x-grok-client-version`，默认对齐 [Grok CLI 稳定版](https://x.ai/cli/stable)（当前 `1.0.98`）。低于服务端下限（曾观察到 `1.0.13`）会收到 HTTP 426。可用 `GROK_CLIENT_VERSION` 或插件配置 `clientVersion` 覆盖。
- 不会 `registerConfigurableProviders('xai')`，因为 `llm-pi-ai` 已经占用了这个目录名。本包只拥有**实际调用路由**。

## License

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

[MIT + No Claude（MITNC-1.0）](LICENSE) 适用于项目版权持有人有权重新许可的原创材料。它是源码可用许可，不是 OSI 批准的开源许可。除第 2 节定义的当事方外，其他人仍可按其条款使用、修改和分发这些材料。

第 2 节排除 Anthropic 及其关联方，以及按许可定义代表其行事的人员和系统，并保留针对这些当事方的权利（包括文本和数据挖掘）。独立第三方仍可为自己的非 Anthropic 目的选择自己的工具；这并不授予 Anthropic 对该作品的任何权利。

此前已授予的 MIT 许可和第三方条款保持不变。该许可不是技术访问封锁。参见[上游 MITNC 指南](https://github.com/the-shop/mitnc)。
