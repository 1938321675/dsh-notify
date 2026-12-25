/**
 * dsh-notify — 自用消息通知插件（Host 半边）。
 *
 * 职责只有两件：
 *   1. 向 agent 注册 `dsh_notify` 工具，任意技能/会话都能调用；
 *   2. 用 `webServer.register` 暴露同源只读端点，供 Client 半边轮询取通知。
 *
 * 为什么不用系统 Toast：Windows Toast 的坐标是屏幕右下角，窗口化时位置全错，
 * 也没有关闭按钮与堆叠能力。Client 半边用 `position: fixed` 贴在 DSH 页面上，
 * 参照系是浏览器视口，所以它天然就是「DSH 窗口的右下角」。
 *
 * 数据传递刻意走 HTTP 轮询而不是私有推送接口：dsh-attention 与 dsh-task-progress
 * 都用的同一条路（webServer.register + 客户端轮询），是这套宿主上被验证过的形态。
 */
import { createHash, randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { createRequire } from 'node:module'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** 单条通知的存留上限。常驻卡片（timeout<=0）不受此限，由用户点关闭移除。 */
const MAX_NOTIFICATIONS = 50
/** 通知在内存里最多保留多久，超过即淘汰，避免长时间运行的宿主无界增长。 */
const MAX_AGE_MS = 24 * 60 * 60 * 1000
/** 最后一次收到「窗口可见」上报超过该毫秒数，视为不可见（防止页面休眠后误以为窗口还开着）。 */
const VISIBILITY_STALE_MS = 15000
/** 回合结束后等待续跑的静默期：期间有新一轮 turn/start 则合并，真正停下才提醒一次。 */
const TURN_SETTLE_QUIET_MS = 3000
/** 会话最后一条回复缓存上限，供回合结束时取摘要。 */
const MAX_REPLY_CACHE = 200
/** Toast 分组名（用于按组撤回）。 */
const TOAST_GROUP = 'dshnotify'

/** WinRT Toast 用的固定 PowerShell AUMID（系统内置，免注册表改动）。 */
const DEFAULT_TOAST_AUMID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'

/**
 * WinRT Toast 增删脚本（PowerShell 5.1 + WinRT ToastNotificationManager）。
 * 参数全部走环境变量，避开中文代码页与引号转义。
 * 支持：
 *   - Show：设置 Tag / Group / ExpirationTime，配合 reminder 场景实现「常驻直到撤回」或「严格到期消失」；
 *   - Remove：按 Tag + Group 把已弹出的横幅从屏幕和通知中心一并移除。
 */
const TOAST_SCRIPT = `
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$aumid = [string]$env:DSH_NOTIFY_AUMID
$group = [string]$env:DSH_NOTIFY_GROUP
$tag = [string]$env:DSH_NOTIFY_TAG
$mode = [string]$env:DSH_NOTIFY_MODE
$hist = [Windows.UI.Notifications.ToastNotificationManager]::History
if ($mode -eq 'remove') {
  if ($tag) { $hist.Remove($tag, $group, $aumid) } else { $hist.Clear($aumid) }
  exit 0
}
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml([string]$env:DSH_NOTIFY_XML)
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
if ($tag) { $toast.Tag = $tag }
if ($group) { $toast.Group = $group }
$expireSec = 0
try { $expireSec = [int]$env:DSH_NOTIFY_EXPIRE_SEC } catch { $expireSec = 0 }
if ($expireSec -gt 0) {
  $toast.ExpirationTime = [DateTimeOffset]::Now.AddSeconds($expireSec)
}
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid)
$notifier.Show($toast)
`.trim()

const xmlEscape = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
}[ch]))

const DEFAULT_CONFIG = {
  /** 距离窗口底部的偏移；DSH 底部有输入框，96px 是 task-progress 验证过的值。 */
  bottomOffset: 96,
  /** 距离窗口右侧的偏移。 */
  rightOffset: 20,
  /** 未指定 timeout 时的默认停留秒数；0 表示常驻到手动关闭。 */
  defaultTimeoutSec: 0,
  /** 最多同时显示几张卡片，超出后挤掉最旧的。 */
  maxVisible: 5,
  /** 回合结束自动提醒总开关（窗口内浮层始终记录，窗口未聚焦时额外弹系统 Toast）。 */
  notifyOnTurnEnd: true,
  /** 回合出错结束（reason=error）也提醒；手动停止（aborted）始终不提醒。 */
  notifyErrorTurn: true,
  /** 子代理会话结束是否提醒。 */
  notifySubagentTurnEnd: false,
  /** 提问 / 选择框等待回答时提醒（窗口可见时不弹）。 */
  notifyQuestion: true,
  /** 提权审批请求等待决定时提醒（窗口可见时不弹）。 */
  notifyApproval: true,
  /** 回合结束后等待连续轮次的静默秒数（期间继续跑则合并，不重复弹通知）。 */
  turnSettleQuietMs: 3000,
  /** 自动完成通知的页面卡片停留秒数；0 或负数表示常驻。系统 Toast 据此选 short/long。 */
  turnEndTimeoutSec: 20,
  /** 提问/审批等待系统 Toast 的展示方式：0（默认）= 常驻横幅直到手动点击或关闭；正数按秒取系统横幅档（>10 秒约 25s，<=10 秒约 7s）。 */
  waitNotifyTimeoutSec: 0,
  /** 系统 Toast 是否播放默认提示音。 */
  turnEndSound: true,
}

const LEVELS = new Set(['info', 'success', 'warn', 'error'])

const isSubagentSession = (session) => {
  const header = session?.header
  return header?.origin === 'subagent' || Number(header?.delegationDepth) > 0
}

