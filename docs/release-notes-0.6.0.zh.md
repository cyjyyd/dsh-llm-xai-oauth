# 发行说明 — 0.6.0（未发布正式候选冻结）

**状态：** 本文件对应隔离 Draft 分支/PR 上的本地未发布候选 `dsh-llm-xai-oauth@0.6.0`。**未发布到 npm、未打 tag、未创建 GitHub Release、未合并 `main`、未修改任何 dist-tag 或生产默认值**。最终候选 tarball 哈希/字节记录在交付报告中（包内文件不能声称自身的 tarball 哈希）。历史 `0.6.0-dev.0`、`0.6.0-dev.1` pack 与证据只读保留，不冒充最终 `0.6.0` 候选。
英文版：[release-notes-0.6.0.md](release-notes-0.6.0.md)

## 本候选包含什么

- **代码基线：** 已发布 `v0.5.1` 仍是登录、凭据生命周期、并发刷新、账户/额度、实时模型目录、CLI/daemon 与请求头的代码主体。`0.6.0` 线增加经复核的 Responses 路由、Chat 用量归并、目录冷启动路由、O2/O4 可靠性与预算处理，以及 MITNC-1.0 许可/文档。
- **许可：** `LICENSE` 保持上游 MITNC-1.0 原文（SHA-256 `3604cc73ccb1f5f316f94df35fef7adb4b4f8b73faa94071f18368139a474101`）；`package.json` 与 `package-lock.json` 声明 `SEE LICENSE IN LICENSE`。此前已授予的 MIT 许可与第三方条款保持不变；不恢复 MIT、不删除原授权。
- **按可信目录声明自动选择协议（保留默认 Chat 回退）：** 实时 `/models`（或显式静态配置）声明 `api_backend: "responses"` 时走 `POST /v1/responses`；`chat_completions`、缺失、未知、未列出、归一化不一致或目录获取失败时保留既有默认 `POST /v1/chat/completions` 约定。冷启动首个路由决策有界等待单次合并目录刷新（`catalogReadyTimeoutMs` 默认 5000 ms），取消时在任何模型 POST 前中止。**不改变默认协议**；静态回退不声明 `apiBackend`。
- **Responses 路径（仅离线合成证据）：** `store: false`、加密推理重放、扁平函数工具、`reasoning.effort` 与 `summary: "concise"`、文本/推理/函数调用流翻译、终态 completed/incomplete/failed 处理、usage 映射、replay 元数据及按 `call_id` 配对 `function_call_output`。未知或矛盾的 usage/事件保守拒绝。
- **Chat 用量归并（仅离线合成证据）：** inclusive（`total = prompt + completion` 且 reasoning ≤ completion）把 reasoning 视为 output 子集；split（`total = prompt + completion + reasoning`）把 reasoning 折入 `outputTokens` 不双计；`inputTokens = prompt - cached`、`cacheReadTokens = cached`、一致时保留 `totalTokens = total`。reasoning 始终为 output 子集；矛盾总量、缺 total 且 reasoning > completion、负数/小数/NaN/非数值字段、非法 cache/reasoning、同一 SSE 流内不一致混合 usage 均保守拒绝。Responses usage 语义未改。未改收费路径，不声称真实账单金额。
- **O2/O4 可靠性与预算边界：** 重复 `call_id` 失败关闭；样本按会话、不可逆账户指纹、模型、后端、上下文窗口与显式档位隔离，带冻结请求作用域、30 分钟 TTL、有界上限与显式清理；标准/long 窗口来源明确，未知窗口回退保守 256K 标准上限（500K/1M 仅为显式 opt-in long 估计）；pre-output 401/403 刷新重新快照当前作用域；不支持图像内容失败关闭。

## DSH 0.3.0-rc.4 与 0.3.0-rc.5 兼容

