# Retry Now — 立即重试 / 继续请求

模型侧的三种「卡住」，都不需要你打字去救：

1. **等不到回应**：请求还开着，但一个 token 都不回来 —— 工具栏的「重试」按钮把这次请求作废，并**在同一轮、同一步**立刻重发。
2. **本轮运行失败**（例如「当前请求的额度已用尽」）：回合不再直接关闭，而是**暂停等你决定** —— 输入框上方出现失败横幅，点「继续请求」重发同一个请求；点停止则结束本轮。
3. **子代理失败**：子代理不会把父代理一起拖死 —— 它立刻向父代理报告失败并说明怎么继续，父代理用工具 `subagent_retry` 原样续跑（同一轮、同一上下文、不写 prompt），或者停掉它走官方的失败结算。

三种操作都**不新增用户消息**：模型看到的历史与失败前逐字相同，不会因为一句「继续」而被岔开注意力。

## 安装

本插件是一个 DSH bundle 包（Host 行 + 浏览器半边），装进任意 profile 即可。包名带 `@local/` 前缀，**不发布到 npm**，从检出目录安装：

1. **在 DSH 里装（推荐）**：让 agent 调 `plugin_manager`，`action: install_bundle`、`target` 指向本目录；它会把依赖写进 profile 并登记为 bundle，随后 `action: set_bundle` 启用。面板里也能看到「立即重试 / 继续请求」这一项。
2. **命令行装依赖**（bundle 登记仍需上面那步或插件管理页确认）：

   ```powershell
   dsh plugin --profile desktop add "link:C:/Users/HiBer2007/dsh-plugins/dsh-retry-now"
   ```

启用后宿主行 `retry-now` 立即生效（`fiberPhase: active`），工具栏按钮与横幅随页面模块图出现；若没看到入口，刷新一次页面（Ctrl+R）。需要 DSH 版本带 `llm/stream`、`agent/request-error` 瀑布与会话投影（当前 0.2.x 桌面版与 CLI 均可）。

**0.3.0-rc.2 实测**：`ctx.sessionProjections.register()` 现在是异步注册；本插件已按
新签名注册，并新增会话顶部自动重试开关、`/retry-now/auto` 路由与按会话持久化。

## 在哪

```
[+ 附件]  权限 · 计划 · ……          [● 超级] [↻ 重试] [模型 ▾] [发送/停止]
┌────────────────────────────────────────────────────────────────┐
│ ● 本轮运行失败                                           [继续请求] │
│   当前请求的额度已用尽                                     QUOTA    │
└────────────────────────────────────────────────────────────────┘
│ 输入框 ……                                                       │
```

- **工具栏按钮**（模型选择器正左边，`conversation.input.right`）：只在会话运行中（在等模型回应）出现；空闲时工具栏与没装本插件时逐字相同。
- **失败横幅**（输入框上方，`conversation.input.dock`）：只在本轮被暂停时出现，显示失败原因与错误码，带「继续请求」按钮。

## 它到底做了什么

| | 停止 + 发一条「继续」 | 本插件 |
|---|---|---|
| 轮次 | 结束当前 Turn，再开新 Turn | 同一个 Turn，不结束 |
| 模型可见历史 | 多一条用户消息 | 一条都不多 |
| 模型看到的请求 | 变了 | 与失败前逐字相同 |
| 日志 | 中断消息 + 新用户消息 | `llm/retry` 重试标记（与自动重试同一套记法） |

已经流出来但没定稿的文本会作为「尝试记录」留在日志里，不进模型可见历史。

## 「本轮失败」现在会怎样

未装本插件时：模型请求的终态失败（额度用尽、鉴权失败、传输失败……）会直接结束回合，日志里留下 `turn/end: error` 与「本轮运行失败」一行；想继续只能发一条消息，于是新回合的请求多了一条用户消息。

装了本插件后：该失败会**停在 `agent/request-error` 瀑布里等你**——

- 回合、步骤都保持打开，会话仍显示为运行中；
- 失败原因与错误码写进 `retryNow` 会话投影，浏览器据它渲染横幅；
- 点「继续请求」：先记录 `llm/retry` + `llm/retry-started`，再让循环重跑同一步（与自动重试完全同一条代码路径）；
- 点停止（或关闭进程、卸载插件）：按原来的方式结束回合（`turn/end: aborted`）。

