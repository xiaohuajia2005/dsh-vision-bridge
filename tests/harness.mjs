/**
 * Test harness: import the shipped index.js and drive apply() with a stub host
 * context, so every assertion runs without launching DSH, touching the
 * filesystem, the clipboard, or the network.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/** The package entry point under test. */
export const ENTRY = resolve(HERE, '..', 'index.js')

/** 1x1 opaque PNG, base64. */
export const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/** 1x1 JPEG. */
export const JPEG_1X1 = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
    'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA' +
    'AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==',
  'base64',
)

export const mod = await import(pathToFileURL(ENTRY).href)

/**
 * Build a stub host context.
 *
 * @param readBytes - override for `ctx.fs.readBytes`.
 * @param llm - value returned by `ctx.get('llm')`.
 * @param saveImage - override for `ctx.attachments.saveImage`.
 */
export function makeCtx({ readBytes, llm, saveImage } = {}) {
  const registered = new Map()
  return {
    registered,
    tools: { register: (def) => registered.set(def.name, def) },
    effect: (fn) => fn(),
    get: (key) => (key === 'llm' ? llm : undefined),
    fs: {
      resolve: async (path) => path,
      stat: async (path) => {
        const text = String(path)
        if (text.includes('missing')) return undefined
        if (text.endsWith('dir')) return { type: 'directory' }
        return { type: 'file', size: 100 }
      },
      readBytes: async (path, _signal, maxBytes) => {
        if (readBytes) return readBytes(path, maxBytes)
        return Buffer.from('not-an-image')
      },
    },
    attachments: {
      saveImage: saveImage ?? (async ({ data, mediaType, name }) => ({
        attachmentId: `att_${name}`,
        mediaType,
        width: 1,
        height: 1,
        bytes: data.byteLength,
      })),
    },
  }
}

/**
 * Activate the plugin against a fresh stub context.
 *
 * @returns `{ ctx, tools, call }`, where `call(name, args, exec)` executes one
 *          tool and also renders its result the way the host would.
 */
export function activate(config = {}, options = {}) {
  const ctx = makeCtx(options)
  mod.apply(ctx, config)

  const call = async (name, args, exec = {}) => {
    const def = ctx.registered.get(name)
    if (!def) throw new Error(`tool "${name}" is not registered`)
    const value = await def.execute(args, exec)
    return { value, rendered: def.output.render(args, value), def }
  }

  return { ctx, tools: ctx.registered, call }
}
