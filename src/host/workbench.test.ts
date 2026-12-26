import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../../public/workbench.js', import.meta.url), 'utf8')
const ui = runInNewContext(source + '\nWorkbench', {}) as {
  markdown(text: string, mentions?: string[]): string
  mergeBoard(a: {seq: number}[], b: {seq: number}[]): {seq: number}[]
  budget(record: object): { normal: number; fix: number; extra: number; cost: number; shortfall: number }
}

test('Markdown 代码、引用、表格和点名只产生固定格式标签', () => {
  const view = ui.markdown('**意见** @甲\n> <img src=x>\n```ts\n</code><script>1</script>\n```\n|决策|\n|---|\n|待定|', ['甲'])
  assert.match(view, /<strong>意见<\/strong>/)
  assert.match(view, /class="at">@甲/)
  assert.match(view, /<blockquote>&lt;img/)
  assert.match(view, /<td>待定<\/td>/)
  assert.match(view, /data-copy-code/)
  assert.doesNotMatch(view, /<script|<img/)
})

test('增量合并按序去重，拒绝无效 seq', () => {
  const merged = ui.mergeBoard([{seq: 1}, {seq: 2}], [{seq: 4}, {seq: 2}, {seq: -1}, {seq: 3}])
  assert.deepEqual(Array.from(merged, m => m.seq), [1, 2, 3, 4])
})

test('正常、修复和追加独立记账，下一轮仅提示缺额', () => {
  const record = {
    participants: [{}, {}],
    budget: { normalTotal: 5, extraTotal: 3, entries: ['normal', 'fix', 'extra'].map(kind => ({ kind })) },
  }
  const b = ui.budget(record)
  assert.deepEqual({ ...b }, { normal: 1, fix: 1, extra: 1, cost: 6, shortfall: 1 })
  record.participants.pop()
  assert.equal(ui.budget(record).cost, 1)
  assert.equal(ui.budget(record).shortfall, 0)
})
