/**
 * dsh-vision-bridge — give the main model eyes for images it cannot reach by itself.
 *
 * Design rule: this plugin performs NO model inference and holds NO API key.
 * It loads an image (filesystem path / http(s) URL / data: URL), validates it,
 * commits it through the host attachment store, and returns it as an image
 * content block. The main, image-capable model sees the pixels in the same turn,
 * so nothing is ever "transcribed" by a second model.
 *
 * Zero static imports on purpose. `@deepseek-ai/schemastery` does exist physically
 * in the profile's node_modules (that is how other bundles validate config), but a
 * bundle installed by LINKING a directory outside the profile resolves imports from
 * its real path, where that package is unreachable (`MODULE_NOT_FOUND`). Host
 * runtime packages are equally unreachable. So config is validated by hand instead,
 * and every capability comes from ctx.
 *
 * Screen capture and clipboard reading shell out to Windows PowerShell instead of
 * importing Electron or an npm image library: the helper writes one PNG into a
 * private temp directory, the plugin reads those bytes and removes the directory
 * in a `finally`. Both tools therefore own no long-lived state, and neither
 * needs a permission the attachment store does not already grant.
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TOOL_NAME = 'vision_analyze'

const LOCAL = 'local'
const URL_KIND = 'url'
const DATA = 'data'

/** Defaults; every one is overridable through the bundle row config. */
const DEFAULTS = Object.freeze({
  maxImageBytes: 10 * 1024 * 1024,
  maxUrlLength: 8192,
  timeoutMs: 30000,
  allowPrivateNetwork: false,
})


const PRIVATE_V4 = [
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^169\.254\./,
  /^0\./,
]

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

const ATTACHMENT_CODE_HINTS = {
  IMAGE_TOO_LARGE: 'the image exceeds the attachment byte limit',
  IMAGES_TOO_LARGE: 'the image batch exceeds the aggregate byte limit',
  IMAGE_DIMENSION_TOO_LARGE: 'the image exceeds the attachment dimension limit',
  IMAGE_TOO_MANY_PIXELS: 'the image exceeds the attachment pixel limit',
  UNSUPPORTED_IMAGE_TYPE: 'this deployment does not accept that image type',
  IMAGE_TYPE_MISMATCH: 'the bytes do not match the declared image type',
  INVALID_IMAGE: 'the image could not be decoded',
  ATTACHMENT_WRITE_FAILED: 'the attachment store could not persist the image',
}

/** A structured, model-visible failure. Never thrown past the tool boundary. */
function failure(code, message, extra) {
  return {
    ok: false,
    source: extra?.source ?? '',
    kind: extra?.kind ?? LOCAL,
    code,
    message,
  }
}

class Problem extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function bad(code, message) {
  throw new Problem(code, message)
}

function startsWith(bytes, signature) {
  if (bytes.length < signature.length) return false
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[i] !== signature[i]) return false
  }
  return true
}

function ascii(bytes, offset, length) {
  return Buffer.from(bytes.subarray(offset, offset + length)).toString('latin1')
}

/** Identify a supported raster from its leading bytes. Returns undefined otherwise. */
function sniffMediaType(bytes) {
  if (!bytes || bytes.length === 0) return undefined
  if (startsWith(bytes, PNG_SIGNATURE)) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6) {
    const head = ascii(bytes, 0, 6)
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'image/webp'
  return undefined
}

function baseName(value) {
  const parts = String(value).split(/[\\/]+/).filter(Boolean)
  return parts.length === 0 ? undefined : parts[parts.length - 1]
}

/** Schemes that name a remote resource, so their rejection belongs to the URL branch. */
const NETWORK_SCHEMES = new Set(['http:', 'https:', 'file:', 'ftp:', 'ftps:', 'gopher:', 'ws:', 'wss:'])