- **声明窗口：** 既有 `dsh` 范围与 5 个 `@deepseek-ai/dsh-*` peer 范围不变（`>=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.1 <0.2.3-0 || >=0.3.0-rc.1 <0.3.1-0`）。`dsh.compatibility.dshReleases` 保留全部既有已验证版本，并在 rc.5 实际通过后才显式增加 `"0.3.0-rc.5": "compatible"`。声明列表：`0.2.1-rc.2`、`0.2.1-rc.5`、`0.2.2-rc.1`、`0.2.2-rc.3`、`0.2.2-rc.5`、`0.3.0-rc.1`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.3.0-rc.5`。未验证预发布版与 `0.4.0-alpha.1` 被拒绝；未授予或使用兼容 exemption。
- **rc.5 身份：** 官方 root tarball 5,862,840 B / 843 files，SHA-256 `ddae093cb441714092e8c32693771e16dbaafdf4a736d9c63be2389371b247d7`、SHA-1 `53759ab96cf5b5e14112cf0b37bb887a01b6ba3b`、SRI `sha512-EhmlJGikusfAdsk1JNXL6xZB56KL534ABYAzPFAX+/iRoiJuWrFE1ODtIp3goasOMCK6bVOShf0CNhHvO3K85g==`；strict 树 389 个 `@deepseek-ai/*` 均为 `0.3.0-rc.5`，单一份 `@deepseek-ai/cordis@4.2.1`，`@deepseek-ai/schemastery@3.20.1`。rc.4 对照：root SHA-256 `b4fb1d441a2249ad0fbfdadbe43962dc9361ec90186921b9c8e93d615ace8382`，同为单一份 Cordis 4.2.1。
- **rc.4 → rc.5 接口差异：** 根 tarball 文件列表相同（843）。实际内容变化仅 `dsh-tool-pwsh`（PowerShell `description` 可选；promotion `value.kind`/job events 在 rc.4 已存在）、Web 客户端包（`dsh-client-modules`、`dsh-client-ui-connectors`、`dsh-client-ui-settings-account`、`dsh-client-ui-settings-general`、`dsh-client-ui-sidebar`、`dsh-client-ui-tool`、`dsh-timeline`、`dsh-web-frontend`）、`dsh-cua-windows` 与 `dsh-exec-host` daemon 版本 marker。本插件不导入 `dsh-tool-pwsh` 或 jobs API；直接导入的 `dsh-llm`、`dsh-timeout`、`dsh-attachment`、`dsh-launch-environment`、`dsh-settings`、`dsh-app-boot`、`cordis`、`cosmokit`、`schemastery` 在 rc.4/rc.5 内容一致。
- **严格 Host gate：** 真实安装的 rc.4/rc.5 Host `evaluatePluginCompatibility`（无 exemptions）均准入全部声明版本、rc.5 与 `0.3.0`，拒绝 `0.2.1-rc.1`、旧线、`0.3.1-rc.1` 与 `0.4.0-alpha.1`，且 `exempted: false`。
- **packed 严格 Host smoke：** 候选 pack 安装到隔离 profile，逐文件字节核验，profile Cordis 副本 0，`--dump-config` 含 `# == dsh-llm-xai-oauth` / `id: llm-xai-oauth`；未修改 rc.4/rc.5 Host 启动真实 headless 探针，对 loopback 延迟 `/models` 声明 `api_backend: "responses"` 的 mock：首个主请求 `POST /v1/responses`（input shape），0 个 Chat POST，网络 guard 0 blocked。

## 离线真实入口、Web、CI 与启动边界

- **四路 packed 真实入口（loopback mock + `unshare -n` + tripwire）：** rc.4/rc.5 各自 Headless × 默认 Chat/声明 Responses，以及 Relay TUI × 默认 Chat/声明 Responses 全部 PASS。rc.4 TUI 使用 Relay `dsh-ssh-tui@0.9.3-rc.1`（保留基线）；rc.5 TUI 使用官方已发布 Relay rc.2 pack `dsh-ssh-tui@0.9.3-rc.2`（SHA-256 `f13ed4636418d7e75fac940c50db643ccd09edcfea64d7e0ffbd27507eba173d`，不升级生产；RC.2 自动对照不是真人验证）。每例覆盖冷启动首请求等待延迟目录、真实 `tool_call`/`tool_result` 同 `call_id`、同会话 Turn2/Turn3 历史 replay、实际出站 endpoint/shape、可见 usage 数值、fixture 未改与 cleanup。均为离线合成 fixture，不是真实 xAI/订阅流量。
- **Web profile smoke：** rc.4/rc.5 真实未修改 Host Web profile 在 fake HOME/合成 token/loopback mock 下离线启动：根 HTML 含插件客户端注入元数据（`dsh-client-locale`、`dsh-client-ui-conversation`、`dsh-client-ui-settings-models`、`immediately: true`）；实际服务 client bundle 含 Models footer 卡片、Composer dock、EN/ZH SuperGrok 文案与 account 路由；`/api/llm-xai-oauth/account` 返回 `signed-in remainingPercent=90` 且无 token；启动 `/v1/models` 刷新与 account 读取均 loopback（0 blocked）；`--dump-config` 保留既有非 xai `agent-default-model`。真实浏览器渲染、视觉布局、键鼠交互、真人设备登录与人工账户显示 **NOT_VERIFIED**；这是离线 Host 接口 smoke，不是人工 Web UI 测试。
- **Windows 边界：** CI 在 `windows-latest` 运行 rc.4/rc.5 strict-host legs（pinned 依赖 overlay、完整测试、真实 Host 树、packed Host headless smoke）并保留原 rc.1 legs，Ubuntu legs 为对照。GitHub Windows runner 仅为测试基础设施；真实 Windows 机器、Windows Terminal/ConPTY、SSH 客户端、IME、浏览器渲染与人工验收均 **NOT_VERIFIED**；不使用虚假 OS 标签。
- **启动正常刷新设计（既有行为，非新增回归）：** exact `0.6.0-dev.0`/`0.6.0-dev.1` 离线评估（bootstrap/oauth 代码相同）：可复用可刷新凭据（`usable`/`refresh-due`）每个启动进程 1 次正常 forced refresh 验证 POST + 1 次凭据写回；同进程并发第二次调用共享 in-flight 刷新（1 POST），同进程顺序第二次 bootstrap 会再次验证（2 POST；正常 Host apply 每进程一次）。`invalid_grant` 退役 auth 文件并写入 rejected digests、返回 `needsAuthorization`，重复调用不再采纳也不再 POST；access-only usable 经一次 billing GET 验证且 0 refresh POST；access-only 401 保留文件并报告 `needsAuthorization`，不误翻默认模型。未发现新增回归、重复启动请求路径或安全问题；服务端验证与撤销凭据处理原样保留，未被弱化或跳过。

## 验证摘要

- exact 基线 `0.6.0-dev.1`：原 238 项离线测试 + 18 项 review-fix = **256/256** 保留。`0.6.0` 候选保留全部旧测试（仅版本身份断言更新），新增 3 项 rc.5 声明/gate/devDependency 身份测试：**259 tests / 259 pass / 0 fail / 0 skipped / 0 todo**（rc.1 devDependencies、pinned rc.5 overlay、pinned rc.4 overlay 均通过，含 typecheck）。CI strict-host legs 在 Ubuntu/Windows 重复 pinned rc.4/rc.5 overlay 与 Host 检查；绑定最终冻结 commit 的 run id/attempt/jobs/test count 记录在交付报告。
- 最终未发布 pack：版本 `0.6.0`、75 files、上述 MITNC-1.0 LICENSE 哈希、逐文件核验、严格 rc.4/rc.5 Host 安装与最终冻结字节定向验证记录在交付报告。本候选未发布、未 tag、未 Release、未合并。

## 未测项 / 边界

- 真实订阅 `/models` `api_backend` 值、标准/long 档权益、真实 Responses 线协议/加密推理重放、真实 provider 流式错误/鉴权/usage、原始 HTTP endpoint/body 抓包、真实 token/cache/credit 计费或金额：**NOT_VERIFIED**。所有产品测试只用 fake HOME、合成凭据、loopback mock 与网络 tripwire；本冻结任务未发出任何真实 xAI/Grok/SuperGrok 请求或计费请求。
- 真实 OAuth 设备登录、对 auth.x.ai 的真实 token 刷新、真实 xAI 账户/额度读取、Desktop 应用、原生 Windows/macOS 客户端：**NOT_RUN / NOT_VERIFIED**。
- **原生 Grok Build / Grok CLI 对照：** **NOT_RUN** — 未安装、未登录、未测试，且不是本插件版本 gate；不宣称任何原生等价性。
- **`0.4.0-alpha.1`：** 不支持且被拒绝；无 alpha 兼容声明。
- Web 浏览器渲染/视觉/IME 交互：**NOT_VERIFIED**（仅离线真实 Host 启动/HTML/client module/account API/启动目录/dump-config）。
- 本单仅为候选冻结；观察期后正式发布、tag、Release、合并、dist-tag 变更及默认协议/生产切换须 Owner 单独发布决策。