自动重试策略（`@deepseek-ai/dsh-llm-retry`）仍然排在前面：`RATE_LIMIT`、`SERVER`、`TIMEOUT` 这类失败先按路由配置自动退避重试，耗尽预算之后才轮到本插件暂停。

## 子代理（delegated Session）失败会怎样

**不会**：子代理失败时把父代理一起挂住。判定依据是会话头 `origin: "subagent"` / `parentSession`。子代理请求终态失败时：

1. **回合仍然不关闭**（否则就再也没法原样续跑）；
2. **立刻通知父代理**（不等结算）：以子代理口吻经官方 relay 通道送一条消息，内容包含失败码与原因、以及续跑/停止的具体工具调用；父代理若空闲会被这条消息唤醒，若在运行则在下一步收到；
3. **父代理用工具续跑**：

   ```json
   {"target": "reviewer"}                      // 续跑：同一轮、同一请求、不写 prompt
   {"target": "reviewer", "action": "stop"}    // 结束：走官方失败结算，父代理收到普通结算通知
   ```

   `target` 接受 `list_agents` 里的子代理名字，或它的会话 id；只有直接父代理能操作。
4. **限时兜底**：父代理一直不处理时，暂停在 `subagentPauseMs`（默认 10 分钟）后自动解除，回合按官方方式以错误关闭，父代理收到普通的「failed before it finished」结算通知。父代理不在世（已释放）时立即走这条路。

于是：子代理不会无限占用父代理，父代理也不会因为「子代理意外终止」而需要重新派活或写 prompt。

## 自动重试开关（会话顶部）

会话标题旁新增一个 **自动重试** 开关：

- 关闭（默认）：失败仍按原行为停在横幅里，等你点「继续请求」。
- 开启：**任何**模型请求终态失败都会自动等待一个间隔后重发同一个请求；间隔默认
  **5 秒**，可在旁边「5s」按钮打开的设置面板里用滑块调整（1–60 秒，面板可滚动）。
- 设置按会话保存到 `~/.dsh/retry-now.json`，不同会话互不影响；点会话的停止仍然会
  立即结束本轮，不会被自动重试拖住。
- 自动重试与手动「继续请求」走同一套 `llm/retry` / `llm/retry-started` 标记，日志里
  能看到等待间隔与尝试次数。

## 配置（可选）

在 profile 的 `cordis.patch.yml` 里覆盖 `retry-now` 行即可（id 覆盖会整体替换 `config`）：

```yaml
- id: retry-now
  name: '@local/dsh-retry-now'
  config:
    parkFailures: false       # 关掉「暂停」，失败仍按原样直接结束回合（默认 true）
    subagentPauseMs: 600000   # 子代理暂停等待父代理的时长（毫秒，默认 10 分钟）
```

## 实现要点

- **作废当前请求**：`llm/stream` 是环绕每次流式模型调用的瀑布。本插件对「agent loop 刚派发的那次调用」返回一个转发包装：正常逐块透传，按钮触发时先放掉底层请求、再产出**唯一一个**终止失败块。只拦真正的 Agent 轮次——标题生成、压缩总结也带 `sessionId`，靠不住；用 `agent/request` 瀑布给出的**那次请求的信号对象**做精确映射，对不上就 `next()` 原样放行。
- **让循环决定**：`agent/request-error` 瀑布对失败的模型请求给出决定。本插件 `prepend: true` 先拿到机会：自己造的 `RETRY_NOW` 失败立刻返回 `{ kind: 'retry' }`；真实失败先 `await next()` 让自动重试策略处理，**没人接**时才暂停回合。暂停就是返回一个悬着的 promise：`{ kind: 'retry' }` 继续、`undefined` 关回合、`signal` 中止（停止/卸载/退出）按原样收尾。
- **日志完整性**：继续时追加两条既有事件 `llm/retry`（`mode: 'always'`、`policyKey: 'retry-now'`、`delayMs: 0`）与 `llm/retry-started`，对话流用自带的重试展示；不新造事件类型。
- **子代理分支**：`agent/request-error` 里读会话头的 `origin` / `parentSession` 判定委托会话 —— 有父代理就「先登记暂停、再立即通知、再挂超时」，没有父代理就直接走官方关闭路径。通知用的是官方子代理 relay 形状（`source.kind: 'agent-message'`），父代理空闲用 followup 唤醒、运行中走 steer，与运行时自己的结算通知一致。`subagent_retry` 工具通过 `ctx.inject(['tools'])` 可选挂载，解析目标时只认**直接父代理**。
- **横幅数据**：`retryNow` 会话投影折叠 `assistant/attempt` 里的终态失败，被 `llm/retry`、`assistant/message`、`step/start`、`turn/end` 清除；声明 `wire.view` 后浏览器通过 `useProjection('retryNow')` 读同一个值，投影缓存参与冷读与重启。
- **面板交互**：两处入口都走 `ctx.remote.commands.execute(sessionId, '/retry-now', [])`，与人工输入同一条命令通路。
- 根会话的「继续」是**用户**决定，不提供 Agent 工具（本条要处理的恰恰是「agent 不说话」）；子代理的继续由父代理用 `subagent_retry` 触发。

