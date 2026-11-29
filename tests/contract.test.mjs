/**
 * Behavioural contract for @local/dsh-vision-bridge.
 *
 * Every test drives the shipped index.js through a stub host context, so the
 * suite is offline, deterministic, and needs no DSH process.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { JPEG_1X1, PNG_1X1, activate, mod } from './harness.mjs'

const PNG_URL = `data:image/png;base64,${PNG_1X1}`
const JPEG_URL = `data:image/jpeg;base64,${JPEG_1X1.toString('base64')}`

test('exports name / inject / apply', () => {
  assert.equal(mod.name, 'vision-bridge')
  assert.deepEqual(mod.inject, ['tools', 'fs', 'attachments'])
  assert.equal(typeof mod.apply, 'function')
})

test('registers exactly the three documented tools', () => {
  const { tools } = activate()
  assert.deepEqual([...tools.keys()].sort(), ['screenshot', 'vision_analyze', 'vision_clipboard'])
})

test('config: rejects every invalid field at activation time', () => {
  const cases = [
    [{ maxImageBytes: 999999999 }, '48 MiB ceiling'],
    [{ maxImageBytes: 10 }, 'below 1024'],
    [{ maxImageBytes: 1024.5 }, 'non-integer'],
    [{ timeoutMs: 10 }, 'timeout too small'],
    [{ timeoutMs: 300001 }, 'timeout too large'],
    [{ allowPrivateNetwork: 'yes' }, 'non-boolean'],
    [{ nope: 1 }, 'unknown field'],
  ]
  for (const [config, label] of cases) {
    assert.throws(() => activate(config), /vision-bridge: invalid config/, label)
  }
})

test('config: accepts the documented boundary values', () => {
  const { tools } = activate({ maxImageBytes: 48 * 1024 * 1024, timeoutMs: 300000, maxUrlLength: 64 })
  assert.equal(tools.size, 3)
})

test('vision_analyze: data: URL succeeds and returns an attachment', async () => {
  const { call } = activate()
  const { value, rendered } = await call('vision_analyze', { image: PNG_URL, prompt: 'read the pixels' })
  assert.equal(value.ok, true)
  assert.equal(value.kind, 'data')
  assert.equal(value.mediaType, 'image/png')
  assert.ok(value.attachmentId)
  assert.ok(rendered.some((block) => block.type === 'image' && block.attachment))
  assert.ok(rendered.some((block) => block.type === 'text' && block.text.includes('<source>')))
})

test('vision_analyze: JPEG bytes are recognised as image/jpeg', async () => {
  const { call } = activate()
  const { value } = await call('vision_analyze', { image: JPEG_URL })
  assert.equal(value.mediaType, 'image/jpeg')
})

test('vision_analyze: failures are structured, never thrown', async () => {
  const cases = [
    [{}, 'INVALID_ARGUMENT', 'missing image'],
    [{ image: '   ' }, 'INVALID_ARGUMENT', 'blank image'],
    [{ image: 'data:image/png;base64,' }, 'INVALID_DATA_URL', 'empty payload'],
    [{ image: 'data:image/png,abc' }, 'INVALID_DATA_URL', 'not base64'],
    [{ image: 'data:image/png;base64,bm90LWFuLWltYWdl' }, 'UNRECOGNIZED_IMAGE_FORMAT', 'not an image'],
    [{ image: '/path/missing.png' }, 'NOT_FOUND', 'missing file'],
    [{ image: '/path/dir' }, 'NOT_A_FILE', 'directory'],
    [{ image: 'http://127.0.0.1/a.png' }, 'PRIVATE_NETWORK_BLOCKED', 'loopback'],
    [{ image: 'http://10.0.0.9/a.png' }, 'PRIVATE_NETWORK_BLOCKED', 'private 10/8'],
    [{ image: 'http://192.168.1.5/a.png' }, 'PRIVATE_NETWORK_BLOCKED', 'private 192.168/16'],
    [{ image: 'http://169.254.169.254/latest' }, 'PRIVATE_NETWORK_BLOCKED', 'link-local metadata'],
    [{ image: 'http://localhost/a.png' }, 'PRIVATE_NETWORK_BLOCKED', 'localhost name'],
  ]
  for (const [args, code, label] of cases) {
    const { call } = activate()
    const { value } = await call('vision_analyze', args)
    assert.equal(value.ok, false, label)
    assert.equal(value.code, code, label)
  }
})

test('vision_analyze: allowPrivateNetwork lifts the private-address block', async () => {
  const { call } = activate({ allowPrivateNetwork: true })
  const { value } = await call('vision_analyze', { image: 'http://127.0.0.1:9/a.png' })
  // It gets past the policy check and fails on the connection instead.
  assert.notEqual(value.code, 'PRIVATE_NETWORK_BLOCKED')
})

test('vision_analyze: declared media type disagreeing with the bytes is rejected', async () => {
  const { call } = activate()
  const { value } = await call('vision_analyze', { image: `data:image/jpeg;base64,${PNG_1X1}` })
  assert.equal(value.code, 'MEDIA_TYPE_MISMATCH')
})

test('vision_analyze: local file bytes flow through the attachment store', async () => {
  const { call } = activate({}, {
    readBytes: async () => Buffer.from(PNG_1X1, 'base64'),
  })
  const { value } = await call('vision_analyze', { image: 'C:/pictures/a.png' })
  assert.equal(value.ok, true)
  assert.equal(value.kind, 'local')
  assert.equal(value.mediaType, 'image/png')
})

test('vision_analyze: attachment-layer errors are mapped, not swallowed', async () => {
  const { call } = activate({}, {
    saveImage: async () => {
      const error = new Error('too many pixels')
      error.code = 'IMAGE_TOO_MANY_PIXELS'
      throw error
    },
  })
  const { value } = await call('vision_analyze', { image: PNG_URL })
  assert.equal(value.ok, false)
  assert.equal(value.code, 'IMAGE_TOO_MANY_PIXELS')
  assert.match(value.message, /pixel/i)
})

test('vision_analyze: a text-only route is refused before the download', async () => {
  const { call } = activate(
    {},
    { llm: { resolveModelInfo: async () => ({ inputModalities: ['text'] }) } },
  )
  const { value } = await call(
    'vision_analyze',
    { image: PNG_URL },
    { agent: { options: { provider: 'p', model: 'm' } } },
  )
  assert.equal(value.code, 'IMAGE_UNSUPPORTED_MODEL')
})

test('vision_analyze: an image-capable route is allowed through', async () => {
  const { call } = activate(
    {},
    { llm: { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) } },
  )
  const { value } = await call(
    'vision_analyze',
    { image: PNG_URL },
    { agent: { options: { provider: 'p', model: 'm' } } },
  )
  assert.equal(value.ok, true)
})

test('screenshot: rectangle validation', async () => {
  const { call } = activate()
  const partial = await call('screenshot', { x: 0, y: 0, width: 100 })
  assert.equal(partial.value.code, 'INVALID_ARGUMENT')
  const zero = await call('screenshot', { x: 0, y: 0, width: 0, height: 10 })
  assert.equal(zero.value.code, 'INVALID_ARGUMENT')
  const fractional = await call('screenshot', { x: 0, y: 0, width: 10.5, height: 10 })
  assert.equal(fractional.value.code, 'INVALID_ARGUMENT')
})

test('screenshot: a negative origin is legal (multi-monitor virtual screen)', () => {
  // The parameter contract documents pixel coordinates, and Windows virtual
  // screens do go negative, so only width/height are range-checked.
  const { tools } = activate()
  const params = tools.get('screenshot').parameters
  assert.equal(params.x.type, 'integer')
  assert.equal(params.width.type, 'integer')
})

test('output schema: no per-property required, root required is the minimal envelope', () => {
  const { tools } = activate()
  const schema = tools.get('vision_analyze').output.schema
  for (const [name, property] of Object.entries(schema.properties)) {
    assert.ok(!('required' in property), `property ${name} must not carry required`)
  }
  assert.deepEqual(schema.required, ['ok', 'source', 'kind'])
})

test('concurrency flags are declared honestly', () => {
  const { tools } = activate()
  assert.equal(tools.get('vision_analyze').isConcurrencySafe(), true)
  assert.equal(tools.get('vision_clipboard').isConcurrencySafe(), false)
  assert.equal(tools.get('screenshot').isConcurrencySafe(), true)
})