/**
 * Decide how an input string is read.
 *
 * A Windows drive prefix (`C:\a.png`, `C:/a.png`, even `C://a.png`) is a path,
 * never a URL. Everything else carrying a scheme with an authority part
 * (`ftp://…`, `file://…`, `custom://…`) is handed to the URL branch so that the
 * protocol check inside `download()` produces the error, instead of the
 * filesystem resolver answering `PATH_UNRESOLVED` for something that is not
 * path-shaped at all.
 */
function classifyInput(value) {
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(value)
  if (!match) return LOCAL
  const scheme = match[1].toLowerCase()
  if (scheme === 'data') return DATA
  const rest = value.slice(match[0].length)
  if (scheme.length === 1 && /^[\\/]/.test(rest)) return LOCAL
  if (rest.startsWith('//') || NETWORK_SCHEMES.has(`${scheme}:`)) return URL_KIND
  return LOCAL
}

/** Field-level config validation. Throws at activation, never at call time. */
function resolveConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const cfg = { ...DEFAULTS }
  const problems = []

  if (source.maxImageBytes !== undefined) {
    if (!Number.isInteger(source.maxImageBytes) || source.maxImageBytes < 1024) {
      problems.push('maxImageBytes must be an integer >= 1024')
    } else if (source.maxImageBytes > 48 * 1024 * 1024) {
      problems.push('maxImageBytes must be <= 50331648 (48 MiB, the upstream request ceiling)')
    } else {
      cfg.maxImageBytes = source.maxImageBytes
    }
  }
  if (source.maxUrlLength !== undefined) {
    if (!Number.isInteger(source.maxUrlLength) || source.maxUrlLength < 64) {
      problems.push('maxUrlLength must be an integer >= 64')
    } else {
      cfg.maxUrlLength = source.maxUrlLength
    }
  }
  if (source.timeoutMs !== undefined) {
    if (!Number.isInteger(source.timeoutMs) || source.timeoutMs < 1000 || source.timeoutMs > 300000) {
      problems.push('timeoutMs must be an integer in 1000..300000')
    } else {
      cfg.timeoutMs = source.timeoutMs
    }
  }
  if (source.allowPrivateNetwork !== undefined) {
    if (typeof source.allowPrivateNetwork !== 'boolean') {
      problems.push('allowPrivateNetwork must be a boolean')
    } else {
      cfg.allowPrivateNetwork = source.allowPrivateNetwork
    }
  }

  const known = new Set(Object.keys(DEFAULTS))
  for (const key of Object.keys(source)) {
    if (!known.has(key)) problems.push(`unknown config field "${key}"`)
  }

  if (problems.length > 0) {
    throw new Error(`vision-bridge: invalid config\n- ${problems.join('\n- ')}`)
  }
  return cfg
}

function decodeDataUrl(url) {
  const match = /^data:([^,]*?),(.*)$/s.exec(url)
  if (!match) bad('INVALID_DATA_URL', 'the data: URL is not in the form data:<media-type>;base64,<payload>')
  const meta = match[1] ?? ''
  const payload = match[2] ?? ''
  const isBase64 = /;base64$/i.test(meta)
  const declared = meta.replace(/;base64$/i, '').trim() || undefined
  if (!isBase64) bad('INVALID_DATA_URL', 'only base64 data: URLs are supported')
  const data = Buffer.from(payload, 'base64')
  if (data.length === 0) bad('INVALID_DATA_URL', 'the base64 payload decoded to zero bytes')
  return { data, declared }
}

function assertPublicTarget(host, allowPrivate) {
  const name = host.toLowerCase().replace(/^\[|\]$/g, '')
  if (allowPrivate) return
  if (name === 'localhost' || name.endsWith('.localhost') || name === '::1') {
    bad('PRIVATE_NETWORK_BLOCKED', 'refusing to fetch a loopback address; set allowPrivateNetwork to permit it')
  }
  if (PRIVATE_V4.some((pattern) => pattern.test(name))) {
    bad('PRIVATE_NETWORK_BLOCKED', `refusing to fetch private address ${name}; set allowPrivateNetwork to permit it`)
  }
}