## 已知边界

- **作废的旧请求无法当场掐断 HTTP 连接**：它已经卡在适配器的一个待决读取里，异步生成器只有在那个读取结束后才会处理关闭。本插件因此**不等**清理完成就先让循环重试（等就会一起卡死 —— 集成测试抓出来的），旧请求会在 provider 自己回应、或该路由的 `streamIdleTimeoutMs`（默认 300 s）到期时收尾。
- **只有模型请求失败会暂停**：工具执行失败、插件异常等仍按 DSH 原有行为直接结束回合。
- 暂停期间会话保持「运行中」：此时发消息会作为 steering/队列消息等待，而不是开新回合；要结束就点停止。归档、`waitIdle` 类逻辑会一并等你的决定（子代理有 10 分钟上限）。
- **子代理的暂停是有代价的**：暂停期间它仍占用一个 `maxActiveSubagents` 名额、对外仍显示运行中；父代理不处理就等超时。想彻底避免这种「挂住」形态，就把 `parkFailures` 关掉（子代理失败即按官方路径关闭，但也就没有原样续跑）。
- 进程在暂停期间退出：重启后该回合按「中断」关闭（日志里是 `INTERRUPTED`），和提示一致。
- 没有等待中的请求时点按钮：命令返回「当前没有等待中的模型请求」，按钮转错误色。
- 每次操作都会在对话流里留一条命令记录，这是「日志是唯一真相」的代价。
- 装了插件之后，打开着的页面通常会随宿主模块图自动补上入口；如果还没看到，**刷新一次页面**（Ctrl+R）即可。

## 验证

```sh
cd C:\Users\HiBer2007\dsh-plugins\dsh-retry-now
node test/host.test.mjs        # 插件逻辑：包装/停止、重试判定、暂停与恢复、子代理通知与超时、工具、中止、投影折叠、卸载
node test/client.test.mjs      # 浏览器半：两个槽位、仅运行时出现、点击真的发 /retry-now、横幅文案与失败可见
node test/loop.e2e.mjs         # 集成：用桌面版 app.asar 里的真实 agent loop / llm / session / 投影 / 工具表跑四个场景
```

`loop.e2e.mjs` 从 `resources/app.asar` 就地解出宿主包（缓存到系统临时目录，**按归档的大小+mtime 作键**——升级 DSH 后会自动重新解出，不会拿旧包冒充新包；启动时会把 `@deepseek-ai/dsh-desktop-runtime` 的版本号打出来），挂载**真实的** agent loop、LLM 运行时、会话日志、会话投影、工具注册表、工具执行器、提示词组装与命令注册表，再挂一个可编排结局的假 provider：