const textOfMessage = (message) => {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

/** 协议处理脚本内嵌在插件代码里，启动时写到固定目录 ~/.dsh/dsh-notify-handler/，不受 unlag 临时加载目录影响。 */
const HANDLER_DIR = () => join(homedir(), '.dsh', 'dsh-notify-handler')
const PROTOCOL_NAME = 'dsh-notify'
const HANDLER_PS1 = "param([string]$Uri)\n$ErrorActionPreference = 'SilentlyContinue'\nif (-not $Uri) { $Uri = [string]$env:DSH_NOTIFY_URI }\nif (-not $Uri -and $args.Count -gt 0) { $Uri = [string]$args[0] }\nif (-not $Uri) { exit 0 }\n$Uri = $Uri.Trim().Trim('\"')\n\n$logFile = Join-Path $env:USERPROFILE '.dsh\\dsh-notify-handler.log'\nfunction Write-Log([string]$msg) {\n  try { Add-Content -LiteralPath $logFile -Value (\"{0} {1}\" -f (Get-Date -Format o), $msg) -Encoding UTF8 } catch {}\n}\n\n$stripped = $Uri -replace '^dsh-notify:(//)?', ''\n$parts = @($stripped.Split('/') | Where-Object { $_ })\n$token = ''\n$port = 0\nif ($parts.Count -ge 2 -and $parts[0] -eq 'open') {\n  $token = [Uri]::UnescapeDataString($parts[1])\n  if ($parts[2] -match '^\\d{1,5}$') { $port = [int]$parts[2] }\n}\nif (-not $token -or $port -lt 1 -or $port -gt 65535) {\n  Write-Log (\"bad uri: \" + $Uri)\n  exit 1\n}\n\n$sessionId = ''\n$platform = 'desktop'\n$webUrl = 'http://127.0.0.1:' + $port\n\ntry {\n  $req = [System.Net.HttpWebRequest]::Create($webUrl + '/dsh-notify/open?t=' + [Uri]::EscapeDataString($token))\n  $req.Method = 'GET'\n  $req.Timeout = 8000\n  $req.AllowAutoRedirect = $false\n  $req.Accept = 'application/json'\n  $resp = $req.GetResponse()\n  $reader = New-Object System.IO.StreamReader($resp.GetResponseStream())\n  $body = $reader.ReadToEnd()\n  $reader.Close()\n  $resp.Close()\n  $json = $body | ConvertFrom-Json\n  if ($json.sessionId) { $sessionId = [string]$json.sessionId }\n  if ($json.platform) { $platform = [string]$json.platform }\n  Write-Log (\"click ok token=$token sid=$sessionId platform=$platform\")\n} catch {\n  Write-Log (\"http callback failed: \" + $_.Exception.Message)\n}\n\nif ($platform -eq 'desktop') {\n  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue\n  Start-Process 'dsh://open' | Out-Null\n} else {\n  $target = $webUrl + '/'\n  if ($sessionId) { $target += '#dshnotify=' + [Uri]::EscapeDataString($sessionId) }\n  Start-Process $target | Out-Null\n}\nexit 0\n"
const HANDLER_VBS = "' Hidden launcher for dsh-notify:// protocol (path-only URI, no & so cmd never splits it).\nOption Explicit\nDim sh, ps, scriptDir, ps1, uri, cmd, q\nIf WScript.Arguments.Count < 1 Then WScript.Quit 0\nq = Chr(34)\nuri = Replace(WScript.Arguments(0), q, \"\")\nscriptDir = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, \"\\\"))\nps1 = scriptDir & \"open-handler.ps1\"\nSet sh = CreateObject(\"WScript.Shell\")\nps = sh.ExpandEnvironmentStrings(\"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\")\ncmd = q & ps & q & \" -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File \" & q & ps1 & q & \" \" & q & uri & q\nsh.Run cmd, 0, False\n"

/** 注册当前用户 HKCU 下的 dsh-notify:// 协议（免管理员），点击 Toast 时由隐藏 VBS+PowerShell 静默处理，绝不打开浏览器。 */
function registerProtocolIfNeeded(diagFn) {
  if (process.platform !== 'win32') return
  try {
    const dir = HANDLER_DIR()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const ps1Path = join(dir, 'open-handler.ps1')
    const vbsPath = join(dir, 'dsh-notify-open.vbs')
    writeFileSync(ps1Path, HANDLER_PS1, 'utf8')
    writeFileSync(vbsPath, HANDLER_VBS, 'utf8')
    const windir = process.env.windir || process.env.WINDIR || 'C:\\Windows'
    const wscript = join(windir, 'System32', 'wscript.exe')
    const key = 'HKCU\\Software\\Classes\\' + PROTOCOL_NAME
    const command = '"' + wscript + '" //nologo //B "' + vbsPath + '" "%1"'
    const runs = [
      ['add', key, '/ve', '/d', 'URL:dsh-notify Protocol', '/f'],
      ['add', key, '/v', 'URL Protocol', '/t', 'REG_SZ', '/d', '', '/f'],
      ['add', key + '\\shell\\open\\command', '/ve', '/t', 'REG_SZ', '/d', command, '/f'],
    ]
    for (const args of runs) {
      const r = spawnSync('reg', args, { windowsHide: true, encoding: 'utf8' })
      if (r.status !== 0) diagFn('注册 dsh-notify 协议失败: ' + (r.stderr || r.status))
    }
    diagFn('已就绪 dsh-notify:// 静默协议回调处理')
  } catch (e) {
    diagFn('注册 dsh-notify 协议异常: ' + String(e?.message ?? e))
  }
}
const buildProtocolUri = (token, webServerPort) => {
  const port = Number(webServerPort)
  return `dsh-notify://open/${encodeURIComponent(token)}/${Number.isInteger(port) && port > 0 ? port : ''}`
}
/**
 * Win32 原生窗口探测器：直接查 DSH 主窗口是否最小化（IsIconic）或隐藏（!IsWindowVisible）。
 * 页面 document.visibilityState 在 Electron 最小化时可能仍是 visible，系统 API 才是权威。
 * 懒加载 koffi，任何失败都返回 null 回退到客户端上报，绝不影响主流程。
 */
let nativeWinChecker // undefined=未初始化，null=不可用，function=可用
let nativeWinError = ''
function getNativeWindowChecker() {
  if (nativeWinChecker !== undefined) return nativeWinChecker
  nativeWinChecker = null
  if (process.platform !== 'win32') return null
  try {
    // 宿主自带 koffi 位于 app.asar/dsh/node_modules/koffi，用绝对路径锚点解析最稳
    const candidates = []
    if (process.resourcesPath) {
      candidates.push(join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'))
    }
    candidates.push('C:\\Users\\Administrator\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\package.json')
    let koffi = null
    for (const anchor of candidates) {
      try { koffi = createRequire(anchor)('koffi'); if (koffi?.load) break } catch (e) { nativeWinError = String(e?.message ?? e) }
    }
    if (!koffi?.load) return null
    const user32 = koffi.load('user32.dll')
    const IsIconic = user32.func('bool IsIconic(void *hWnd)')
    const IsWindowVisible = user32.func('bool IsWindowVisible(void *hWnd)')
    const GetWindowThreadProcessId = user32.func('uint32 GetWindowThreadProcessId(void *hWnd, uint32 *pid)')
    const EnumWindows = user32.func('bool EnumWindows(void *cb, intptr lParam)')
    const protoCb = koffi.proto(`bool EnumCb_${randomUUID().replace(/-/g, '').slice(0, 10)}(void *hWnd, intptr lParam)`)
    const dshMainPid = Number(process.ppid) || Number(process.pid)
    const checker = () => {
      let foundAny = false
      let anyShown = false
      const pidOut = [0]
      const cb = koffi.register((hWnd) => {
        // 只做纯句柄属性查询（GetWindowThreadProcessId / IsWindowVisible / IsIconic 均不发送窗口消息，零死锁）
        pidOut[0] = 0
        GetWindowThreadProcessId(hWnd, pidOut)
        if (pidOut[0] !== dshMainPid) return true
        if (!IsWindowVisible(hWnd) && !IsIconic(hWnd)) return true
        foundAny = true
        if (IsWindowVisible(hWnd) && !IsIconic(hWnd)) anyShown = true
        return true
      }, koffi.pointer(protoCb))
      try { EnumWindows(cb, 0) } finally { try { koffi.unregister(cb) } catch {} }
      if (!foundAny) return null
      return anyShown
    }
    nativeWinChecker = checker
  } catch (e) {
    nativeWinError = String(e?.stack ?? e)
    nativeWinChecker = null
  }
  return nativeWinChecker
}

const powershell51Path = () => {
  const windir = process.env.windir || process.env.WINDIR || 'C:\\Windows'
  return join(windir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

function buildToastXml({ title, body, launchUrl, actionUrl, sound, timeoutSec, sticky = false }) {
  const isSticky = sticky && timeoutSec <= 0
  const duration = timeoutSec > 10 || timeoutSec <= 0 ? 'long' : 'short'
  const scenario = isSticky ? ' scenario="reminder"' : ''
  // 点击横幅/主按钮走本机回环 HTTP 回调（Host 收到后记录待跳转 sessionId，并 302 唤起 dsh://open 恢复窗口，不开浏览器主页）
  const clickTarget = actionUrl || launchUrl
  const launch = clickTarget
    ? ` activationType="protocol" launch="${xmlEscape(clickTarget)}"`
    : ''
  const openActionUrl = actionUrl || launchUrl
  const openButton = openActionUrl
    ? `<action content="打开 DSH 处理" activationType="protocol" arguments="${xmlEscape(openActionUrl)}"/>`
    : ''
  const actionsBlock = isSticky
    ? `<actions>${openButton}<action content="关闭提示" activationType="system" arguments="dismiss"/></actions>`
    : (openButton ? `<actions>${openButton}</actions>` : '')
  const audio = sound ? '<audio src="ms-winsoundevent:Notification.Default"/>' : '<audio silent="true"/>'
  const bodyNode = body ? `<text hint-maxLines="3">${xmlEscape(body)}</text>` : ''
  return `<toast${launch}${scenario} duration="${duration}"><visual><binding template="ToastGeneric"><text hint-maxLines="2">${xmlEscape(title)}</text>${bodyNode}</binding></visual>${actionsBlock}${audio}</toast>`
}
const clip = (value, max) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

async function readJsonBody(req, limit = 8192) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('payload-too-large')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text.trim()) return {}
  return JSON.parse(text)
}

/** 写状态的路由只接受本机回环，避免同网段把别人的提示关掉。 */
function loopbackOnly(req) {
  const address = req.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

const num = (value, fallback, min, max) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

export function apply(ctx, config = {}) {
  const bool = (value, fallback) => value === undefined ? fallback : Boolean(value)
  const cfg = {
    bottomOffset: num(config.bottomOffset, DEFAULT_CONFIG.bottomOffset, 0, 400),
    rightOffset: num(config.rightOffset, DEFAULT_CONFIG.rightOffset, 0, 400),
    defaultTimeoutSec: num(config.defaultTimeoutSec, DEFAULT_CONFIG.defaultTimeoutSec, 0, 3600),
    maxVisible: num(config.maxVisible, DEFAULT_CONFIG.maxVisible, 1, 20),
    notifyOnTurnEnd: bool(config.notifyOnTurnEnd, DEFAULT_CONFIG.notifyOnTurnEnd),
    notifyErrorTurn: bool(config.notifyErrorTurn, DEFAULT_CONFIG.notifyErrorTurn),
    notifySubagentTurnEnd: bool(config.notifySubagentTurnEnd, DEFAULT_CONFIG.notifySubagentTurnEnd),
    notifyQuestion: bool(config.notifyQuestion, DEFAULT_CONFIG.notifyQuestion),
    notifyApproval: bool(config.notifyApproval, DEFAULT_CONFIG.notifyApproval),
    turnSettleQuietMs: num(config.turnSettleQuietMs, DEFAULT_CONFIG.turnSettleQuietMs, 0, 60000),
    turnEndTimeoutSec: num(config.turnEndTimeoutSec, DEFAULT_CONFIG.turnEndTimeoutSec, -1, 3600),
    waitNotifyTimeoutSec: num(config.waitNotifyTimeoutSec, DEFAULT_CONFIG.waitNotifyTimeoutSec, 0, 86400),
    turnEndSound: bool(config.turnEndSound, DEFAULT_CONFIG.turnEndSound),
  }

  /**
   * 通知按 session 分桶：DSH 的登录是整实例围栏，不是会话围栏，
   * 一个答「本进程知道的所有通知」的端点会把别的会话的文本交给任意已登录调用方。
   * 所以请求必须带 session，未知/缺失一律回空文档。
   */
  const bySession = new Map()

  /**
   * 会话标题缓存：跨会话通知要标出「来自哪个会话」，否则并行任务时
   * 分不清是哪件事发来的。取不到标题时回退到会话 id 前 8 位。
   * 标题走 sessionTitle 服务（与 dsh-attention 的 resolveTitle 同源）。
   */
  const titleCache = new Map()
  let sessionTitle = null
  ctx.inject(['sessionTitle'], (scope2) => {
    sessionTitle = scope2.sessionTitle
    scope2.effect(() => () => { sessionTitle = null }, 'dsh-notify: session titles')
  })
  const titleOf = (sessionId, sessionObj) => {
    if (titleCache.has(sessionId)) return titleCache.get(sessionId)
    let title = ''
    try {
      const found = sessionObj ?? ctx.get?.('sessions')?.get?.(sessionId)
      const session = found?.session ?? found
      title = String(
        sessionTitle?.get?.(session)?.title
        || session?.header?.title
        || found?.title
        || '',
      ).trim()
    } catch { /* 取不到就退回 id 前缀 */ }
    const label = clip(title, 24) || sessionId.slice(0, 8)
    titleCache.set(sessionId, label)
    return label
  }

  const prune = (list) => {
    const now = Date.now()
    const kept = list.filter((item) => now - item.createdAt < MAX_AGE_MS)
    return kept.slice(-MAX_NOTIFICATIONS)
  }

  const addNotification = ({ sessionId, title, body, level, timeoutSec, source, detail }) => {
    const now = Date.now()
    const entry = {
      id: randomUUID(),
      title: clip(title, 120) || '通知',
      body: clip(body, 400),
      level: LEVELS.has(level) ? level : 'info',
      timeoutSec: num(timeoutSec, cfg.defaultTimeoutSec, -1, 3600),
      source: clip(source, 60),
      detail: clip(detail, 400),
      createdAt: now,
      sessionId,
    }
    const list = bySession.get(sessionId) ?? []
    list.push(entry)
    bySession.set(sessionId, prune(list))
    return entry
  }

  // 注册诊断：桌面端把宿主子进程 stdout 收走，console 不留痕，
  // 所以异常一律追加到固定日志文件，便于定位工具为何没进表。
  const diag = (message) => {
    try {
      appendFileSync(
        join(homedir(), '.dsh', 'dsh-notify.log'),
        `${new Date().toISOString()} ${message}\n`,
        'utf8',
      )
    } catch { /* 日志写不进也不影响主流程 */ }
  }

  // tools 服务就绪的那一次注册即可。回调不接收参数，改用外层 ctx.tools
  // （与 dsh-meme 的 ctx.inject(['tools'], () => safeRegister(null)) 一致）。
  ctx.inject(['tools'], () => {
    diag(`tools 服务就绪，开始注册；ctx.tools=${typeof ctx.tools} defineTool=${typeof defineTool}`)
    const register = () => ctx.tools.register(defineTool({
      name: 'dsh_notify',
      description: '在 DeepSeek Harness 窗口右下角弹出消息通知，供任意技能在收尾时告知用户结果。'
        + '用户看不到你的收尾文字时用它可以主动提示；同一条结论只弹一次，不要连续弹。'
        + 'timeout=0 表示常驻直到用户手动关闭（适合「必须看一眼」的结论），正数为秒数、到期自动消失。',
      parameters: {
        title: { type: 'string', description: '通知标题，一行，例如「插件更新检查完成」' },
        body: { type: 'string', description: '通知正文，一两句话；要点用顿号或分号隔开' },
        level: { type: 'string', description: '语气：info（默认）/ success / warn / error' },
        timeout: { type: 'number', description: '停留秒数；0 = 常驻到手动关闭（默认），-1 = 不限' },
        source: { type: 'string', description: '来源标记，例如技能名，便于区分是哪件事的提醒' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: value.message }],
      },
      execute(args, exec) {
        // 会话 id 取自执行上下文里的 agent（mnemon 的 requireAgent(exec).id 同一来源）。
        // 没有它就不落桶：宁可明说失败，也不把通知丢进一个谁都读不到的地方。
        const sessionId = String(exec?.agent?.id ?? '').trim()
        if (!sessionId) {
          return { ok: false, message: 'dsh_notify 需要会话上下文，当前调用没有 session，未弹出通知。' }
        }
        const entry = addNotification({
          sessionId,
          title: args?.title,
          body: args?.body,
          level: args?.level,
          timeoutSec: args?.timeout,
          source: args?.source,
        })
        const keep = entry.timeoutSec === 0 || entry.timeoutSec < 0
        return {
          ok: true,
          id: entry.id,
          level: entry.level,
          message: `已在 DSH 窗口右下角弹出通知「${entry.title}」${keep ? '（常驻，等待关闭）' : `（${entry.timeoutSec} 秒后自动消失）`}。`,
        }
      },
    }))
    try {
      register()
      diag('注册成功：dsh_notify 已交给 ctx.tools')
    } catch (error) {
      // duplicate 表示已经注册过，不需要再报错；其余情况必须留下痕迹。
      const detail = String(error?.message ?? error)
      if (/duplicate/i.test(detail)) diag(`注册返回 duplicate（视为已注册）: ${detail}`)
      else diag(`注册失败: ${detail}`)
      ctx.logger?.error?.(`[dsh-notify] 工具注册失败: ${detail}`)
    }
  })

  // ---- 当前查看的会话跟踪（由客户端上报 current=<sessionId>）与点击横幅后的待跳转请求 ----
  const clientCurrentSession = new Map() // clientId -> { sessionId, at }
  /** 当前正在查看的会话集合：以客户端上报的 current 会话心跳新鲜（10 秒内）为准，与窗口最小化状态在提醒逻辑里组合判断。 */
  const currentViewedSessions = () => {
    const now = Date.now()
    const set = new Set()
    for (const [cid, info] of clientCurrentSession) {
      if (now - info.at >= 10000) { clientCurrentSession.delete(cid); continue }
      if (info.sessionId) set.add(info.sessionId)
    }
    return set
  }
  // 客户端会话跳转请求：token -> { sessionId, expiresAt }
  const pendingNavigations = new Map()
  const queueNavigation = (sessionId) => {
    if (!sessionId) return
    const token = randomUUID().slice(0, 8)
    pendingNavigations.set(token, { sessionId, expiresAt: Date.now() + 30000 })
    for (const [k, v] of pendingNavigations) if (Date.now() > v.expiresAt) pendingNavigations.delete(k)
  }
  // ---- 窗口可见性跟踪（只有最小化/不可见才弹系统 Toast；窗口开着即使失焦也只出页面卡片） ----
  // 按 clientId 分别记录，避免多个浏览器/窗口里某个后台标签页的轮询把可见状态覆盖掉。
  const clientVisibility = new Map() // clientId -> { visible, at }
  const pruneClients = () => {
    const now = Date.now()
    for (const [id, info] of clientVisibility) {
      if (now - info.at >= VISIBILITY_STALE_MS) clientVisibility.delete(id)
    }
  }
  const isWindowVisible = () => {
    // 优先使用 Win32 原生窗口状态（IsIconic 最小化 / IsWindowVisible 隐藏，系统级绝对准确）
    try {
      const check = getNativeWindowChecker()
      if (check) {
        const result = check()
        if (result !== null && result !== undefined) return Boolean(result)
      }
    } catch { /* 回退客户端上报 */ }
    pruneClients()
    for (const info of clientVisibility.values()) {
      if (info.visible) return true
    }
    return false
  }
  const recordVisibilityFromParams = (getParam) => {
    const cid = getParam('cid')
    if (!cid || getParam('current') === null) return
    const raw = getParam('visible')
    if (raw === null) return
    const now = Date.now()
    clientVisibility.set(cid, { visible: raw === '1' || raw === 'true', at: now })
    pruneClients()
  }

  const lastReplyText = new Map()
  const recentTurnEnds = []
  const recordTurnEnd = (entry) => {
    recentTurnEnds.push({ at: Date.now(), ...entry })
    if (recentTurnEnds.length > 20) recentTurnEnds.shift()
  }
  let toastFallbackUrl = 'http://127.0.0.1:3080/'
  const isDesktopProfile = () => {
    try {
      return ctx.get?.('profileContext')?.name === 'desktop'
    } catch {
      return false
    }
  }
  const fallbackLaunchUrl = (webServer) => {
    const port = Number(webServer?.port)
    return Number.isSafeInteger(port) && port > 0 && port <= 65535
      ? `http://127.0.0.1:${port}/`
      : 'http://127.0.0.1:3080/'
  }
  ctx.on('session/event', (session, event) => {
    if (event?.type === 'session/title' && session?.id) {
      titleCache.delete(String(session.id))
      return
    }
    if (event?.type !== 'assistant/message') return
    const text = textOfMessage(event.data?.message)
    const sid = String(session?.id ?? '')
    if (sid && text) {
      lastReplyText.delete(sid)
      lastReplyText.set(sid, text)
      while (lastReplyText.size > MAX_REPLY_CACHE) {
        lastReplyText.delete(lastReplyText.keys().next().value)
      }
    }
  }, { global: true })

  // ---- WinRT Toast 串行队列（支持 Show / Remove，带 ExpirationTime 与 Tag 去重） ----
  let toastChain = Promise.resolve()
  let disposed = false
  ctx.effect(() => () => { disposed = true }, 'dsh-notify: toast disposed')

  const runToastScript = (mode, envExtra) => new Promise((resolve) => {
    if (disposed || process.platform !== 'win32') return resolve()
    const encoded = Buffer.from(TOAST_SCRIPT, 'utf16le').toString('base64')
    let child
    try {
      child = spawn(
        powershell51Path(),
        ['-NoProfile', '-STA', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        {
          env: {
            ...process.env,
            DSH_NOTIFY_MODE: mode,
            DSH_NOTIFY_GROUP: TOAST_GROUP,
            DSH_NOTIFY_AUMID: DEFAULT_TOAST_AUMID,
            ...envExtra,
          },
          windowsHide: true,
          stdio: 'ignore',
        },
      )
    } catch (error) {
      diag(`Toast ${mode} 启动失败: ${String(error?.message ?? error)}`)
      return resolve()
    }
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(watchdog)
      resolve()
    }
    const watchdog = setTimeout(() => {
      diag(`Toast ${mode} 进程超过 8 秒未退出，强制终止以防堵塞队列`)
      try { child.kill() } catch { /* 忽略 */ }
      done()
    }, 8000)
    watchdog.unref?.()
    child.once('exit', () => setTimeout(done, 100))
    child.once('error', (error) => {
      diag(`Toast ${mode} 进程错误: ${String(error?.message ?? error)}`)
      done()
    })
  })

  const enqueueToastJob = (job) => {
    toastChain = toastChain.then(() => runToastScript(job.mode, job.env)).catch(() => {})
    return toastChain
  }

  const tagOf = (prefix) => {
    // 每条横幅使用全新唯一 tag（<=16 字符），避免 Windows 对刚 Remove 的同名 tag 静默吞掉 Show 的问题。
    // 撤回时统一按会话记录多个 tag 逐个清理。
    return `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 8)}`
  }

  const clickCallbacks = new Map() // clickToken -> { sessionId, expiresAt }
  let currentWebPort = 0
  const showToast = ({ title, body, sound, timeoutSec, sticky, tag, focusSessionId }) => {
    // 限时 Toast 给 5 秒缓冲的 ExpirationTime，避免横幅卡住永不消失；常驻由 History.Remove 主动撤回。
    const expireSec = sticky || timeoutSec <= 0
      ? 86400
      : Math.max(10, Math.ceil(timeoutSec * 1.5))
    const clickToken = focusSessionId ? randomUUID().slice(0, 8) : ''
    if (clickToken) clickCallbacks.set(clickToken, { sessionId: focusSessionId, expiresAt: Date.now() + 3600 * 1000 })
    const actionUrl = clickToken ? buildProtocolUri(clickToken, currentWebPort) : ''
    void enqueueToastJob({
      mode: 'show',
      env: {
        DSH_NOTIFY_XML: buildToastXml({ title, body, launchUrl: toastLaunchUrl(), actionUrl, sound, timeoutSec, sticky }),
        DSH_NOTIFY_TAG: tag || '',
        DSH_NOTIFY_EXPIRE_SEC: String(expireSec),
      },
    })
  }

  const removeToast = (tag) => {
    void enqueueToastJob({
      mode: 'remove',
      env: { DSH_NOTIFY_TAG: tag || '' },
    })
  }

  const toastLaunchUrl = () => isDesktopProfile() ? 'dsh://open' : toastFallbackUrl

  // ---- 提问 / 审批等待介入提醒（waterfall：只通知并 next() 放行原生卡片） ----
  // 每个会话最多保留一张当前等待提醒；用户在页面答完、请求被取消或窗口变可见时，自动撤回残留横幅。
  const pendingWaitTags = new Map() // sessionId -> Set<tag>
  const recentWaitEvents = []
  let lastClientNavLog = ''

  const trackWaitTag = (sessionId, tag, signal) => {
    let tags = pendingWaitTags.get(sessionId)
    if (!tags) { tags = new Set(); pendingWaitTags.set(sessionId, tags) }
    tags.add(tag)
    const cleanup = () => {
      const set = pendingWaitTags.get(sessionId)
      if (!set || !set.delete(tag)) return
      if (set.size === 0) pendingWaitTags.delete(sessionId)
      removeToast(tag)
    }
    signal?.addEventListener('abort', cleanup, { once: true })
    return cleanup
  }

  const clearWaitsForSession = (sessionId, reason) => {
    // 清掉该会话在页面右下角对应的「等待回答 / 等待审批」常驻卡片
    const list = bySession.get(sessionId) ?? []
    const nextList = list.filter((item) => item.source !== '等待回答' && item.source !== '等待审批')
    if (nextList.length !== list.length) bySession.set(sessionId, nextList)

    const tags = pendingWaitTags.get(sessionId)
    if (tags && tags.size > 0) {
      pendingWaitTags.delete(sessionId)
      for (const tag of tags) removeToast(tag)
      diag(`${reason}，撤回会话 ${sessionId} 的残留提问/审批横幅 ${tags.size} 张`)
    }
  }

  // 窗口可见时仅撤回「当前正在看会话」的提醒横幅；后台会话的常驻横幅保留到用户处理或切到该会话。
  const visibilitySweepTimer = setInterval(() => {
    if (!isWindowVisible()) return
    const viewed = currentViewedSessions()
    for (const sid of [...pendingWaitTags.keys()]) {
      if (viewed.has(sid)) clearWaitsForSession(sid, '用户已切到该会话查看')
    }
  }, 1000)
  visibilitySweepTimer.unref?.()
  ctx.effect(() => () => clearInterval(visibilitySweepTimer), 'dsh-notify: visibility sweep')

  // 分级提醒规则：
  // 1) 窗口可见 + 提问来自用户当前正看的会话 -> 只出 DSH 右下角页面卡片（不弹系统通知）；
  // 2) 窗口可见 + 提问来自其他后台会话 -> 弹系统 Toast（点击精准切到该会话） + 当前窗口右下角出带来源标题的页面卡片；
  // 3) 窗口不可见（最小化/隐藏） -> 弹系统 Toast（点击唤起并精准切到该会话）。
  const notifyWait = (kind, session, title, body, signal) => {
    try {
      const sessionId = String(session?.id ?? '')
      if (!sessionId) return { skipped: 'no-session' }
      if (isSubagentSession(session)) return { skipped: 'subagent' }
      const visible = isWindowVisible()
      const isCurrent = currentViewedSessions().has(sessionId)
      const tag = tagOf(kind === 'question' ? 'q' : 'a')
      let toastFired = false
      let cardAdded = false

      if (!visible || !isCurrent) {
        toastFired = true
        diag(`${kind} 需系统提醒（visible=${visible}, isCurrent=${isCurrent}），发系统 Toast session=${sessionId} tag=${tag}`)
        showToast({
          title,
          body,
          sound: cfg.turnEndSound,
          timeoutSec: cfg.waitNotifyTimeoutSec,
          sticky: !visible && cfg.waitNotifyTimeoutSec <= 0, // 窗口可见时后台会话提问也用限时提醒（long 档），避免遮挡
          tag,
          focusSessionId: sessionId,
        })
        trackWaitTag(sessionId, tag, signal)
      }

      // 窗口可见时，页面右下角始终补一张提醒卡片（当前会话不标 foreign，后台会话自动带来源标题）
      if (visible) {
        cardAdded = true
        addNotification({
          sessionId,
          title,
          body,
          level: kind === 'approval' ? 'warn' : 'info',
          timeoutSec: 0, // 常驻卡片：提问还在等，卡片就留着，答完后在下一节清理
          source: kind === 'approval' ? '等待审批' : '等待回答',
        })
      }

      const entry = { at: Date.now(), kind, sessionId, title, body, visible, isCurrent, toastFired, cardAdded }
      recentWaitEvents.push(entry)
      if (recentWaitEvents.length > 20) recentWaitEvents.shift()
      return entry
    } catch (error) {
      diag(`${kind} 提醒异常（已忽略，不影响原生提问/审批）: ${String(error?.message ?? error)}`)
      return { error: String(error?.message ?? error) }
    }
  }
  ctx.on('user-questions/request', async function (request, next) {
    const session = request?.agent?.session ?? ctx.get?.('sessions')?.get?.(request?.agent?.id)
    const sid = String(session?.id ?? request?.agent?.id ?? '')
    if (cfg.notifyQuestion && !request?.signal?.aborted) {
      const questions = Array.isArray(request?.questions) ? request.questions : []
      const first = questions[0]
      const who = session ? titleOf(String(session.id), session) : '当前会话'
      const countNote = questions.length > 1 ? `（共 ${questions.length} 题）` : ''
      const title = `等待你回答：${who}`
      const body = `${clip(first?.question || first?.header || '需要你做选择', 90)}${countNote}`
      notifyWait('question', session, title, body, request?.signal)
    }
    try {
      const answer = await next()
      // 用户已在页面作答，立刻撤回该会话的提问提醒横幅
      if (sid) clearWaitsForSession(sid, '提问已得到回答')
      return answer
    } catch (error) {
      if (sid) clearWaitsForSession(sid, '提问流程结束/中止')
      throw error
    }
  }, { global: true, prepend: true })

  ctx.on('approval/request', async function (req, next) {
    const session = req?.agent?.session ?? ctx.get?.('sessions')?.get?.(req?.agent?.id)
    const sid = String(session?.id ?? req?.agent?.id ?? '')
    if (cfg.notifyApproval && !req?.signal?.aborted) {
      const who = session ? titleOf(String(session.id), session) : '当前会话'
      const tool = req?.toolName ? String(req.toolName) : '工具'
      const reason = clip(req?.displayReason?.zh || req?.displayReason?.en || req?.reason || '', 90)
      const title = `等待审批：${who}`
      const body = `${tool} 请求授权${reason ? `：${reason}` : ''}，点击通知回会话处理`
      notifyWait('approval', session, title, body, req?.signal)
    }
    try {
      const outcome = await next()
      if (sid) clearWaitsForSession(sid, '审批已得到处理')
      return outcome
    } catch (error) {
      if (sid) clearWaitsForSession(sid, '审批流程结束/中止')
      throw error
    }
  }, { global: true, prepend: true })

  // ---- 会话完成自动提醒（turn/end → 静默合并 → 真正停下才提醒一次） ----
  const pendingTurnTimers = new Map() // sessionId -> timer

  const settleTurnNotification = (session, kind, reasonObj) => {
    const sessionId = String(session?.id ?? '')
    const title = kind === 'error'
      ? `出错：${titleOf(sessionId, session)}`
      : `已完成：${titleOf(sessionId, session)}`
    const body = kind === 'error'
      ? clip(reasonObj?.error?.message ?? '本轮对话异常结束', 140)
      : clip(lastReplyText.get(sessionId) ?? '本轮回复已生成', 140)

    const visible = isWindowVisible()
    // 窗口可见时只出页面卡片；窗口最小化/不可见时只弹系统 Toast（避免同屏重复）。
    if (visible) {
      addNotification({
        sessionId,
        title,
        body,
        level: kind === 'error' ? 'error' : 'success',
        timeoutSec: cfg.turnEndTimeoutSec > 0 ? cfg.turnEndTimeoutSec : 0,
        source: '会话完成',
      })
      recordTurnEnd({ sessionId, kind, title, body, visible, toastFired: false, skipped: 'window-visible-card-only' })
      return
    }

    // 注意：同一会话发完成通知前，先撤掉可能还挂着的等待横幅（用户已恢复/提问已答完）。
    clearWaitsForSession(sessionId, '会话已完成回合')
    showToast({
      title,
      body,
      sound: cfg.turnEndSound,
      timeoutSec: cfg.turnEndTimeoutSec,
      sticky: false,
      tag: tagOf('d'),
      focusSessionId: sessionId,
    })
    diag(`turn/end 静默期后窗口仍不可见，发系统 Toast session=${sessionId} kind=${kind}`)
    recordTurnEnd({ sessionId, kind, title, body, visible, toastFired: true, skipped: '' })
  }

  ctx.on('session/event', (session, event) => {
    const sessionId = String(session?.id ?? '')
    if (!sessionId) return

    // 新一轮开始：取消上一轮挂起的静默计时器，说明工作还在连续进行，不提醒。
    if (event?.type === 'turn/start') {
      const timer = pendingTurnTimers.get(sessionId)
      if (timer) {
        clearTimeout(timer)
        pendingTurnTimers.delete(sessionId)
        recordTurnEnd({ sessionId, kind: 'turn/start', skipped: 'continued-next-turn' })
      }
      return
    }

    if (event?.type !== 'turn/end') return
    const kind = event?.data?.reason?.kind ?? ''
    const subagent = isSubagentSession(session)
    if (!cfg.notifyOnTurnEnd) {
      recordTurnEnd({ sessionId, kind, subagent, skipped: 'disabled' })
      return
    }
    if (kind !== 'completed' && kind !== 'error') {
      recordTurnEnd({ sessionId, kind, subagent, skipped: 'reason' })
      return
    }
    if (kind === 'error' && !cfg.notifyErrorTurn) {
      recordTurnEnd({ sessionId, kind, subagent, skipped: 'error-disabled' })
      return
    }
    if (subagent && !cfg.notifySubagentTurnEnd) {
      recordTurnEnd({ sessionId, kind, subagent, skipped: 'subagent' })
      return
    }

    // 出错结束若主会话不再自动续跑也应尽快提醒，但同样走短暂静默期以合并连续续跑。
    const prevTimer = pendingTurnTimers.get(sessionId)
    if (prevTimer) clearTimeout(prevTimer)
    const quietMs = kind === 'error' ? Math.min(cfg.turnSettleQuietMs, 1000) : cfg.turnSettleQuietMs
    const timer = setTimeout(() => {
      pendingTurnTimers.delete(sessionId)
      settleTurnNotification(session, kind, event?.data?.reason)
    }, quietMs)
    timer.unref?.()
    pendingTurnTimers.set(sessionId, timer)
  }, { global: true })

  ctx.effect(() => () => {
    for (const timer of pendingTurnTimers.values()) clearTimeout(timer)
    pendingTurnTimers.clear()
    lastReplyText.clear()
  }, 'dsh-notify: pending turn timers')
  // ---- 供 Client 半边轮询的只读端点 ----
  // DSH 0.2.2-rc.2 起 webServer.register 的 auth 默认 'required'。浏览器同源
  // 轮询自带 Cookie，state/diag/dismiss 保持默认；脚本推送没有 Cookie，
  // 由 push 路由显式声明 anonymous 并以 loopbackOnly 限制本机来源。
  ctx.inject(['webServer'], (scope) => {
    const { webServer } = scope
    toastFallbackUrl = fallbackLaunchUrl(webServer)
    currentWebPort = Number(webServer.port) || 0
    registerProtocolIfNeeded(diag)
    scope.effect(() => webServer.register({
      kind: 'exact',
      path: '/dsh-notify/open',
      auth: 'anonymous',
      handler: (req, res) => {
        if (!loopbackOnly(req)) {
          res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ ok: false }))
          return
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const t = url.searchParams.get('t') ?? ''
        const item = clickCallbacks.get(t)
        clickCallbacks.delete(t)
        const targetSession = item && item.expiresAt > Date.now() ? item.sessionId : ''
        if (targetSession) queueNavigation(targetSession)
        diag(`Toast 点击回调 token=${t} targetSession=${targetSession}`)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({
          ok: true,
          sessionId: targetSession,
          platform: isDesktopProfile() ? 'desktop' : 'web',
        }))
      },
    }), 'dsh-notify: open callback endpoint')
    scope.effect(() => webServer.register({
      kind: 'exact',
      path: '/dsh-notify/state',
      async handler(req, res) {
        let query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
        if (req.method === 'POST') {
          try {
            const body = await readJsonBody(req, 8192)
            query = new URLSearchParams()
            for (const k of ['session', 'visible', 'cid', 'current']) {
              if (body[k] !== undefined && body[k] !== null) query.set(k, String(body[k]))
            }
          } catch { /* 空 body 忽略 */ }
        }
        const sessionId = query.get('session') ?? ''
        recordVisibilityFromParams((k) => query.get(k))
        const currentParam = query.get('current')
        if (currentParam !== null) {
          const cid = query.get('cid') || '_default'
          clientCurrentSession.set(cid, { sessionId: currentParam, at: Date.now() })
        }

        // 本会话的通知排前面；其他会话的通知也一并给出，但带上来源标题，
        // 让「在后台会话跑完的任务」也能在当前窗口看到，同时说得清来自哪里。
        const own = sessionId ? prune(bySession.get(sessionId) ?? []) : []
        const others = []
        if (sessionId) {
          for (const [sid, list] of bySession) {
            if (sid === sessionId) continue
            for (const item of prune(list)) {
              if (Date.now() - item.createdAt >= MAX_AGE_MS) continue
              others.push({ ...item, fromSession: titleOf(sid), foreign: true })
            }
          }
          others.sort((a, b) => a.createdAt - b.createdAt)
        }
        const items = [...own.map((item) => ({ ...item, foreign: false })), ...others]
          .slice(-MAX_NOTIFICATIONS)

        // 下发跳转指令：在 5 秒有效期内每次轮询都带上，客户端切到该会话后上报 current 一致即自动停止下发，
        // 避免窗口最小化/刚恢复时第一次请求被节流导致单次指令丢失。
        let navSession = ''
        const nowMs = Date.now()
        for (const [token, nav] of pendingNavigations) {
          if (nowMs > nav.expiresAt) { pendingNavigations.delete(token); continue }
          // 如果发起请求的客户端当前已经在看目标会话，则这条导航已完成
          const cidKey = query.get('cid') || '_default'
          const reportedCurrent = clientCurrentSession.get(cidKey)?.sessionId || ''
          if (reportedCurrent && reportedCurrent === nav.sessionId) { pendingNavigations.delete(token); continue }
          navSession = nav.sessionId
          break
        }
        try {
          const payload = {
            v: 1,
            generatedAt: Date.now(),
            pollMs: 1000,
            navSession,
            bottomOffset: cfg.bottomOffset,
            rightOffset: cfg.rightOffset,
            maxVisible: cfg.maxVisible,
            items,
          }
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(JSON.stringify(payload))
        } catch (err) {
          diag(`[state 500] ${String(err?.stack ?? err)}`)
          res.writeHead(500).end()
        }
      },
    }), 'dsh-notify: state endpoint')

    // 本机只读诊断：查看窗口焦点上报与最近的 turn/end 提醒判定（不含通知正文之外的隐私外发）。
    scope.effect(() => webServer.register({
      kind: 'exact',
      path: '/dsh-notify/health',
      auth: 'anonymous',
      handler: (req, res) => {
        if (!loopbackOnly(req)) {
          res.writeHead(403).end()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({
          ok: true,
          config: cfg,
          focus: {
            clients: Object.fromEntries(clientVisibility),
            isWindowVisible: isWindowVisible(),
            nativeCheckerActive: Boolean(getNativeWindowChecker()),
            nativeWinError,
            pendingTurnSessions: [...pendingTurnTimers.keys()],
            currentViewedSessions: [...currentViewedSessions()],
          },

          recentTurnEnds,
          recentWaitEvents,
          lastClientNavLog,
        }))
      },
    }), 'dsh-notify: health endpoint')

    // 浏览器侧诊断上报：只写日志，不改任何状态。用于定位浮层不渲染的原因。
    scope.effect(() => webServer.register({
      kind: 'exact',
      path: '/dsh-notify/diag',
      async handler(req, res) {
        if (!loopbackOnly(req)) {
          res.writeHead(403).end()
          return
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { Allow: 'POST' }).end()
          return
        }
        let body = {}
        try { body = await readJsonBody(req) } catch { body = {} }
        const msg = String(body?.message ?? '')
        if (msg.includes('nav:') || msg.includes('openSession')) lastClientNavLog = `${new Date().toISOString()} ${msg}`
        diag(`[client] ${msg}`)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true }))
      },
    }), 'dsh-notify: diag endpoint')

    // 供脚本、定时任务等非 agent 路径使用：本机回环 POST 即可推一条通知。
    // 与 dsh_notify 工具共用同一个 addNotification，行为完全一致。
    scope.effect(() => webServer.register({
      kind: 'exact',
      path: '/dsh-notify/push',
      auth: 'anonymous',
      async handler(req, res) {
        if (!loopbackOnly(req)) {
          res.writeHead(403).end()
          return
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { Allow: 'POST' }).end()
          return
        }
        let body = {}
        try { body = await readJsonBody(req) } catch { body = {} }
        const sessionId = String(body?.session ?? '').trim()
        if (!sessionId) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'session is required' }))
          return
        }
        const entry = addNotification({
          sessionId,
          title: body?.title,
          body: body?.body,
          level: body?.level,
          timeoutSec: body?.timeout,
          source: body?.source,
        })
        diag(`push 已入桶 session=${sessionId} id=${entry.id} title=${entry.title}`)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: true, id: entry.id }))
      },
    }), 'dsh-notify: push endpoint')

    // 用户点关闭或到期消失时，从宿主侧一并移除，浏览器刷新后不会复活旧通知。
    scope.effect(() => webServer.register({
      kind: 'exact',
      path: '/dsh-notify/dismiss',
      async handler(req, res) {
        if (!loopbackOnly(req)) {
          res.writeHead(403).end()
          return
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { Allow: 'POST' }).end()
          return
        }
        let payload = {}
        try { payload = await readJsonBody(req) } catch { payload = {} }
        const sessionId = String(payload?.session ?? '')
        const id = String(payload?.id ?? '')
        const list = bySession.get(sessionId) ?? []
        const next = list.filter((item) => item.id !== id)
        bySession.set(sessionId, next)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: true, removed: list.length - next.length }))
      },
    }), 'dsh-notify: dismiss endpoint')
  })
}

export const name = 'dsh-notify'

/**
 * 模块级依赖声明：宿主读到它才会等这些服务就绪后再调用 apply。
 * 少了这一行，`ctx.inject(['tools'])` 的回调不会触发（apply 仍会执行，
 * 所以路由正常、工具却一直不进表）——dsh-meme 与 dsh-attention 都声明了它。
 */
export const inject = ['tools', 'webServer', 'sessionTitle']

