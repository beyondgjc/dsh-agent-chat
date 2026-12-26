/**
 * dsh-agent-chat 浏览器半侧外壳。
 *
 * 复用策略（用户定案）：不重写 UI，直接把本机 workbench 的完整界面经宿主代理嵌进来——
 * 确认页档位、恢复门、预算追加、决策编辑器…与 workbench 100% 对齐，更新自动跟进。
 * 代理通道见 src/host/route.ts（/wb 复用分支 + /shell 容器页）。
 *
 * 容器（简化定案）：插件只嵌一个 iframe，指向插件自持的 /shell tab 容器页；
 * 容器页内部再挂两个常驻 iframe（群聊 | 讨论），tab 切换与记忆都在容器页里。
 * 面板卸载时用 moveBefore 原子移入隐藏停靠区，保留内层两页的草稿和滚动。
 * 不支持原子移动的宿主下次打开时重建，不在后台重复加载。
 * 'agentChatNavigation' 服务经 postMessage 驱动容器页切 tab（同源校验在容器页侧）。
 * （设置页分区已按用户决定移除——侧栏入口即唯一入口。）
 * 编译产物 lib/client.js 是 iife 经典脚本；react 经工厂 require 取得。
 */
;(function () {
  type Tab = 'groups' | 'disc'
  type Picker = (startDir?: string) => Promise<string | null>
  type Host = HTMLDivElement & { moveBefore?: (node: Node, child: Node | null) => void }
  interface ClientContext {
    layout: { selectPanel(id: string): void }
    slots: {
      inject(slot: string, register: () => () => void): () => void
      register(options: { name: string; key?: string; id?: string; label?: string; order?: number },
        component: import('react').ComponentType<{ size?: number }>): () => void
    }
    effect(setup: () => () => void, label: string): void
    provide(name: string, api: { openBoard(): void; openDiscussions(): void }): void
  }
  const browser = window as Window & {
    __ModuleLoader__?: { load(plugin: { id: string; factory: typeof factory }): void }
    __DSH_DIRECTORY_PICKER__?: { pick: Picker }
    __AGENT_CHAT_PICK__?: Picker
  }
  const loader = browser.__ModuleLoader__
  if (!loader) return

  /* 原生目录对话框二传手：DSH 的 preload 桥 __DSH_DIRECTORY_PICKER__ 只注入顶层主帧，
     主进程也只接受 mainFrame 发起的 invoke（apps/desktop/src/directory-picker.ts 硬门，
     subframes cannot open dialogs），内层 workbench 页（iframe）够不着。宿主半侧又
     跑在 ELECTRON_RUN_AS_NODE 子进程里（process.type 永非 'browser'），HTTP 代弹
     （/api/fs/native-pick）在 DSH 形态必回 null。本 client 恰好跑在顶层主帧——
     代为调用并挂到 window，内页同源直调。约定：无桥（非桌面形态）reject → 页面走
     HTTP 兜底；resolve null = 用户取消（页面不回退网页选择器）。 */
  function pickDirectory(startDir?: string): Promise<string | null> {
    void startDir // 主进程 directoryPick IPC 不收起始目录（DSH 未开放参数），形参仅对齐页面签名
    const bridge = browser.__DSH_DIRECTORY_PICKER__
    if (!bridge?.pick) return Promise.reject(new Error('no-bridge'))
    return bridge.pick()
  }

  function factory(require: (id: string) => typeof import('react')) {
    const React = require('react')
    const h = React.createElement

    const name = 'dsh-agent-chat'
    const inject = ['slots', 'layout']
    const PANEL_ID = 'dsh-agent-chat'
    const SHELL = '/dsh-agent-chat-598/shell'

    /** 左侧导航图标（ownerProps: { size, active }） */
    function PanelIcon({ size = 18 }: { size?: number }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M4 6.5C4 4.6 5.6 3 7.5 3h9C18.4 3 20 4.6 20 6.5v8c0 1.9-1.6 3.5-3.5 3.5H10l-5 5v-5.2C4.4 17.2 4 15.8 4 14.5z' }),
        h('circle', { cx: 9, cy: 10.5, r: 0.6, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 12.5, cy: 10.5, r: 0.6, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 16, cy: 10.5, r: 0.6, fill: 'currentColor', stroke: 'none' }),
      )
    }

    function apply(ctx: ClientContext): void {
      let frame: HTMLIFrameElement | null = null
      let parking: Host | null = null
      let ready = false
      let disposed = false
      let pendingTab: Tab | null = null

      function flushNavigation(): void {
        if (!pendingTab || !ready || !frame?.contentWindow || frame.parentNode === parking) return
        try {
          frame.contentWindow.postMessage({ type: 'agent-chat-tab', tab: pendingTab }, location.origin)
          pendingTab = null
        } catch (error) {
          console.error('[dsh-agent-chat] 切换页面失败', error)
        }
      }

      function navigate(tab: Tab): void {
        if (disposed) return
        pendingTab = tab
        try {
          ctx.layout.selectPanel(PANEL_ID)
          flushNavigation()
        } catch (error) {
          pendingTab = null
          console.error('[dsh-agent-chat] 打开面板失败', error)
        }
      }

      function dropFrame(): void {
        if (frame) {
          frame.onload = null
          frame.remove()
          frame = null
        }
        ready = false
      }

      function moveTo(host: Host): boolean {
        if (!frame?.isConnected || !host.isConnected || !host.moveBefore) return false
        try {
          host.moveBefore(frame, null)
          return true
        } catch {
          return false
        }
      }

      // main 是根级单一面板。ref 在本次 apply 内固定，普通重渲染不会触发卸载。
      function claimHost(host: Host | null): void {
        if (disposed || frame?.parentNode === host) return
        if (!host) {
          if (!frame || frame.parentNode === parking) return
          if (!parking && frame.isConnected && 'moveBefore' in document.body) {
            parking = document.createElement('div')
            parking.hidden = true
            document.body.appendChild(parking)
          }
          if (!parking || !moveTo(parking)) dropFrame()
          return
        }
        if (frame && moveTo(host)) {
          flushNavigation()
          return
        }
        dropFrame()
        const next = document.createElement('iframe')
        next.src = SHELL
        next.title = 'Agent Chat'
        next.style.cssText = 'flex:1;width:100%;border:none;min-width:0;min-height:0;background:transparent'
        next.onload = () => {
          if (next !== frame) return
          ready = true
          flushNavigation()
        }
        frame = next
        host.appendChild(next)
      }

      function SuperAgentApp() {
        return h('div', {
          ref: claimHost,
          style: { display: 'flex', width: '100%', height: '100%', minWidth: 0, minHeight: 0 },
        })
      }

      ctx.effect(() => {
        const pick: Picker = (startDir) => pickDirectory(startDir)
        browser.__AGENT_CHAT_PICK__ = pick
        return () => {
          disposed = true
          pendingTab = null
          dropFrame()
          parking?.remove()
          parking = null
          if (browser.__AGENT_CHAT_PICK__ === pick) delete browser.__AGENT_CHAT_PICK__
        }
      }, 'dsh-agent-chat: panel lifetime')
      ctx.slots.inject('main', () => ctx.slots.register(
        { name: 'main', key: PANEL_ID, label: 'Agent Chat' }, SuperAgentApp,
      ))
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
        { name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: 'Agent Chat' }, PanelIcon,
      ))
      ctx.provide('agentChatNavigation', {
        openBoard: () => navigate('groups'),
        openDiscussions: () => navigate('disc'),
      })
    }

    return { name, inject, apply }
  }

  loader.load({ id: 'dsh-agent-chat', factory })
})()
