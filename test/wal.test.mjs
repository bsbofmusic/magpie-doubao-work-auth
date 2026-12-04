import { test } from 'node:test'
import assert from 'node:assert/strict'

const { _internal } = await import('../lib/sqlite.mjs')
const { applyWal } = _internal ?? {}

/**
 * 造一个最小的 WAL 文件。
 * @param {number} pageSize
 * @param {Array<[number, Buffer]>} frames [页号, 页内容]
 */
function makeWal(pageSize, frames) {
  const head = Buffer.alloc(32)
  head.writeUInt32BE(0x377f0682, 0)   // magic
  head.writeUInt32BE(1, 4)            // version
  head.writeUInt32BE(pageSize, 8)
  const parts = [head]
  for (const [pageNo, data] of frames) {
    const fh = Buffer.alloc(24)
    fh.writeUInt32BE(pageNo, 0)
    fh.writeUInt32BE(0, 4)            // 非提交帧
    parts.push(fh, data)
  }
  return Buffer.concat(parts)
}

test('WAL 里较新的页覆盖主库', () => {
  const pageSize = 512
  const db = Buffer.alloc(pageSize * 2)   // 两页，全 0
  db.write('OLD', 0)                       // 第 1 页标记
  db.write('OLD2', pageSize)               // 第 2 页标记

  const newPage1 = Buffer.alloc(pageSize)
  newPage1.write('NEW', 0)
  const wal = makeWal(pageSize, [[1, newPage1]])

  const merged = applyWal(db, wal)
  assert.equal(merged.subarray(0, 3).toString(), 'NEW', '第 1 页应被覆盖')
  assert.equal(merged.subarray(pageSize, pageSize + 4).toString(), 'OLD2', '第 2 页不该动')
})

test('WAL 里追加新页时扩容', () => {
  const pageSize = 512
  const db = Buffer.alloc(pageSize)       // 只有 1 页
  const page2 = Buffer.alloc(pageSize)
  page2.write('P2', 0)
  const wal = makeWal(pageSize, [[2, page2]])

  const merged = applyWal(db, wal)
  assert.equal(merged.length, pageSize * 2, '应扩到 2 页')
  assert.equal(merged.subarray(pageSize, pageSize + 2).toString(), 'P2')
})

test('同一页出现多个帧时，后面的覆盖前面的', () => {
  const pageSize = 512
  const db = Buffer.alloc(pageSize)
  const a = Buffer.alloc(pageSize); a.write('AAA', 0)
  const b = Buffer.alloc(pageSize); b.write('BBB', 0)
  const wal = makeWal(pageSize, [[1, a], [1, b]])
  const merged = applyWal(db, wal)
  assert.equal(merged.subarray(0, 3).toString(), 'BBB')
})

test('WAL 为空或损坏时原样返回主库', () => {
  const db = Buffer.alloc(1024)
  assert.equal(applyWal(db, Buffer.alloc(0)), db, '空 WAL')
  assert.equal(applyWal(db, Buffer.alloc(10)), db, '太短')
  const badMagic = Buffer.alloc(64)
  badMagic.writeUInt32BE(0xdeadbeef, 0)
  assert.equal(applyWal(db, badMagic), db, 'magic 不对')
})

test('页大小不合理时原样返回（防止除零/超大分配）', () => {
  const db = Buffer.alloc(1024)
  const head = Buffer.alloc(32)
  head.writeUInt32BE(0x377f0682, 0)
  head.writeUInt32BE(0, 8)              // 页大小 0
  assert.equal(applyWal(db, head), db)
  head.writeUInt32BE(999999, 8)         // 超大
  assert.equal(applyWal(db, head), db)
})
