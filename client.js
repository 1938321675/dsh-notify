/**
 * dsh-notify — 自用消息通知插件（Client 半边）。
 *
 * 在 DSH 页面右下角渲染通知卡片。数据从宿主侧 `/dsh-notify/state` 轮询。
 *
 * 为什么用纯 DOM 而不是 React：本插件只需要一个固定定位的容器，用原生
 * `document.createElement` 挂到 body 上就够。少一层 React 版本耦合，
 * 宿主升级 React 时不会连带失效；dsh-meme 的 client 半边也是这个路子。
 *
 * 坐标：容器 `position: fixed`，参照系是浏览器视口，所以它永远贴在
 * **DSH 窗口的右下角**，窗口缩放、拖动都跟随。这和系统 Toast（屏幕右下角）
 * 是两件事——后者在窗口化时位置全错。
 */
window.__ModuleLoader__.load({
  id: 'dsh-notify',
  // 形态与 dsh-meme 一致：外层 IIFE 先算一次常量，并**返回一个接收 require 的函数**。
  // factory 本身必须是函数，宿主才会在插件集合装配时调用它并挂上 apply；
  // 直接把对象交给 factory，factory 执行完就停住，apply 永不调用。
  factory: (() => {
    const STYLE_ID = 'dsh-notify-style'
    const ROOT_ID = 'dsh-notify-root'
    /** 轮询间隔；宿主返回的 pollMs 会覆盖它。 */
    const DEFAULT_POLL_MS = 1000

    // 最早期的探针：factory 一执行就上报，用来区分「bundle 没被加载」和
    // 「加载了但 apply 没被调用」。
    const earlyDiag = (message) => {
      try {
        const base = (() => {
          try {
            const src = document.currentScript && document.currentScript.src
            if (src) {
              const m = /^(.*?)\/plugins\//.exec(new URL(src, document.baseURI).pathname)
              if (m) return m[1].replace(/\/+$/, '')
            }
          } catch { /* ignore */ }
          return ''
        })()
        fetch((base || '') + '/dsh-notify/diag', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: String(message).slice(0, 300) }),
          keepalive: true,
        }).catch(() => {})
      } catch { /* 探针失败不影响加载 */ }
    }
    earlyDiag('factory 开始执行')
    const CSS = `
.dshn-root {
  position: fixed;
  right: 20px;
  bottom: 96px;
  z-index: 900;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 10px;
  pointer-events: none;
  font: inherit;
}
.dshn-card {
  pointer-events: auto;
  width: 340px;
  max-width: calc(100vw - 40px);
  box-sizing: border-box;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2-darkmode-thin, rgba(128, 128, 128, 0.3));
  background: var(--dsw-specific-input-major, rgba(28, 28, 32, 0.92));
  box-shadow: var(--dsw-shadow-lv3, 0 6px 20px rgba(0, 0, 0, 0.28));
  color: var(--dsw-alias-label-primary, #e8e8ea);
  animation: dshn-in 180ms ease-out;
}
@keyframes dshn-in {
  from { opacity: 0; transform: translateY(6px); }
  to   { opacity: 1; transform: translateY(0); }
}
@media (prefers-reduced-motion: reduce) {
  .dshn-card { animation: none; }
}
.dshn-head {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 4px;
}
.dshn-dot {
  flex: none;
  width: 8px;
  height: 8px;
  margin-top: 6px;
  border-radius: 50%;
  background: #4a9eff;
}
.dshn-card[data-level="success"] .dshn-dot { background: #3ecf8e; }
.dshn-card[data-level="warn"]    .dshn-dot { background: #f5a524; }
.dshn-card[data-level="error"]   .dshn-dot { background: #f31260; }
.dshn-card.dshn-clickable { cursor: pointer; transition: border-color 120ms ease, transform 120ms ease; }
.dshn-card.dshn-clickable:hover { border-color: var(--dsw-alias-brand, #4a9eff); }
.dshn-card.dshn-clickable .dshn-meta-cta { opacity: 0.85; color: #4a9eff; }
.dshn-title {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
  word-break: break-word;
}
.dshn-close {
  flex: none;
  width: 20px;
  height: 20px;
  margin: -4px -6px 0 0;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  opacity: 0.55;
  cursor: pointer;
  font-size: 15px;
  line-height: 20px;
}
.dshn-close:hover { opacity: 1; background: rgba(128, 128, 128, 0.18); }
.dshn-body {
  margin-left: 16px;
  font-size: 12px;
  line-height: 1.6;
  opacity: 0.85;
  word-break: break-word;
}
.dshn-meta {
  margin: 6px 0 0 16px;
  font-size: 11px;
  opacity: 0.5;
}
`

    /** 站内根路径补应用前缀，兼容反代挂在子路径下的部署。 */
    const detectAppBase = () => {
      try {
        const src = document.currentScript && document.currentScript.src
        if (src) {
          const m = /^(.*?)\/plugins\//.exec(new URL(src, document.baseURI).pathname)
          if (m) return m[1].replace(/\/+$/, '')
        }
        for (const el of document.querySelectorAll('script[src]')) {
          const m = /^(.*?)\/plugins\//.exec(new URL(el.src, document.baseURI).pathname)
          if (m) return m[1].replace(/\/+$/, '')
        }
      } catch { /* 非浏览器上下文 */ }
      return ''
    }

    // factory 的返回值必须是一个函数：宿主在装配插件集合时调用它，
    // 从这里交出去的 exports 才带得上 apply 生命周期。
    return (require) => {
      const module = { exports: {} }
      const exports = module.exports

      function apply(ctx) {
        earlyDiag('apply 被调用')
        // 与 dsh-attention 一致：直接使用同源相对根路径，避免误拼子路径前缀导致请求落到静态资源服务器（400）。
        const APP_BASE = ''
        const absPath = (p) => p

      /** 诊断上报：把浏览器侧的判断结果写到宿主日志，定位浮层不显示的原因。 */
      const report = (message) => {
        try {
          fetch(absPath('/dsh-notify/diag'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ message: String(message).slice(0, 300) }),
            keepalive: true,
          }).catch(() => {})
        } catch { /* 诊断失败不影响主流程 */ }
      }

      /** 当前正在主视图查看的会话 id：采用官方 dsh-client-ui-workspace 的 currentRowSessionId（retainedBy.mainView）口径。 */
      const currentSessionId = () => {
        try {
          const sessions = ctx.sessions ?? ctx.get?.('sessions')
          const list = sessions?.list?.getSnapshot?.()
          if (list?.byId) {
            let row = Object.values(list.byId).find((r) => (r?.retainedBy?.mainView ?? 0) > 0)
            const seen = new Set()
            while (row && (row.origin === 'subagent' || row.origin === 'side') && row.parentId !== undefined && !seen.has(row.id)) {
              seen.add(row.id)
              const parent = list.byId[row.parentId]
              if (!parent) break
              row = parent
            }
            if (row?.id) return row.id
          }
          return list?.current || ''
        } catch {
          return ''
        }
      }

      let root = null
      let styleEl = null
      let timer = null
      /** id -> { el, timer }，避免同一通知重复渲染。 */
      const rendered = new Map()
      let dismissed = new Set()
      let lastPollMs = DEFAULT_POLL_MS
      /** 当前页面实例唯一 id，防止多个窗口/标签页互相覆盖可见状态。 */
      const CLIENT_ID = (crypto?.randomUUID?.() || Math.random().toString(36).slice(2))
      /**
       * 窗口是否可见（未最小化、未隐藏）。
       * 注意：刻意不看 document.hasFocus()——窗口在屏幕上开着但焦点在别的软件时，
       * 页面右下角浮层照样能看到，不该再额外弹系统 Toast。
       */
      let windowVisible = typeof document.visibilityState !== 'string' || document.visibilityState !== 'hidden'
      const syncFocusState = () => {
        try {
          windowVisible = typeof document.visibilityState !== 'string' || document.visibilityState !== 'hidden'
        } catch {
          windowVisible = false
        }
      }

      const ensureStyle = () => {
        if (document.getElementById(STYLE_ID)) return
        styleEl = document.createElement('style')
        styleEl.id = STYLE_ID
        styleEl.textContent = CSS
        document.head.appendChild(styleEl)
      }

      const ensureRoot = () => {
        if (root && document.body.contains(root)) return root
        root = document.createElement('div')
        root.id = ROOT_ID
        root.className = 'dshn-root'
        document.body.appendChild(root)
        return root
      }

      const dismiss = (id, el, ownerSession) => {
        dismissed.add(id)
        el?.remove()
        rendered.delete(id)
        // 跨会话的通知要删在它自己的会话桶里，否则删不掉。
        const session = ownerSession || currentSessionId()
        if (!session) return
        // 只做宿主侧清理的尽力而为；失败不影响界面已经移除。
        try {
          fetch(absPath('/dsh-notify/dismiss'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ session, id }),
            keepalive: true,
          }).catch(() => {})
        } catch { /* 忽略 */ }
      }

      const renderCard = (item) => {
        const container = ensureRoot()
        const level = ['info', 'success', 'warn', 'error'].includes(item.level) ? item.level : 'info'

        const card = document.createElement('div')
        card.className = 'dshn-card'
        card.dataset.level = level
        card.setAttribute('role', 'status')

        // 点击卡片主体：切换到对应会话并关闭这张卡片（右上角 × 只关闭、不跳转）。
        const canJump = Boolean(item.sessionId)
        if (canJump) {
          card.classList.add('dshn-clickable')
          card.style.cursor = 'pointer'
          card.title = item.foreign ? '点击切换到该会话' : '点击定位到对应会话'
          card.addEventListener('click', (ev) => {
            if (ev?.target?.closest?.('.dshn-close')) return
            const targetSession = item.sessionId
            dismiss(item.id, card, item.sessionId)
            openTargetSession(targetSession)
          })
        }

        const head = document.createElement('div')
        head.className = 'dshn-head'

        const dot = document.createElement('span')
        dot.className = 'dshn-dot'

        const title = document.createElement('div')
        title.className = 'dshn-title'
        // 一律用 textContent：通知正文来自模型输出，绝不拼进 innerHTML。
        title.textContent = item.title

        const close = document.createElement('button')
        close.className = 'dshn-close'
        close.type = 'button'
        close.title = '关闭'
        close.setAttribute('aria-label', '关闭通知')
        close.textContent = '×'
        close.addEventListener('click', () => dismiss(item.id, card, item.sessionId))

        head.append(dot, title, close)
        card.appendChild(head)

        if (item.body) {
          const body = document.createElement('div')
          body.className = 'dshn-body'
          body.textContent = item.body
          card.appendChild(body)
        }

        // 来自其他会话的通知标出来源，并明确提示点击可前往。
        if (item.foreign && item.fromSession) {
          const meta = document.createElement('div')
          meta.className = 'dshn-meta'
          meta.textContent = `来自会话：${item.fromSession}`
          if (canJump) {
            const cta = document.createElement('span')
            cta.className = 'dshn-meta-cta'
            cta.textContent = '  → 点击前往'
            meta.appendChild(cta)
          }
          card.appendChild(meta)
        }
        if (item.source) {
          const meta = document.createElement('div')
          meta.className = 'dshn-meta'
          meta.textContent = item.source
          card.appendChild(meta)
        }

        // 常驻卡在前，自动消失的排后面；同一时刻最多 maxVisible 张。
        container.appendChild(card)

        const timer = item.timeoutSec > 0
          ? setTimeout(() => dismiss(item.id, card, item.sessionId), item.timeoutSec * 1000)
          : null
        rendered.set(item.id, { el: card, timer })
      }

      const trim = (max) => {
        const container = ensureRoot()
        while (container.children.length > max) {
          const oldest = container.firstElementChild
          if (!oldest) break
          oldest.remove()
        }
      }

      let lastNavRequested = ''
      let lastNavAt = 0
      const openTargetSession = (sessionId) => {
        if (!sessionId) return
        const now = Date.now()
        // 同一条导航指令 1.5 秒内不重复调用，防止抖动
        if (sessionId === lastNavRequested && now - lastNavAt < 1500) return
        lastNavRequested = sessionId
        lastNavAt = now
        try {
          const uiWorkspace = ctx.uiWorkspace ?? ctx.get?.('uiWorkspace')
          report(`执行跳转 uiWorkspace=${typeof uiWorkspace} openSession=${typeof uiWorkspace?.openSession} target=${sessionId}`)
          if (typeof uiWorkspace?.openSession === 'function') {
            uiWorkspace.openSession(sessionId)
            setTimeout(() => report(`跳转后 currentSessionId=${currentSessionId()} 目标=${sessionId}`), 500)
            return
          }
          const sessions = ctx.sessions ?? ctx.get?.('sessions')
          if (typeof sessions?.open === 'function') {
            sessions.open(sessionId)
            return
          }
          report('未找到可用的 openSession 方法')
        } catch (error) {
          report(`openSession 失败: ${error?.message ?? error}`)
        }
      }

      const applyState = (state) => {
        if (!state) return
        if (typeof state.navSession === 'string' && state.navSession) {
          openTargetSession(state.navSession)
        }
        if (!Array.isArray(state.items)) return
        if (Number.isFinite(state.pollMs) && state.pollMs > 0) lastPollMs = Number(state.pollMs)
        if (Number.isFinite(state.rightOffset)) {
          ensureRoot().style.right = `${state.rightOffset}px`
        }
        if (Number.isFinite(state.bottomOffset)) {
          ensureRoot().style.bottom = `${state.bottomOffset}px`
        }
        for (const item of state.items) {
          if (!item?.id || rendered.has(item.id) || dismissed.has(item.id)) continue
          renderCard(item)
        }
        // 宿主侧已经没有的通知（被其他窗口关掉或已过期）同步移除。
        const liveIds = new Set(state.items.map((i) => i?.id).filter(Boolean))
        for (const [id, entry] of rendered) {
          if (!liveIds.has(id)) {
            if (entry.timer) clearTimeout(entry.timer)
            entry.el.remove()
            rendered.delete(id)
          }
        }
        trim(Number.isFinite(state.maxVisible) ? Math.max(1, Number(state.maxVisible)) : 5)
      }

      let stopped = false
      const poll = async () => {
        if (stopped) return
        const session = currentSessionId()
        if (!session) {
          // 没进会话时清空界面；无会话归属时仍补一次 state 请求保持可见性心跳最新，并接收跳转指令。
          syncFocusState()
          try {
            const res = await fetch(absPath(`/dsh-notify/state?session=&visible=${windowVisible ? 1 : 0}&cid=${encodeURIComponent(CLIENT_ID)}&current=`), { cache: 'no-store' })
            if (res.ok) applyState(await res.json())
          } catch { /* 忽略 */ }
          rendered.clear()
          dismissed.clear()
          if (root) root.textContent = ''
          schedule()
          return
        }
        syncFocusState()
        try {
          const query = `/dsh-notify/state?session=${encodeURIComponent(session)}&visible=${windowVisible ? 1 : 0}&cid=${encodeURIComponent(CLIENT_ID)}&current=${encodeURIComponent(session)}`
          const res = await fetch(absPath(query), {
            headers: { accept: 'application/json' },
            cache: 'no-store',
          })
          if (res.ok) {
            applyState(await res.json())
          } else {
            const txt = await res.text().catch(() => '')
            report(`state 非 200: ${res.status} url=${absPath(query)} body=${txt.slice(0, 120)}`)
          }
        } catch (e) {
          report(`state 请求失败: ${e?.message ?? e}`)
        }
        schedule()
      }

      const schedule = () => {
        if (stopped) return
        if (timer) clearTimeout(timer)
        timer = setTimeout(poll, lastPollMs)
      }

      ensureStyle()
      ensureRoot()

      // 首次挂载即开始轮询；ctx.effect 负责卸载清理，插件停用后不留残骸。
      // 通过 window.__DSH_NOTIFY_RETIRE_PREV 单例退役钩子，防止 HMR 热替换后旧实例继续轮询污染状态。
      if (typeof window.__DSH_NOTIFY_RETIRE_PREV === 'function') {
        try { window.__DSH_NOTIFY_RETIRE_PREV() } catch { /* 忽略 */ }
      }
      ctx.effect(() => {
        stopped = false
        let focusReportTimer = null
        const onFocusEvent = () => {
          syncFocusState()
          if (focusReportTimer) clearTimeout(focusReportTimer)
          // 可见性变化立即告知宿主（150ms 内合并连续事件），让恢复窗口后也能马上撤回常驻横幅。
          if (!stopped) focusReportTimer = setTimeout(() => { if (!stopped) poll() }, 150)
        }
        // 支持非桌面 Web 场景经 hash 跳入：#dshnotify=<sessionId>
        try {
          const m = /#dshnotify=([^&]+)/.exec(location.hash || '')
          if (m) {
            openTargetSession(decodeURIComponent(m[1]))
            history.replaceState(null, '', location.pathname + location.search)
          }
        } catch { /* 忽略 hash 解析异常 */ }
        syncFocusState()
        window.addEventListener('focus', onFocusEvent)
        window.addEventListener('blur', onFocusEvent)
        document.addEventListener('visibilitychange', onFocusEvent)
        poll()

        const stopInstance = () => {
          if (stopped) return
          stopped = true
          window.removeEventListener('focus', onFocusEvent)
          window.removeEventListener('blur', onFocusEvent)
          document.removeEventListener('visibilitychange', onFocusEvent)
          if (focusReportTimer) clearTimeout(focusReportTimer)
          if (timer) clearTimeout(timer)
          timer = null
        }
        window.__DSH_NOTIFY_RETIRE_PREV = stopInstance
        return () => {
          stopInstance()
          for (const entry of rendered.values()) {
            if (entry.timer) clearTimeout(entry.timer)
          }
          rendered.clear()
          root?.remove()
          root = null
          styleEl?.remove()
          styleEl = null
        }
      }, 'dsh-notify: poll loop')
    }

      exports.apply = apply
      // 声明真实依赖：uiSession / sessions 用来取当前会话，uiWorkspace 用于点击通知后切到指定会话。
      exports.inject = ['uiSession', 'sessions', 'uiWorkspace']
      exports.__test = { detectAppBase }
      earlyDiag(`factory 函数执行完成，导出键=${Object.keys(exports).join('|')}`)
      return module.exports
    }
  })(),
})
