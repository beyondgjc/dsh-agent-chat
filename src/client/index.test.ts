import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import React from 'react'
import ts from 'typescript'

// 直接运行客户端经典脚本和 React 18 createElement。DOM 替身区分首次插入和原子移动。
const source = ts.transpileModule(readFileSync(new URL('./index.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
}).outputText
const origin = 'http://127.0.0.1:5187'
type Navigation = { openBoard(): void; openDiscussions(): void }
type Panel = () => { ref(host: ElementStub | null): void }
type Plugin = { inject: string[]; apply(ctx: unknown): void }

class ElementStub {
  parentNode: ElementStub | null = null
  children = new Set<ElementStub>()
  isConnected = false
  hidden = false
  style = {}
  src = ''
  onload: (() => void) | null = null
  posts: string[] = []
  inserts = 0
  moves = 0
  contentWindow = {
    postMessage: (data: { type: string; tab: string }, target: string) => {
      assert.equal(target, origin)
      assert.equal(data.type, 'agent-chat-tab')
      this.posts.push(data.tab)
    },
  }
  declare moveBefore?: (node: ElementStub, before: null) => void

  constructor(mode: 'atomic' | 'legacy' | 'reject') {
    if (mode === 'legacy') return
    this.moveBefore = (node, before) => {
      assert.equal(before, null)
      assert.ok(node.isConnected && this.isConnected)
      if (mode === 'reject') throw new Error('HierarchyRequestError')
      node.moves++
      this.attach(node)
    }
  }

  attach(node: ElementStub) {
    node.parentNode?.children.delete(node)
    node.parentNode = this
    this.children.add(node)
    node.isConnected = this.isConnected
  }
  appendChild(node: ElementStub) {
    node.inserts++
    this.attach(node)
  }
  remove() {
    this.parentNode?.children.delete(this)
    this.parentNode = null
    this.isConnected = false
  }
}

function harness(mode: 'atomic' | 'legacy' | 'reject' = 'atomic') {
  const body = new ElementStub(mode)
  body.isConnected = true
  const frames: ElementStub[] = []
  const selections: string[] = []
  const errors: unknown[] = []
  const disposers: Array<() => void> = []
  const components = new Map<string, Panel>()
  let navigation!: Navigation
  let plugin!: Plugin
  const window = {
    __DSH_DIRECTORY_PICKER__: undefined as undefined | { pick(): Promise<string | null> },
    __AGENT_CHAT_PICK__: undefined as undefined | ((startDir?: string) => Promise<string | null>),
    __ModuleLoader__: {
      load({ id, factory }: { id: string; factory(require: (id: string) => typeof React): Plugin }) {
        assert.equal(id, 'dsh-agent-chat')
        plugin = factory((dependency) => {
          assert.equal(dependency, 'react')
          return React
        })
      },
    },
  }
  const document = {
    body,
    createElement(tag: string) {
      const el = new ElementStub(mode)
      if (tag === 'iframe') frames.push(el)
      return el
    },
  }
  runInNewContext(source, { window, document, location: { origin }, console: { error: (e: unknown) => errors.push(e) } })
  assert.deepEqual([...plugin.inject], ['slots', 'layout'])
  const layout = { selectPanel(id: string) { selections.push(id) } }
  plugin.apply({
    layout,
    effect(setup: () => () => void) { disposers.push(setup()) },
    slots: {
      inject(_slot: string, register: () => () => void) { disposers.push(register()) },
      register(options: { name: string; key?: string; id?: string }, component: Panel) {
        assert.equal(options.key ?? options.id, 'dsh-agent-chat')
        components.set(options.name, component)
        return () => { components.delete(options.name) }
      },
    },
    provide(name: string, api: Navigation) {
      assert.equal(name, 'agentChatNavigation')
      navigation = api
    },
  })
  assert.ok(components.has('sidebar.panellist'))
  const render = components.get('main')!
  const mount = () => {
    const host = new ElementStub(mode)
    host.isConnected = true
    render().ref(host)
    return host
  }
  const dispose = () => { for (const fn of disposers.splice(0).reverse()) fn() }
  return { body, frames, navigation, render, mount, dispose, selections, window, layout, errors }
}

test('先导航再挂载，只在 shell 就绪后投递最新页面，重新渲染不重建', () => {
  const h = harness()
  h.navigation.openBoard()
  h.navigation.openDiscussions()
  assert.deepEqual(h.selections, ['dsh-agent-chat', 'dsh-agent-chat'])
  const host = h.mount()
  const frame = h.frames[0]
  assert.equal(frame.src, '/dsh-agent-chat-598/shell')
  assert.equal(frame.parentNode, host)
  assert.equal(h.render().ref, h.render().ref)
  h.render().ref(host)
  assert.equal(frame.inserts, 1)
  assert.deepEqual(frame.posts, [])
  frame.onload!()
  frame.onload!()
  h.navigation.openBoard()
  assert.deepEqual(frame.posts, ['disc', 'groups'])
  assert.deepEqual(h.errors, [])
  h.dispose()
})

test('隐藏与重新挂载用 moveBefore，停靠期间不投递导航，卸载插件清掉整棵树', () => {
  const h = harness()
  h.mount()
  const frame = h.frames[0]
  h.render().ref(null)
  assert.ok(frame.parentNode?.hidden)
  frame.onload!()
  h.navigation.openDiscussions()
  assert.deepEqual(frame.posts, [])
  const host = h.mount()
  assert.equal(frame.parentNode, host)
  assert.deepEqual(frame.posts, ['disc'])
  assert.equal(frame.inserts, 1)
  assert.equal(frame.moves, 2)
  assert.equal(h.frames.length, 1)
  h.render().ref(null)
  h.dispose()
  h.dispose()
  h.navigation.openBoard()
  h.render().ref(host)
  assert.equal(h.frames.length, 1)
  assert.equal(frame.isConnected, false)
  assert.equal(frame.onload, null)
  assert.equal(h.body.children.size, 0)
  assert.equal(h.selections.length, 1)
  assert.equal(h.window.__AGENT_CHAT_PICK__, undefined)
})

for (const mode of ['legacy', 'reject'] as const) {
  test(`原子移动不可用时只在重开面板时重建，丢弃旧 load 事件（${mode}）`, () => {
    const h = harness(mode)
    h.mount()
    const old = h.frames[0]
    const late = old.onload!
    h.render().ref(null)
    assert.equal(old.isConnected, false)
    assert.equal(old.inserts, 1)
    h.navigation.openDiscussions()
    h.mount()
    late()
    assert.deepEqual(h.frames[1].posts, [])
    h.frames[1].onload!()
    assert.deepEqual(h.frames[1].posts, ['disc'])
    h.dispose()
    assert.equal(h.frames[1].isConnected, false)
    assert.equal(h.body.children.size, 0)
  })
}

test('宿主拒绝选择时不残留错误导航，目录桥区分缺失、取消与选择', async () => {
  const h = harness()
  h.layout.selectPanel = () => { throw new Error('main panel is not registered') }
  h.navigation.openDiscussions()
  h.mount()
  h.frames[0].onload!()
  assert.equal(h.errors.length, 1)
  assert.deepEqual(h.frames[0].posts, [])
  const pick = h.window.__AGENT_CHAT_PICK__!
  await assert.rejects(pick(), /no-bridge/)
  h.window.__DSH_DIRECTORY_PICKER__ = { pick: async () => null }
  assert.equal(await pick(), null)
  h.window.__DSH_DIRECTORY_PICKER__ = { pick: async () => 'chosen-dir' }
  assert.equal(await pick('unused'), 'chosen-dir')
  const replacement = async () => 'new-plugin'
  h.window.__AGENT_CHAT_PICK__ = replacement
  h.dispose()
  assert.equal(h.window.__AGENT_CHAT_PICK__, replacement)
})
