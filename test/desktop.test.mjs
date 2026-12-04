import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { _internal } = await import('../lib/desktop.mjs')

/**
 * 造一段模拟 leveldb 记录：key 前缀 + JSON。
 *
 * 真实的 leveldb 里 key 和 value 都带二进制前缀，所以正文用非 ASCII 字节包一层，
 * 让正则的「抓到可打印字符结束」那条能生效。
 */
function record(aid, tokens, source = 'https://www.doubao.com/') {
  // 模拟真实 leveldb 记录：键名后面直接跟字母（实测是 u / r），
  // JSON 后面再跟一段来源 URL，形如 `\x01K_https://www.doubao.com/`。
  // 这两点都是本机实测到的，之前自造数据用 \x00 分隔，把正则的 bug 盖住了。
  const json = JSON.stringify(tokens)
  return Buffer.concat([
    Buffer.from([0x00, 0x01, 0xff]),
    Buffer.from(`__tea_cache_tokens_${aid}`),
    Buffer.from('u'),                    // 键名后紧跟字母，不是分隔符
    Buffer.from([0x01]),
    Buffer.from(json, 'utf8'),
    Buffer.from([0x01]),
    Buffer.from(`K_${source}`),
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

test('多条 tea cache 时，选来源是 doubao.com 的那条（不是按 aid 挑）', async () => {
  // 真实情况：localStorage 里同时存在
  //   aid=582478  来源 chrome://doubao-b...      （客户端自身）
  //   aid=497858  来源 https://www.doubao.com/  （对话页，要这个）
  //   aid=2562    来源 chrome://doubao-cha...    （另一条产品线）
  // 判据是**来源 URL**，不是 aid 编号——aid 会随产品线变，来源语义不会。
  const buf = Buffer.concat([
    record('582478', { web_id: '7707596682346628671' }, 'chrome://doubao-chat/'),
    record('497858', { web_id: '7707598758696355364' }, 'https://www.doubao.com/'),
    record('2562', { web_id: '7707596700482848275' }, 'chrome://doubao-chat/'),
  ])
  await withDir({ '000008.log': buf }, async (dir) => {
    const tokens = await _internal.findTeaCache(dir)
    assert.equal(tokens.web_id, '7707598758696355364', '要取 doubao.com 那条')
  })
})

test('aid 变了也照样按来源选（不认产品编号）', async () => {
  // 豆包改版换了 aid，只要来源还是 doubao.com 就该选中
  const buf = Buffer.concat([
    record('999999', { web_id: '7500000000000000001' }, 'chrome://doubao-chat/'),
    record('123456', { web_id: '7500000000000000002' }, 'https://www.doubao.com/chat/'),
  ])
  await withDir({ '000011.log': buf }, async (dir) => {
    const tokens = await _internal.findTeaCache(dir)
    assert.equal(tokens.web_id, '7500000000000000002', '按来源选，不按 aid')
  })
})

test('没有 doubao.com 来源时，排除 chrome:// 这类内置页', async () => {
  const buf = Buffer.concat([
    record('582478', { web_id: '7600000000000000001' }, 'chrome://doubao-chat/'),
    record('777', { web_id: '7600000000000000002' }, 'https://other.example/'),
  ])
  await withDir({ '000012.log': buf }, async (dir) => {
    const tokens = await _internal.findTeaCache(dir)
    assert.equal(tokens.web_id, '7600000000000000002', '非内置页优先于 chrome://')
  })
})

test('同域名多条时取时间戳最新的', async () => {
  const buf = Buffer.concat([
    record('497858', { web_id: '7400000000000000001', timestamp: 1 }, 'https://www.doubao.com/'),
    record('497858', { web_id: '7400000000000000002', timestamp: 2 }, 'https://www.doubao.com/'),
  ])
  await withDir({ '000013.log': buf }, async (dir) => {
    const tokens = await _internal.findTeaCache(dir)
    assert.equal(tokens.web_id, '7400000000000000002')
  })
})

test('没有 497858 时退回任意一条可用的', async () => {
  const buf = Buffer.concat([
    record('582478', { web_id: '7111111111111111111' }),
    record('2562', { web_id: '7222222222222222222' }),
  ])
  await withDir({ '000009.log': buf }, async (dir) => {
    const tokens = await _internal.findTeaCache(dir)
    assert.ok(tokens, '没有首选 aid 时也该能拿到一条')
    assert.ok(['7111111111111111111', '7222222222222222222'].includes(tokens.web_id))
  })
})

test('键名后面紧跟字母时也能匹配（不能加 \\b）', async () => {
  // 真实 leveldb 里键名后面直接是别的字节：`__tea_cache_tokens_497858u\x01{"web_id":...}`
  // 数字后面加 \b 会失效——`8` 和 `u` 都是单词字符，边界不成立，正则永远匹配不上。
  const json = JSON.stringify({ web_id: '7333333333333333333' })
  const buf = Buffer.concat([
    Buffer.from([0x00, 0xff]),
    Buffer.from('__tea_cache_tokens_497858'),
    Buffer.from('u'),          // 紧跟字母
    Buffer.from([0x01]),       // 再来个控制字节
    Buffer.from(json, 'utf8'),
    Buffer.from([0x01]),
  ])
  await withDir({ '000010.log': buf }, async (dir) => {
    const tokens = await _internal.findTeaCache(dir)
    assert.ok(tokens, '键名后跟字母时也要能扫到')
    assert.equal(tokens.web_id, '7333333333333333333')
  })
})

test('当前 profile 没有 tea cache 时，去其他 profile 找', async () => {
  // 真实场景：客户端默认用 Profile 2（last_used），但对话页是在 Default 里开的。
  // tea cache 按 profile 存，设备标识是设备级的——所以当前 profile 没有时
  // 必须去别的 profile 找，否则永远拿不到 webId（issue #25）。
  const base = await mkdtemp(join(tmpdir(), 'ud-'))
  try {
    const mk = async (prof, tokens) => {
      const dir = join(base, prof, 'Local Storage', 'leveldb')
      await mkdir(dir, { recursive: true })
      if (tokens) await writeFile(join(dir, '000001.log'), record('497858', tokens))
    }
    await mk('Profile 2', null)
    await mk('Default', { web_id: '7000000000000000001', user_unique_id: '7000000000000000001' })

    const found = await _internal.findTeaCacheInSiblingProfiles(join(base, 'Profile 2'))
    assert.ok(found, '应该能在 Default 里找到')
    assert.equal(found.web_id, '7000000000000000001')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('所有 profile 都没有 tea cache 时返回 undefined', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ud-'))
  try {
    for (const prof of ['Default', 'Profile 2']) {
      await mkdir(join(base, prof, 'Local Storage', 'leveldb'), { recursive: true })
    }
    const found = await _internal.findTeaCacheInSiblingProfiles(join(base, 'Profile 2'))
    assert.equal(found, undefined)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
