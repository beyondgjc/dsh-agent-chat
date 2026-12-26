/**
 * 下载层集成测试：本地 http server 伪造成 Releases（manifest + zip）→
 * downloadEngineArtifact 下载 → SHA256 校验 → 解压落盘。
 * 另覆盖：SHA 不匹配 → 抛错（防篡改）。
 */
import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import AdmZip from 'adm-zip'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { artifactCacheDir, downloadEngineArtifact, PLUGIN_VERSION } from './engine.ts'

describe('engine artifact download（首启下载分发）', () => {
  let upstream: Server
  let bad: Server
  let base = ''
  let badBase = ''
  const original = process.env.DSH_AGENT_CHAT_CACHE
  const root = mkdtempSync(join(tmpdir(), 'dsh-agent-chat-artifact-'))
  const engineBody = 'console.log("engine")'

  before(async () => {
    const zip = new AdmZip()
    zip.addFile('engine.js', Buffer.from(engineBody))
    zip.addFile('mock-agent.mjs', Buffer.from('console.log("mock")'))
    zip.addFile('public/app.js', Buffer.from('console.log("ui")'))
    for (const name of ['group.js', 'group.html', 'index.html', 'style.css']) zip.addFile('public/' + name, Buffer.from('asset'))
    const zipBuf = zip.toBuffer()
    zip.addFile('public/group.html', Buffer.from('<script src="/workbench.js"></script>'))
    const incomplete = zip.toBuffer()
    const sha = createHash('sha256').update(zipBuf).digest('hex')
    const serve = (good: boolean) => (req: unknown, res: any) => {
      const url = (req as { url?: string }).url ?? ''
      const data = url.startsWith('/incomplete/') ? incomplete : zipBuf
      if (url.endsWith('engine-manifest.json')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        const digest = data === incomplete ? createHash('sha256').update(data).digest('hex') : sha
        res.end(JSON.stringify({
          version: url.startsWith('/old/') ? 'older' : PLUGIN_VERSION,
          sha256: url.startsWith('/missing/') ? undefined : good ? digest : '0'.repeat(64),
          size: data.length,
        }))
        return
      }
      if (url.endsWith('engine-artifact.zip')) {
        res.writeHead(200, { 'content-type': 'application/zip' })
        res.end(data)
        return
      }
      res.writeHead(404)
      res.end()
    }
    upstream = createServer(serve(true))
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
    bad = createServer(serve(false))
    await new Promise<void>((r) => bad.listen(0, '127.0.0.1', r))
    badBase = `http://127.0.0.1:${(bad.address() as { port: number }).port}`
  })
  after(async () => {
    if (original === undefined) delete process.env.DSH_AGENT_CHAT_CACHE
    else process.env.DSH_AGENT_CHAT_CACHE = original
    rmSync(root, { recursive: true, force: true })
    // 两台都要关：漏关任何一台都会挂住 node --test 进程（教训）
    await new Promise<void>((r) => upstream.close(() => r()))
    await new Promise<void>((r) => bad.close(() => r()))
  })

  test('下载 → SHA256 校验 → 解压落盘（engine/mock/public）', async () => {
    process.env.DSH_AGENT_CHAT_CACHE = root
    await downloadEngineArtifact(base)
    const cache = artifactCacheDir()
    assert.ok(cache.startsWith(process.env.DSH_AGENT_CHAT_CACHE!))
    assert.equal(readFileSync(join(cache, 'engine.js'), 'utf8'), engineBody)
    assert.equal(existsSync(join(cache, 'public', 'app.js')), true)
    assert.equal(existsSync(join(cache, 'mock-agent.mjs')), true)
  })

  test('SHA 不匹配 → 抛错（防篡改）', async () => {
    process.env.DSH_AGENT_CHAT_CACHE = root
    await assert.rejects(() => downloadEngineArtifact(badBase), /SHA256 不匹配/)
  })

  test('缺摘要、版本不符或引用的共享脚本缺失时保留可用缓存', async () => {
    process.env.DSH_AGENT_CHAT_CACHE = join(root, 'keep')
    await downloadEngineArtifact(base)
    await assert.rejects(downloadEngineArtifact(base + '/missing'), /SHA256 缺失/)
    await assert.rejects(downloadEngineArtifact(base + '/old'), /版本不匹配/)
    await assert.rejects(downloadEngineArtifact(base + '/incomplete'), /文件不完整/)
    assert.equal(readFileSync(join(artifactCacheDir(), 'public/group.html'), 'utf8'), 'asset')
  })
})
