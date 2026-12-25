# dsh-notify

自用消息通知插件，给 DeepSeek Harness 用，包含两种提醒：

1. **手动/脚本通知（页面浮层）**：agent 调用 `dsh_notify` 或脚本 POST `/dsh-notify/push`，消息弹在 **DSH 窗口的右下角**。任意技能、脚本、定时任务都能复用。点击右下角卡片主体可直接切换到该通知所属的会话并收起卡片（右上角 `×` 仅关闭不跳转）。
2. **会话完成自动提醒**：主会话回合结束（`turn/end`）后，经过短暂静默期（默认 3 秒）确认没有下一轮自动续跑才提醒——
   - **DSH 窗口在屏幕上可见（即使窗口失焦、焦点在别的软件上）**：只在 DSH 窗口右下角出页面浮层卡片，**绝不弹 Windows 系统通知**，避免同屏重复。
   - **DSH 窗口最小化、缩到托盘或页面不可见**：由宿主进程发出 **Windows 原生 Toast**（屏幕右下角，不再同时写页面卡片）。
     - 点 Toast 会唤回并聚焦 DSH 主窗口（桌面版通过官方 `dsh://open` 协议，Web 版打开本机 Web 地址）。
     - 连续自动续跑合并：回合结束后若很快接着跑下一轮（如多代理回报、排队消息），会取消中间轮的提醒，**整段工作真正停下时才提醒一次**；同一会话的旧完成横幅也会被新横幅直接替换，不堆叠。
     - 默认正常完成（`completed`）和出错结束（`error`）都会提醒；手动点停止（`aborted`）不提醒；子代理会话默认不提醒。
3. **提问与审批等待提醒（区分当前会话与后台会话）**：会话中途弹出「提问 / 选择框」（`ask_user_question`）或「提权审批」时——
   - **窗口可见，且提问来自你当前正在看的会话**：只在 DSH 窗口右下角出一张「等待回答 / 等待审批」的常驻页面卡片（位置与完成卡片一致，不用去看左侧栏小圆点），不弹系统通知。
   - **窗口可见，但提问来自其他后台会话**：弹出 **Windows 系统 Toast**（标明来源会话标题），同时在当前窗口右下角同步出一张带来源标题的卡片。**点系统横幅或「打开 DSH 处理」会自动唤起 DSH 并直接切到该提问会话**（通过本机回环回调精准定位会话，不再只是打开主窗口）。
   - **DSH 窗口最小化或不可见**：弹出 **Windows 原生 Toast**（默认常驻显示直到你处理，带「打开 DSH 处理」和「关闭提示」按钮）。点击后唤回 DSH 并直接切到提问会话；「关闭提示」只收起横幅。子代理会话默认不弹。
   - **自动清理**：你在页面里答完/中止了提问审批、或切到了该会话查看时，对应的系统横幅和页面「等待回答」卡片都会自动消失。
## 为什么窗口内浮层不用系统通知

手动通知强调「贴在 DSH 窗口的右下角」、位置随窗口缩放移动，所以挂在页面 DOM 上；而窗口最小化后页面浮层不可见、浏览器定时器也会被节流，因此会话完成提醒在未聚焦场景改由宿主进程直接发系统 Toast，两者互补。

## 安装

```powershell
dsh plugin --profile desktop add link:C:/Users/<你>/.dsh/dsh-notify
```

或把本目录放到任意位置后用 `link:` 指过去。装完在插件列表里启用 `dsh-notify`，重启宿主或按一次刷新。

## 用法

agent 侧，任意技能收尾时调用：

```js
dsh_notify({
  title: '插件更新检查完成',
  body: '3 个建议现在升级：dsh-free-search / dsh-agy-link / dshmarket',
  level: 'warn',      // info | success | warn | error
  timeout: 0,         // 0 = 常驻到手动关闭；正数为秒数
  source: 'dsh-plugin-update-audit'
})
```

没有 agent 工具的场合（定时任务、PowerShell 脚本），走同一个插件的本机回环端点，字段含义完全一致：

```powershell
$body = @{
  session = '<会话 id>'
  title   = '任务完成'
  body    = '日报已生成'
  level   = 'success'
  timeout = 8
} | ConvertTo-Json
Invoke-RestMethod -Uri 'http://127.0.0.1:<宿主端口>/dsh-notify/push' -Method Post -ContentType 'application/json' -Body $body
```

宿主端口就是 DSH 窗口地址里的端口，插件会自动处理反代子路径。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖 `dsh-notify` 的 `config`：