async function download(url, cfg, signal) {
  if (url.length > cfg.maxUrlLength) {
    bad('URL_TOO_LONG', `the URL is ${url.length} characters; the limit is ${cfg.maxUrlLength}`)
  }
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    bad('INVALID_URL', 'the URL could not be parsed')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const hint = parsed.protocol === 'file:'
      ? 'pass the plain filesystem path instead'
      : 'only http: and https: URLs are fetched'
    bad('UNSUPPORTED_PROTOCOL', `unsupported protocol ${parsed.protocol}; ${hint}`)
  }
  assertPublicTarget(parsed.hostname, cfg.allowPrivateNetwork)

  const timeout = AbortSignal.timeout(cfg.timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout

  let response
  try {
    response = await fetch(url, {
      signal: combined,
      redirect: 'follow',
      headers: { accept: 'image/png,image/jpeg,image/webp,image/gif,image/*;q=0.8' },
    })
  } catch (error) {
    if (timeout.aborted) bad('TIMEOUT', `the download exceeded ${cfg.timeoutMs} ms`)
    if (signal?.aborted) throw error
    bad('FETCH_FAILED', error?.message ?? 'the download failed')
  }

  if (!response.ok) {
    bad('HTTP_STATUS', `the server answered HTTP ${response.status} ${response.statusText ?? ''}`.trim())
  }

  const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (contentType && !contentType.startsWith('image/')) {
    bad('NOT_AN_IMAGE', `the server declared content-type "${contentType}"`)
  }

  const declaredLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > cfg.maxImageBytes) {
    bad('IMAGE_TOO_LARGE', `the server declares ${declaredLength} bytes; the limit is ${cfg.maxImageBytes}`)
  }

  if (!response.body) bad('EMPTY_RESPONSE', 'the server returned no body')

  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.byteLength
    if (total > cfg.maxImageBytes) {
      bad('IMAGE_TOO_LARGE', `the image exceeds ${cfg.maxImageBytes} bytes`)
    }
    chunks.push(Buffer.from(chunk))
  }
  if (total === 0) bad('EMPTY_RESPONSE', 'the server returned a zero-byte body')
  return Buffer.concat(chunks, total)
}

async function readLocal(ctx, path, cfg, signal) {
  if (typeof ctx.fs?.resolve !== 'function' || typeof ctx.fs?.readBytes !== 'function') {
    bad('FS_UNAVAILABLE', 'the filesystem service is not available in this context')
  }
  let target
  try {
    target = await ctx.fs.resolve(path, { signal })
  } catch (error) {
    bad('PATH_UNRESOLVED', error?.message ?? `cannot resolve ${path}`)
  }

  const info = await ctx.fs.stat(target, signal).catch(() => undefined)
  if (info === undefined || info === null) bad('NOT_FOUND', `no such file: ${path}`)
  const kind = info.type ?? info.kind
  if (kind === 'directory') bad('NOT_A_FILE', `${path} is a directory`)

  try {
    return await ctx.fs.readBytes(target, signal, cfg.maxImageBytes)
  } catch (error) {
    const text = String(error?.message ?? error)
    if (/too large|exceeds|MAX_BYTES|maxBytes/i.test(text)) {
      bad('IMAGE_TOO_LARGE', `the file exceeds ${cfg.maxImageBytes} bytes`)
    }
    bad('READ_FAILED', text || `cannot read ${path}`)
  }
}

/** Refuse before downloading when the active route cannot accept images. */
async function routeCannotSeeImages(ctx, exec) {
  const llm = ctx.get?.('llm')
  if (!llm || typeof llm.resolveModelInfo !== 'function') return undefined

  let provider
  let model
  try {
    const header = exec?.agent?.session?.requestHeader?.()
    provider = header?.config?.provider ?? exec?.agent?.options?.provider
    model = header?.config?.model ?? exec?.agent?.options?.model
  } catch {
    return undefined
  }
  if (!provider || !model) return undefined

  try {
    const info = await llm.resolveModelInfo(provider, model, exec?.signal)
    const active = info?.active ?? info
    const modalities = active?.inputModalities
    if (Array.isArray(modalities) && !modalities.includes('image')) {
      return `model "${model}" does not declare image input; switch to an image-capable model to analyze images`
    }
  } catch {
    return undefined
  }
  return undefined
}

