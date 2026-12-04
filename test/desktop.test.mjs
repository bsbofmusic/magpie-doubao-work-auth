import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { _internal } = await import('../lib/desktop.mjs')

/**
 * 造一段模拟 leveldb 记录：key 前缀 + JSON。
 *
 * 真实的 leveldb 里 key 和 value 都带二进制前缀，所以正文用非 ASCII 字节包一层，
 * 让正则的「抓到可打印字符结束」那条能生效。
 */
function record(aid, tokens) {
  const json = JSON.stringify(tokens)
  return Buffer.concat([
    Buffer.from([0x00, 0x01, 0xff]),
    Buffer.from(`__tea_cache_tokens_${aid}`),
    Buffer.from([0x00, 0x00, 0x00]),
    Buffer.from(json, 'utf8'),
    Buffer.from([0x00, 0xfe]),
  ])
}

async function withDir(files, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'teacache-'))
  try {
    for (const [name, buf] of Object.entries(files)) {
      await writeFile(join(dir, name), buf)
    }
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('能识别当前 aid（497858）的 tea cache', async () => {
  // 对话应用用的是 497858（见 session.mjs），客户端写的就是这个 key。
  // 之前只认 1044603，客户端 key 一换就扫不到，报「webId 缺失或无效」。
  await withDir({
    '000003.log': record('497858', { web_id: '7531234567890123456', user_unique_id: '7529999' }),
  }, async (dir) => {
    const tokens = await _internal.findTeaCache(dir)
    assert.ok(tokens, '应该扫到 497858 的记录')
    assert.equal(tokens.web_id, '7531234567890123456')
  })
})

test('也能识别老 aid（1044603）的 tea cache', async () => {
  await withDir({
    '000004.ldb': record('1044603', { web_id: '7411223344556677889', user_unique_id: '7410000' }),
  }, async (dir) => {
    const tokens = await _internal.findTeaCache(dir)
    assert.ok(tokens)
    assert.equal(tokens.web_id, '7411223344556677889')
  })
})

test('认不出 aid 时也照样扫（键名不写死）', async () => {
  await withDir({
    '000005.log': record('999999', { web_id: '7000000000000000001' }),
  }, async (dir) => {
    const tokens = await _internal.findTeaCache(dir)
    assert.ok(tokens, '任何 aid 的 tea cache 都该认，不该把产品 ID 写死')
    assert.equal(tokens.web_id, '7000000000000000001')
  })
})

test('目录不存在时返回 undefined，不抛错', async () => {
  const tokens = await _internal.findTeaCache(join(tmpdir(), 'definitely-not-there-' + Date.now()))
  assert.equal(tokens, undefined)
})

test('没有 web_id / user_unique_id 的记录跳过', async () => {
  await withDir({
    '000006.log': record('497858', { foo: 'bar' }),
  }, async (dir) => {
    const tokens = await _internal.findTeaCache(dir)
    assert.equal(tokens, undefined)
  })
})

test('多条记录取最后一个', async () => {
  const buf = Buffer.concat([
    record('497858', { web_id: '7111111111111111111' }),
    record('497858', { web_id: '7222222222222222222' }),
  ])
  await withDir({ '000007.log': buf }, async (dir) => {
    const tokens = await _internal.findTeaCache(dir)
    // 后来的覆盖先前的——客户端每次启动会重写这个键
    assert.equal(tokens.web_id, '7222222222222222222')
  })
})