1. **静默请求**：发消息 → 第 1 次尝试卡住 → `/retry-now` → 第 2 次立刻派发；日志 `turn/start`、`step/start`、`user/message` 仍各 1 条。
2. **终态失败**：第 1 次尝试以 `QUOTA` 结束 → 断言**没有** `turn/end`、**没有** `step/end`、`agent.status === 'running'`；投影与 wire 视图都是 `{waiting:{turn,step,code,message}}`；`/retry-now` → 第 2 次在同一 turn/step 派发、`llm/retry` 记录 `QUOTA`、投影清空；第 2 次正常收尾 → `turn/end: completed`、助手消息入历史。
3. **暂停后停止**：失败暂停 → `agent.cancel` → `turn/end: {kind:'aborted', reason:{kind:'user'}}`，且没有重试标记。
4. **子代理失败**：以 `origin: subagent` + `parentSession` 建一个子会话 → `QUOTA` 失败 → 子回合**不关闭**；父会话收到恰好 1 条 `agent-message` relay（含 `subagent_retry` 用法与失败原因），空闲的父代理被这条消息**唤醒**进入自己的回合；用真实工具表取到 `subagent_retry` 并执行 → 子代理第 2 次尝试在同一 turn/step 派发、`user/message` 仍只有 1 条、`llm/retry` 记录 `QUOTA`；第 2 次正常收尾 → 子回合 `completed`。

### 升级 DSH 后怎么确认它还有效

1. 跑上面三条命令（`loop.e2e.mjs` 会自动重新解包并把版本号打出来，例如 `testing against @deepseek-ai/dsh-desktop-runtime@0.2.2-rc.5`）。
2. 查 Host 行是否仍激活：`plugin_manager` 的 `list_plugins` 里找 `include:retry-now`，应为 `enabled: true` / `fiberPhase: active`。
3. 查浏览器半边的**实际渲染**（无需 devtools）：`cordis_inspect_query` 调客户端只读 provider `RetryNow.status`，它直接读运行中的槽位注册表并回报两个座位的 `id/order`、样式表、字典键数，以及按钮/横幅的提交次数与「可见提交次数」（后者证明 `useSession`/`useProjection` 两个 prop 确实传进来了）。

已知的验证缺口：**界面外观（颜色、间距、深浅色主题、横幅在真实布局里的位置）没有用眼睛看过** —— 当前环境没有浏览器控制，只能证明两个槽位注册正确、横幅按投影渲染、点击走真实命令通路，以及组件在运行中的页面上真的提交过。

## 相关

- 自动重试（provider 报错后的退避重试）是 `@deepseek-ai/dsh-llm-retry` 的职责，本插件只处理「请求一直没回应」与「失败后如何继续」。

## 文件

| 文件 | 作用 |
|---|---|
| `index.js` | Host 半边：`llm/stream` 包装、`agent/request-error` 暂停决策、`retryNow` 投影、`/retry-now` 命令、`subagent_retry` 工具、子代理通知与超时 |
| `client.js` | 浏览器半边：工具栏「重试」按钮、输入框上方的失败横幅、文案字典与样式 |
| `cordis.patch.yml` | 插入一条 Host 行（含 `parkFailures` / `subagentPauseMs` 说明） |
| `locale/zh.json`、`locale/en.json` | 插件管理页的标题与说明 |
| `icon.svg` | 插件图标（渐变底 + 循环箭头） |
| `test/host.test.mjs` | Host 单测：流包装与停止、暂停与恢复、子代理通知/超时/工具、投影折叠、并发会话、卸载 |
| `test/client.test.mjs` | 浏览器单测：两个槽位、按状态显隐、点击走真实命令通路、横幅文案 |
| `test/loop.e2e.mjs` | 集成测试：解出 app.asar 里的真实宿主包，跑静默请求 / 终态失败 / 暂停后停止 / 子代理失败四个场景 |
| `test/asar-reader.mjs` | 从 `resources/app.asar` 读取指定包的辅助模块（只用于 e2e） |

## 许可证

本项目采用 **OH IT'S HiBer'S SHIT 私有许可证（OIHS）版本 1.1**。OIHS 是私有、源码可用的许可证，不是开源许可证，不向公众授予使用许可。

除 OIHS 1.1 明确允许的情形外，任何使用均须取得单独的书面 OIHS-UAL；商业使用须取得明确允许商业使用的 UAL。官方发布的二进制发行文件可无需 UAL 用于非商业用途。贡献受 OIHS-CLA 管辖（参见 https://github.com/HiBer2007/OIHS）。

- 英文正式文本：[LICENSE](LICENSE)
- 中文译本：[LICENSE.CN](LICENSE.CN)

SPDX-License-Identifier: LicenseRef-OIHS-1.1