const SCREEN_KIND = 'screen'
const CLIPBOARD_KIND = 'clipboard'

const PS_PROLOGUE = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
].join('\r\n')

/** PowerShell body for a capture: the whole primary screen, or one rectangle. */
function screenScript(outPath, region) {
  const lines = [PS_PROLOGUE]
  if (region === undefined) {
    lines.push(
      '$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
      'if ($b -eq $null) { exit 43 }',
      '$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height',
      '$g = [System.Drawing.Graphics]::FromImage($bmp)',
      '$g.CopyFromScreen($b.X, $b.Y, 0, 0, (New-Object System.Drawing.Size $b.Width, $b.Height))',
    )
  } else {
    lines.push(
      `$bmp = New-Object System.Drawing.Bitmap ${region.width}, ${region.height}`,
      '$g = [System.Drawing.Graphics]::FromImage($bmp)',
      `$g.CopyFromScreen(${region.x}, ${region.y}, 0, 0, (New-Object System.Drawing.Size ${region.width}, ${region.height}))`,
    )
  }
  lines.push(
    `$bmp.Save('${outPath}', [System.Drawing.Imaging.ImageFormat]::Png)`,
    '$g.Dispose()',
    '$bmp.Dispose()',
    'exit 0',
  )
  return lines.join('\r\n')
}

/** PowerShell body for reading one bitmap off the clipboard. Exit 42 means "no bitmap". */
function clipboardScript(outPath) {
  return [
    PS_PROLOGUE,
    '$img = [System.Windows.Forms.Clipboard]::GetImage()',
    'if ($img -eq $null) { exit 42 }',
    `$img.Save('${outPath}', [System.Drawing.Imaging.ImageFormat]::Png)`,
    '$img.Dispose()',
    'exit 0',
  ].join('\r\n')
}

/**
 * Run one capture script and return the PNG bytes it wrote.
 *
 * stdio is ignored on purpose: the helper reports through its exit code and one
 * file, so no output pipe is ever opened (a pipe is exactly what a confined
 * environment refuses) and a chatty helper cannot flood the model.
 *
 * @param buildScript - receives the output path, returns the script body.
 * @param timeoutMs - hard limit on the helper process.
 * @returns the captured PNG bytes.
 */
function runCapture(buildScript, timeoutMs) {
  if (process.platform !== 'win32') {
    bad('UNSUPPORTED_PLATFORM', 'screen capture and clipboard reading are implemented for Windows only')
  }
  const dir = mkdtempSync(join(tmpdir(), 'dsh-vision-'))
  try {
    const scriptPath = join(dir, 'capture.ps1')
    const outPath = join(dir, 'capture.png')
    writeFileSync(scriptPath, buildScript(outPath), 'utf8')
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      { stdio: 'ignore', timeout: timeoutMs, windowsHide: true },
    )
    if (result.error) {
      bad('CAPTURE_FAILED', String(result.error?.message ?? result.error))
    }
    if (result.status === 42) {
      bad('CLIPBOARD_EMPTY', 'the clipboard does not hold a bitmap image; copy an image first')
    }
    if (result.status === 43) bad('NO_DISPLAY', 'no primary display is available')
    if (result.status !== 0) {
      bad('CAPTURE_FAILED', `the Windows capture helper exited with code ${result.status}`)
    }
    let bytes
    try {
      bytes = readFileSync(outPath)
    } catch {
      bad('CAPTURE_FAILED', 'the Windows capture helper produced no image file')
    }
    if (bytes.byteLength === 0) bad('CAPTURE_FAILED', 'the Windows capture helper produced an empty image')
    return bytes
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* temp cleanup is best-effort by design */
    }
  }
}

