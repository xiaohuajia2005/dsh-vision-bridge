/**
 * Input classification and protocol validation.
 *
 * Regression target: before 0.2.1 `ftp://x/a.png` was classified as a local
 * path, surfaced as `PATH_UNRESOLVED`, and made the protocol check inside
 * `download()` unreachable code.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { PNG_1X1, activate } from './harness.mjs'

const PNG_URL = `data:image/png;base64,${PNG_1X1}`

const run = async (image, config = {}) => {
  const { call } = activate(config)
  const { value } = await call('vision_analyze', { image })
  return value
}

test('non-http schemes reach the URL branch and are rejected there', async () => {
  const cases = [
    ['ftp://example.com/a.png', 'ftp:'],
    ['FTP://example.com/a.png', 'ftp:'],
    ['ftps://example.com/a.png', 'ftps:'],
    ['file:///C:/pictures/a.png', 'file:'],
    ['gopher://example.com/a.png', 'gopher:'],
    ['custom://example.com/a.png', 'custom:'],
    ['ftp:a.png', 'ftp:'],
  ]
  for (const [image, scheme] of cases) {
    const value = await run(image)
    assert.equal(value.ok, false, image)
    assert.equal(value.code, 'UNSUPPORTED_PROTOCOL', image)
    assert.equal(value.kind, 'url', image)
    assert.match(value.message, new RegExp(`unsupported protocol ${scheme.replace(':', '\\:')}`), image)
  }
})

test('ftp:// no longer degrades into a filesystem error', async () => {
  const value = await run('ftp://example.com/a.png')
  assert.notEqual(value.code, 'PATH_UNRESOLVED')
  assert.match(value.message, /only http: and https: URLs are fetched/)
})

test('file:// points the caller at the plain path', async () => {
  const value = await run('file:///C:/pictures/a.png')
  assert.match(value.message, /pass the plain filesystem path instead/)
})

test('Windows drive prefixes stay paths even with a colon', async () => {
  const cases = ['C:\\pictures\\a.png', 'C:/pictures/a.png', 'c://pictures/a.png', 'D:/x.png']
  for (const image of cases) {
    const value = await run(image)
    assert.equal(value.kind, 'local', image)
    assert.notEqual(value.code, 'UNSUPPORTED_PROTOCOL', image)
    // The stub returns non-image bytes, so the read succeeded and sniffing failed.
    assert.equal(value.code, 'UNRECOGNIZED_IMAGE_FORMAT', image)
  }
})

test('a colon inside a POSIX filename is not a scheme', async () => {
  const value = await run('notes:2026.png')
  assert.equal(value.kind, 'local')
})

test('data: URLs are classified as data, not as a scheme to fetch', async () => {
  const value = await run(PNG_URL)
  assert.equal(value.ok, true)
  assert.equal(value.kind, 'data')
})

test('http(s) URLs are classified as url and policed before fetching', async () => {
  for (const image of ['https://127.0.0.1/a.png', 'http://10.1.2.3/a.png']) {
    const value = await run(image)
    assert.equal(value.kind, 'url', image)
    assert.equal(value.code, 'PRIVATE_NETWORK_BLOCKED', image)
  }
})

test('an over-long URL is refused before any request', async () => {
  const value = await run(`https://example.com/${'a'.repeat(9000)}.png`)
  assert.equal(value.code, 'URL_TOO_LONG')
  assert.equal(value.kind, 'url')
})

test('a malformed http URL reports INVALID_URL, not PATH_UNRESOLVED', async () => {
  const value = await run('http://')
  assert.equal(value.code, 'INVALID_URL')
  assert.equal(value.kind, 'url')
})
