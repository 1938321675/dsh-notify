# dsh-notify

自用消息通知插件，给 DeepSeek Harness 用：agent 调用一次 `dsh_notify`，消息就弹在**DSH 窗口的右下角**。任意技能、脚本、定时任务都能复用。

## 为什么不用系统通知

Windows Toast 的坐标是屏幕右下角。窗口化时它和 DSH 窗口根本不在一起，也没有关闭按钮、不能堆叠。本插件的浮层挂在 DSH 页面里，`position: fixed` 的参照系是浏览器视口，所以它始终贴在窗口右下角，窗口怎么缩放拖动都跟着走。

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

## 接口

全部为本机回环，非回环请求返回 403。

| 端点 | 方法 | 用途 |
|---|---|---|
| `/dsh-notify/state?session=<id>` | GET | 浏览器轮询取本会话的通知 |
| `/dsh-notify/push` | POST | 脚本推一条通知 |
| `/dsh-notify/dismiss` | POST | 关掉一条（浏览器点关闭时调用） |
| `/dsh-notify/diag` | POST | 浏览器侧诊断上报，只写日志 |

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