| 字段 | 默认 | 含义 |
|---|---|---|
| `bottomOffset` | `96` | 距窗口底部偏移（像素）。DSH 底部有输入框，需要留出空间 |
| `rightOffset` | `20` | 距窗口右侧偏移 |
| `defaultTimeoutSec` | `0` | 未指定 `timeout` 时的停留秒数；`0` 为常驻 |
| `maxVisible` | `5` | 同时最多显示几张卡片，超出挤掉最旧的 |
| `notifyOnTurnEnd` | `true` | 会话每轮结束自动提醒总开关（关闭后页面浮层与系统 Toast 都不再自动弹） |
| `notifyErrorTurn` | `true` | 回合出错结束（`reason=error`）也自动提醒；手动停止始终不提醒 |
| `notifySubagentTurnEnd` | `false` | 子代理会话结束是否也自动提醒 |
| `notifyQuestion` | `true` | 提问 / 选择框等待回答提醒：当前会话在窗口右下角出卡片，后台会话弹系统通知，子代理不提醒 |
| `notifyApproval` | `true` | 提权审批等待决定提醒：当前会话在窗口右下角出卡片，后台会话弹系统通知，子代理不提醒 |
| `turnSettleQuietMs` | `3000` | 回合结束后的静默合并毫秒数：期间若紧接着开始新一轮则视为还在连续工作，暂不提醒 |
| `waitNotifyTimeoutSec` | `0` | 提问 / 审批系统 Toast 的展示时长：`0` = 常驻显示直到点击或点「关闭提示」（推荐，避免错过）；正数使用系统普通横幅（`>10` 约 25 秒，`<=10` 约 7 秒，到期收起进通知中心） |
| `turnEndTimeoutSec` | `20` | 自动完成提醒的页面卡片停留秒数，并决定系统 Toast 横幅档位（`>10` 秒或 `<=0` 用 long 档约 25 秒，否则 short 档约 7 秒） |
| `turnEndSound` | `true` | 系统 Toast 是否播放默认提示音 |

注意：系统 Toast 的横幅位置固定在屏幕右下角，且受 Windows「专注助手 / 勿扰」开关影响（勿扰开启时横幅进通知中心而不弹出）。

## 接口

全部为本机回环，非回环请求返回 403。

| 端点 | 方法 | 用途 |
|---|---|---|
| `/dsh-notify/state?session=<id>` | GET | 浏览器轮询取本会话的通知 |
| `/dsh-notify/push` | POST | 脚本推一条通知 |
| `/dsh-notify/dismiss` | POST | 关掉一条（浏览器点关闭时调用） |
| `/dsh-notify/diag` | POST | 浏览器侧诊断上报，只写日志 |
| `/dsh-notify/health` | GET | 本机只读诊断：返回窗口焦点上报状态、最近 20 条 `turn/end` 提醒判定和最近 20 条提问/审批提醒记录 |

通知按会话归属，但**不隔离**：查询某个会话时，本会话的通知排在最前，其他会话的通知也会一并返回并标出来源会话标题。这样技能在后台会话跑完时，你即使切到了别的会话也能看到那条提醒，同时知道它来自哪件事。

请求必须带 `session`；缺失时返回空列表。其他会话的通知带 `foreign: true` 与 `fromSession`（会话标题，取不到时回退为 id 前 8 位）。

## 排障

日志在 `~/.dsh/dsh-notify.log`，只有加载过程和异常才写，正常轮询不写。

界面不出现时按这三条依次查：

1. `~/.dsh/dsh-notify.log` 里有没有 `apply 被调用`。没有说明 client 半边没挂上，检查 `cordis.patch.yml` 与插件是否启用。
2. 有没有 `state 非 200` 或 `state 请求失败`。有则查宿主端口与反代前缀。
3. 宿主 `GET /dsh-notify/state?session=<当前会话 id>` 是否返回 `items` 有内容。为空说明推给了错误的会话。

## 实现要点

写同类 client 插件时这两条最容易踩：

- `window.__ModuleLoader__.load({ id, factory })` 的 `factory` **必须是函数**，宿主在装配插件集合时调用它。直接给对象的话宿主执行一次就结束，`apply` 永远不会被调用——表现是插件显示已加载、HTTP 路由也通，但界面永远不出现。
- `exports.apply` 与 `exports.inject` 要挂在 factory 返回的对象上。本项目用外层 IIFE 返回 `(require) => module.exports` 的形态。

## 许可

MIT
