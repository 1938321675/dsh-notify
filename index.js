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
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** 单条通知的存留上限。常驻卡片（timeout<=0）不受此限，由用户点关闭移除。 */
const MAX_NOTIFICATIONS = 50
/** 通知在内存里最多保留多久，超过即淘汰，避免长时间运行的宿主无界增长。 */
const MAX_AGE_MS = 24 * 60 * 60 * 1000

const DEFAULT_CONFIG = {
  /** 距离窗口底部的偏移；DSH 底部有输入框，96px 是 task-progress 验证过的值。 */
  bottomOffset: 96,
  /** 距离窗口右侧的偏移。 */
  rightOffset: 20,
  /** 未指定 timeout 时的默认停留秒数；0 表示常驻到手动关闭。 */
  defaultTimeoutSec: 0,
  /** 最多同时显示几张卡片，超出后挤掉最旧的。 */
  maxVisible: 5,
}

const LEVELS = new Set(['info', 'success', 'warn', 'error'])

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
  const cfg = {
    bottomOffset: num(config.bottomOffset, DEFAULT_CONFIG.bottomOffset, 0, 400),
    rightOffset: num(config.rightOffset, DEFAULT_CONFIG.rightOffset, 0, 400),
    defaultTimeoutSec: num(config.defaultTimeoutSec, DEFAULT_CONFIG.defaultTimeoutSec, 0, 3600),
    maxVisible: num(config.maxVisible, DEFAULT_CONFIG.maxVisible, 1, 20),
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
  const titleOf = (sessionId) => {
    if (titleCache.has(sessionId)) return titleCache.get(sessionId)
    let title = ''
    try {
      const agent = ctx.get?.('sessions')?.get?.(sessionId)
      const session = agent?.session ?? agent
      title = String(
        sessionTitle?.get?.(session)?.title
        ?? session?.header?.title
        ?? agent?.title
        ?? '',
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

  // ---- 供 Client 半边轮询的只读端点 ----
  // DSH 0.2.2-rc.2 起 webServer.register 的 auth 默认 'required'。浏览器同源
  // 轮询自带 Cookie，state/diag/dismiss 保持默认；脚本推送没有 Cookie，
  // 由 push 路由显式声明 anonymous 并以 loopbackOnly 限制本机来源。
  ctx.inject(['webServer'], (scope) => {
    const { webServer } = scope
    scope.effect(() => webServer.register({
      kind: 'exact',
      path: '/dsh-notify/state',
      handler: (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const sessionId = url.searchParams.get('session') ?? ''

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

        const payload = {
          v: 1,
          generatedAt: Date.now(),
          pollMs: 1000,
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
      },
    }), 'dsh-notify: state endpoint')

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
        diag(`[client] ${String(body?.message ?? '')}`)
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