/** Validate the optional screenshot rectangle, given as four flat integer parameters. */
function parseRegion(args) {
  const raw = [args?.x, args?.y, args?.width, args?.height]
  const given = raw.filter((value) => value !== undefined && value !== null)
  if (given.length === 0) return undefined
  if (given.length !== 4) {
    bad('INVALID_ARGUMENT', 'a rectangle needs all four of x, y, width and height, or none of them')
  }
  if (!raw.every((value) => Number.isInteger(value))) {
    bad('INVALID_ARGUMENT', 'x, y, width and height must be integers')
  }
  const [x, y, width, height] = raw
  if (width <= 0 || height <= 0) bad('INVALID_ARGUMENT', 'width and height must be positive')
  if (width > 16384 || height > 16384) {
    bad('INVALID_ARGUMENT', 'width and height must be at most 16384')
  }
  return { x, y, width, height }
}

export function apply(ctx, rawConfig) {
  const cfg = resolveConfig(rawConfig)

  /** Rendered image references, keyed by attachment id. Bounded to avoid growth. */
  const pending = new Map()

  const remember = (id, attachment, focus) => {
    pending.set(id, { attachment, focus })
    while (pending.size > 32) {
      const oldest = pending.keys().next()
      if (oldest.done) break
      pending.delete(oldest.value)
    }
  }

  const makeRender = (label) => (value) => {
    if (!value.ok) {
      return [{ type: 'text', text: `${label} failed [${value.code}]: ${value.message}` }]
    }
    const entry = pending.get(value.attachmentId)
    if (!entry) {
      return [{ type: 'text', text: `${label}: image ${value.attachmentId} is no longer available` }]
    }
    const lines = [
      `<source>${value.source}</source>`,
      '<type>image</type>',
      '<content>',
      `${value.mediaType} image, ${value.width}x${value.height} px, ${value.bytes} bytes`,
      '</content>',
    ]
    if (entry.focus) lines.push(`<focus>${entry.focus}</focus>`)
    return [
      { type: 'text', text: lines.join('\n') },
      { type: 'image', attachment: entry.attachment },
    ]
  }

  const definition = {
    name: TOOL_NAME,
    description:
      'Load an image the user points at (filesystem path, http(s) URL, or base64 data: URL) into this conversation so you can see it directly. '
      + 'Returns the picture itself plus a short source envelope. Use it before answering anything about a picture, screenshot, chart or photo that you cannot already see; '
      + 'after it returns, read the image, then combine that reading with web_search/web_fetch when the answer needs outside facts.',
    parameters: {
      image: {
        type: 'string',
        required: true,
        description: 'Filesystem path, http(s) URL, or data:image/...;base64,... URL of one image.',
      },
      prompt: {
        type: 'string',
        description: 'Optional focus for this look, e.g. "extract the table" or "what does the error say". It does not replace your own reading of the image.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        // The enforced JSON Schema subset accepts `required` only on object
        // nodes, as an array of property names; a per-property `required: true`
        // is rejected at activation (`JsonSchemaError`).
        required: ['ok', 'source', 'kind'],
        properties: {
          ok: { type: 'boolean' },
          source: { type: 'string' },
          kind: { type: 'string', enum: [LOCAL, URL_KIND, DATA] },
          mediaType: { type: 'string' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          bytes: { type: 'integer' },
          attachmentId: { type: 'string' },
          code: { type: 'string' },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => makeRender(TOOL_NAME)(value),
      presentationMeta: (_args, value) => ({ source: value.source }),
    },
    timeoutMs: cfg.timeoutMs + 15000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const requested = typeof args?.image === 'string' ? args.image.trim() : ''
      if (requested.length === 0) {
        return failure('INVALID_ARGUMENT', 'image must be a non-empty string', { kind: LOCAL })
      }

      const kind = classifyInput(requested)

      const blocked = await routeCannotSeeImages(ctx, exec)
      if (blocked) return failure('IMAGE_UNSUPPORTED_MODEL', blocked, { source: requested, kind })

      let data
      let declaredType
      try {
        if (kind === DATA) {
          const decoded = decodeDataUrl(requested)
          data = decoded.data
          declaredType = decoded.declared
        } else if (kind === URL_KIND) {
          data = await download(requested, cfg, exec?.signal)
        } else {
          data = await readLocal(ctx, requested, cfg, exec?.signal)
        }
      } catch (error) {
        if (error instanceof Problem) {
          return failure(error.code, error.message, { source: requested, kind })
        }
        return failure('INTERNAL_ERROR', String(error?.message ?? error), { source: requested, kind })
      }

      const sniffed = sniffMediaType(data)
      if (!sniffed) {
        return failure(
          'UNRECOGNIZED_IMAGE_FORMAT',
          'the bytes are not a PNG, JPEG, GIF or WebP image',
          { source: requested, kind },
        )
      }
      if (declaredType && declaredType !== sniffed) {
        return failure(
          'MEDIA_TYPE_MISMATCH',
          `the data: URL declares ${declaredType} but the bytes are ${sniffed}`,
          { source: requested, kind },
        )
      }
      if (data.byteLength > cfg.maxImageBytes) {
        return failure('IMAGE_TOO_LARGE', `the image exceeds ${cfg.maxImageBytes} bytes`, { source: requested, kind })
      }

      const name = kind === LOCAL ? baseName(requested) : kind === URL_KIND ? baseName(new URL(requested).pathname) : 'pasted-image'

      let ref
      try {
        ref = await ctx.attachments.saveImage({ data, mediaType: sniffed, name })
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'ATTACHMENT_WRITE_FAILED'
        const hint = ATTACHMENT_CODE_HINTS[code] ?? String(error?.message ?? error)
        return failure(code, hint, { source: requested, kind })
      }

      const focus = typeof args?.prompt === 'string' && args.prompt.trim().length > 0
        ? args.prompt.trim()
        : undefined

      remember(ref.attachmentId, ref, focus)

      return {
        ok: true,
        source: requested,
        kind,
        mediaType: ref.mediaType ?? sniffed,
        width: ref.width,
        height: ref.height,
        bytes: ref.bytes ?? data.byteLength,
        attachmentId: String(ref.attachmentId),
      }
    },
  }

  const focusOf = (args) => (typeof args?.prompt === 'string' && args.prompt.trim().length > 0
    ? args.prompt.trim()
    : undefined)

  /** Turn a thrown Problem, an AttachmentError or anything else into a visible result. */
  const fromError = (error, source, kind) => {
    if (error instanceof Problem) return failure(error.code, error.message, { source, kind })
    const code = typeof error?.code === 'string' ? error.code : 'INTERNAL_ERROR'
    const hint = ATTACHMENT_CODE_HINTS[code] ?? String(error?.message ?? error)
    return failure(code, hint, { source, kind })
  }

  const commitCaptured = async (bytes, name) => {
    const sniffed = sniffMediaType(bytes)
    if (!sniffed) {
      bad('UNRECOGNIZED_IMAGE_FORMAT', 'the captured bytes are not a PNG, JPEG, GIF or WebP image')
    }
    if (bytes.byteLength > cfg.maxImageBytes) {
      bad('IMAGE_TOO_LARGE', `the capture exceeds ${cfg.maxImageBytes} bytes`)
    }
    const ref = await ctx.attachments.saveImage({ data: bytes, mediaType: sniffed, name })
    return { ref, sniffed }
  }

  const captureOutput = (label, kind) => ({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['ok', 'source', 'kind'],
      properties: {
        ok: { type: 'boolean' },
        source: { type: 'string' },
        kind: { type: 'string', enum: [kind] },
        mediaType: { type: 'string' },
        width: { type: 'integer' },
        height: { type: 'integer' },
        bytes: { type: 'integer' },
        attachmentId: { type: 'string' },
        code: { type: 'string' },
        message: { type: 'string' },
      },
    },
    render: (_args, value) => makeRender(label)(value),
    presentationMeta: (_args, value) => ({ source: value.source }),
  })

  const okResult = (kind, source, ref, sniffed, bytes) => ({
    ok: true,
    source,
    kind,
    mediaType: ref.mediaType ?? sniffed,
    width: ref.width,
    height: ref.height,
    bytes: ref.bytes ?? bytes.byteLength,
    attachmentId: String(ref.attachmentId),
  })

  const clipboardDefinition = {
    name: 'vision_clipboard',
    description:
      'Read one bitmap image from the system clipboard and load it into this conversation so you can see it. '
      + 'Use when the picture is on the clipboard (the user copied or pasted a screenshot) rather than at a path or URL. '
      + 'Clipboard text is not returned and the clipboard itself is left untouched.',
    parameters: {
      prompt: {
        type: 'string',
        description: 'Optional focus for this look, e.g. "what does the error say". It does not replace your own reading of the image.',
      },
    },
    output: captureOutput('vision_clipboard', CLIPBOARD_KIND),
    timeoutMs: cfg.timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const blocked = await routeCannotSeeImages(ctx, exec)
      if (blocked) {
        return failure('IMAGE_UNSUPPORTED_MODEL', blocked, { source: 'clipboard', kind: CLIPBOARD_KIND })
      }
      try {
        const bytes = runCapture(clipboardScript, cfg.timeoutMs)
        const { ref, sniffed } = await commitCaptured(bytes, 'clipboard.png')
        remember(ref.attachmentId, ref, focusOf(args))
        return okResult(CLIPBOARD_KIND, 'clipboard', ref, sniffed, bytes)
      } catch (error) {
        return fromError(error, 'clipboard', CLIPBOARD_KIND)
      }
    },
  }

  const screenshotDefinition = {
    name: 'screenshot',
    description:
      'Capture the screen (the whole primary display by default, or one rectangle) and load the picture into this conversation so you can see it. '
      + 'Use when the user wants you to look at what is on their screen right now. '
      + 'The capture happens once, immediately; nothing keeps recording afterwards.',
    parameters: {
      x: {
        type: 'integer',
        description: 'Left edge of the rectangle, in virtual-screen pixels. Give all four of x, y, width, height — or none of them for the whole primary display.',
      },
      y: { type: 'integer', description: 'Top edge of the rectangle.' },
      width: { type: 'integer', description: 'Rectangle width in pixels.' },
      height: { type: 'integer', description: 'Rectangle height in pixels.' },
      prompt: {
        type: 'string',
        description: 'Optional focus for this look, e.g. "read the dialog box". It does not replace your own reading of the image.',
      },
    },
    output: captureOutput('screenshot', SCREEN_KIND),
    timeoutMs: cfg.timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const blocked = await routeCannotSeeImages(ctx, exec)
      if (blocked) return failure('IMAGE_UNSUPPORTED_MODEL', blocked, { source: 'screen', kind: SCREEN_KIND })

      let region
      try {
        region = parseRegion(args)
      } catch (error) {
        return fromError(error, 'screen', SCREEN_KIND)
      }
      const source = region === undefined
        ? 'screen'
        : `screen:${region.x},${region.y},${region.width}x${region.height}`

      try {
        const bytes = runCapture((outPath) => screenScript(outPath, region), cfg.timeoutMs)
        const { ref, sniffed } = await commitCaptured(bytes, 'screenshot.png')
        remember(ref.attachmentId, ref, focusOf(args))
        return okResult(SCREEN_KIND, source, ref, sniffed, bytes)
      } catch (error) {
        return fromError(error, source, SCREEN_KIND)
      }
    },
  }

  ctx.effect(() => ctx.tools.register(definition))
  ctx.effect(() => ctx.tools.register(clipboardDefinition))
  ctx.effect(() => ctx.tools.register(screenshotDefinition))
}

export const name = 'vision-bridge'
export const inject = ['tools', 'fs', 'attachments']
