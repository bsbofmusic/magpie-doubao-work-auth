import { test } from 'node:test'
import assert from 'node:assert/strict'
import { redactText, redactBody, bodyStats } from '../lib/diag.mjs'

test('长文本压成长度 + 摘要，不含敏感词的短文本原样', () => {
  assert.equal(redactText('短文本'), '短文本')
  const long = 'X'.repeat(5000)
  const out = redactText(long)
  assert.ok(out.startsWith('[5000 chars]'))
  assert.ok(out.length < 200)
})

test('请求体脱敏：正文摘要，结构字段保留', () => {
  const body = {
    client_meta: { bot_id: '123' },
    messages: [{ content_block: [{ content: { text_block: { text: 'A'.repeat(9000) } } }] }],
    option: { model_config: { model_item_key: 'deepseek-v4-1-flash' } },
  }
  const out = redactBody(body)
  assert.equal(out.client_meta.bot_id, '123')
  assert.equal(out.option.model_config.model_item_key, 'deepseek-v4-1-flash')
  assert.ok(out.messages[0].content_block[0].content.text_block.text.startsWith('[9000 chars]'))
  // 原对象没被改
  assert.equal(body.messages[0].content_block[0].content.text_block.text.length, 9000)
})

test('体积统计定位大字段', () => {
  const body = {
    messages: [{ content_block: [
      { content: { text_block: { text: 'X'.repeat(3000) } } },
      { content: { attachment_block: { attachments: [{ url: 'Y'.repeat(1000) }] } } },
    ] }],
    option: { tools: [{}, {}] },
  }
  const s = bodyStats(body)
  assert.equal(s.promptChars, 3000)
  assert.equal(s.attachmentChars > 1000, true)
  assert.equal(s.toolCount, 2)
})

test('短文本里的凭据也要脱敏', () => {
  // 之前 200 字符以内原样保留，而密码/API key 通常就几十个字符，
  // 等于把凭据完整写进了诊断文件。诊断目录是排障用的，不该泄露这些。
  const cases = [
    ['api_key=sk-abcdefghijklmnopqrst', /REDACTED/, '显式赋值的 key'],
    ['Authorization: Bearer eyJhbGciOiJIUzI1NiJ9abcdefg', /REDACTED/, 'Bearer 头'],
    ['password=hunter2hunter2', /REDACTED/, '密码'],
    ['sessionid=abc123def456ghi789', /REDACTED/, 'Cookie'],
    ['ghp_abcdefghijklmnopqrstuvwx', /REDACTED/, 'GitHub token'],
  ]
  for (const [input, pattern, label] of cases) {
    const out = redactText(input)
    assert.match(out, pattern, `${label} 应该被脱敏`)
    assert.doesNotMatch(out, /sk-abcdefghijklmnopqrst|eyJhbGciOiJIUzI1NiJ9abcdefg|hunter2hunter2|abc123def456ghi789|ghp_abcdefghijklmnopqrstuvwx/, `${label} 原文不该残留`)
  }
})

test('正常内容不被误伤', () => {
  const normal = '请帮我看看这段代码有什么问题'
  assert.equal(redactText(normal), normal, '普通对话不该被改动')

  const withWord = '这个 token 的用法讲一下'
  assert.equal(redactText(withWord), withWord, '提到单词 token 但没有值，不该脱敏')
})

test('长文本仍然压成摘要', () => {
  const long = 'a'.repeat(500)
  const out = redactText(long)
  assert.match(out, /^\[500 chars\]/)
  assert.ok(out.length < 200, '长文本要压缩')
})
