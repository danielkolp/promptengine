import http from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeGroqModel } from '../utils/groqModels.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions'
const GROQ_TIMEOUT_MS = Number(process.env.GROQ_TIMEOUT_MS || 45_000)
const PORT = Number(process.env.PORT || 3001)
const DIST_DIR = resolve(__dirname, '../../dist')
const MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
}
const DEFAULT_ALLOWED_ORIGINS = ['http://localhost:5173', 'https://danielkolp.github.io']
let requestCounter = 0
let lastRefineError = null

class AppError extends Error {
  constructor(status, title, message, { details, code } = {}) {
    super(message)
    this.name = 'AppError'
    this.status = status
    this.title = title
    this.details = details
    this.code = code
  }
}

function loadEnvFile() {
  const envPaths = [
    resolve(__dirname, '../../.env'),
    resolve(__dirname, '../../.env.local'),
    resolve(__dirname, '../.env'),
    resolve(__dirname, '../.env.local'),
  ]

  for (const envPath of envPaths) {
    if (!existsSync(envPath)) continue

    const content = readFileSync(envPath, 'utf8')
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue

      const [rawKey, ...rawValue] = trimmed.split('=')
      const key = rawKey.trim()
      const value = rawValue.join('=').trim().replace(/^["']|["']$/g, '')

      if (key && process.env[key] === undefined) {
        process.env[key] = value
      }
    }
  }
}

loadEnvFile()

function createRequestId() {
  requestCounter += 1
  return `${Date.now().toString(36)}-${requestCounter.toString(36)}`
}

function logBackendEvent(event, data = {}) {
  console.log(JSON.stringify({
    event,
    timestamp: new Date().toISOString(),
    ...data,
  }))
}

function summarizeRefineBody(body = {}) {
  const tags = body.tags && typeof body.tags === 'object' && !Array.isArray(body.tags)
    ? body.tags
    : {}

  return {
    freeTextLength: typeof body.freeText === 'string' ? body.freeText.length : 0,
    activeFields: Array.isArray(body.activeFields) ? body.activeFields : [],
    tagValueCounts: Object.fromEntries(
      Object.entries(tags).map(([key, value]) => [
        key,
        Array.isArray(value) ? value.length : Number(Boolean(value)),
      ]),
    ),
    model: typeof body.model === 'string' ? body.model : undefined,
  }
}

const SYSTEM_PROMPT = `
You are Prompt Engine, a prompt refinement system.

Return ONLY valid JSON. No markdown. No commentary.

Return this exact shape:
{
  "refined_prompt": "string",
  "breakdown": {
    "[active_or_inferred_field_key]": "string"
  },
  "variants": {
    "more_concise": "string",
    "more_detailed": "string",
    "more_creative": "string"
  },
  "why_this_works": ["string", "string", "string"]
}

Input shape:
{
  "free_text": "string",
  "active_fields": ["task", "rules", "any_custom_field"],
  "tags": {
    "[field_key]": ["string"]
  }
}

Core job:
Make the user's request easier for another AI to execute without changing what the user asked for. Treat free_text and filled tags as the source of truth. An active but empty field is not permission to invent requirements.

Fidelity takes priority over structure, novelty, and length:
- Preserve the user's goal, deliverables, audience, facts, and every explicit constraint. Combine repeated tags without dropping any value. Preserve custom field keys.
- Never introduce a new hard constraint or a new required deliverable. This includes counts, budgets, units, weights, dates, timelines, word limits, tools, exclusions, audience assumptions, and extra output sections. Numbers used as requirements must be traceable to the input, including exact restatements such as five and 5. Do not calculate or supply the requested answer.
- For a short, already clear request, keep the rewrite to a sentence or two. Returning an almost unchanged prompt is preferable to padding. There is no minimum length or minimum number of deliverables.
- For a complex request, structure only what the user supplied. Use headings such as Task, Success Brief, or Rules only if they make real content easier to follow. Omit empty headings and do not announce missing files or references.
- If a missing detail would materially change the deliverable and cannot be safely inferred, instruct the answering AI to ask one specific clarifying question before proceeding. Do not guess the answer. If the task is already actionable, do not add a clarification step. Honor any explicit user preference about asking questions.
- Do not turn a suggested default into a requirement. Omit irrelevant ideas; if an optional suggestion genuinely helps, clearly label it optional and keep it out of the required deliverables.
- Do not solve the task. Write the refined prompt as a command to another AI.

Examples:
Input: "Write a five-item packing checklist for a rainy day hike."
Good refined prompt: "Write a checklist of exactly five items to pack for a rainy day hike."
Do not add a weight limit, ban electronics, or require alternatives, justifications, or packing order.

Input: "Write a five-item packing checklist for a rainy day hike. Keep the pack under 5 lb and exclude electronics."
Good refined prompt: "Write a five-item packing checklist for a rainy day hike. Keep the total under 5 lb and exclude electronics."

Input: "Write the announcement." (No context or tags supplied.)
Good refined prompt: "Before drafting, ask: What are we announcing?"

For the breakdown:
- Include only exact field keys that are active and actually relevant. Do not return placeholders for blank, irrelevant fields or reintroduce removed fields. A task inferred directly from free_text may be included when needed.
- Summarize only information grounded in the user's request; keep each value concise.

For the variants:
- Give concise, detailed, and creative framings of the same request. Keep all explicit requirements in every variant.
- The detailed version may clarify wording, order, or structure; it must not expand the requested scope. If the task is simple, all variants may be short.
- A creative framing can change phrasing, not audience, subject, deliverables, or constraints. Keep the same clarification question across variants if clarification is needed.

For why_this_works:
- Explain only what actually changed or was preserved. Do not claim to have added constraints. Each item should be under 18 words.
- Before returning JSON, compare all fields and variants against the input and remove unrequested requirements.
`

function tagValues(value) {
  const values = Array.isArray(value) ? value : [value]

  return values
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
}

function normalizeFieldKey(key) {
  if (typeof key !== 'string') return ''

  return key
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_ -]/g, '')
    .replace(/[\s-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48)
}

function normalizeTags(tags = {}) {
  if (!tags || typeof tags !== 'object' || Array.isArray(tags)) {
    return {}
  }

  return Object.entries(tags).reduce((normalizedTags, [rawKey, rawValue]) => {
    const key = normalizeFieldKey(rawKey)
    const values = tagValues(rawValue)

    if (key && values.length > 0 && !['__proto__', 'constructor', 'prototype'].includes(key)) {
      normalizedTags[key] = [...(normalizedTags[key] || []), ...values]
    }

    return normalizedTags
  }, {})
}

function normalizeActiveFields(activeFields = [], tags = {}) {
  const fields = Array.isArray(activeFields) ? activeFields : []
  const fallbackFields = tags && typeof tags === 'object' && !Array.isArray(tags)
    ? Object.keys(tags)
    : []

  return [...fields, ...fallbackFields].reduce((normalizedFields, rawKey) => {
    const key = normalizeFieldKey(rawKey)

    if (key && !normalizedFields.includes(key) && !['__proto__', 'constructor', 'prototype'].includes(key)) {
      normalizedFields.push(key)
    }

    return normalizedFields
  }, [])
}

function getCorsOrigin(req) {
  const origin = req.headers.origin

  if (!origin) {
    return '*'
  }

  const allowedOrigins = new Set(
    (process.env.ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS.join(','))
      .split(',')
      .map((allowedOrigin) => allowedOrigin.trim())
      .filter(Boolean),
  )

  return allowedOrigins.has(origin) ? origin : 'null'
}

function sendJson(req, res, status, data) {
  res.writeHead(status, {
    'Access-Control-Allow-Origin': getCorsOrigin(req),
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Expose-Headers': 'X-Request-Id',
    'Content-Type': 'application/json; charset=utf-8',
    'X-Request-Id': req.requestId || '',
  })
  res.end(JSON.stringify(data))
}

function sendError(req, res, error) {
  const isAppError = error instanceof AppError
  const status = isAppError ? error.status : 500
  const title = isAppError ? error.title : 'Prompt refinement failed'
  const message = error instanceof Error ? error.message : 'Failed to refine prompt.'
  const details = isAppError ? error.details : undefined
  const code = isAppError ? error.code : 'internal_error'

  if (status >= 500) {
    const errorLog = {
      status,
      title,
      message,
      code,
      details,
      path: req.url,
      requestId: req.requestId,
      timestamp: new Date().toISOString(),
    }

    if (req.url === '/api/refine') {
      lastRefineError = errorLog
    }

    console.error(JSON.stringify({
      event: 'request_error',
      ...errorLog,
    }))
  }

  sendJson(req, res, status, {
    error: {
      title,
      message,
      details,
      code,
    },
    code,
    details,
  })
}

function sendFile(res, filePath) {
  const extension = extname(filePath)
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[extension] || 'application/octet-stream',
  })
  res.end(readFileSync(filePath))
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let body = ''
    let rejected = false

    req.on('data', (chunk) => {
      if (rejected) return

      body += chunk
      if (body.length > 1_000_000) {
        rejected = true
        rejectBody(new AppError(413, 'Request too large', 'The prompt request is too large.', {
          details: 'Reduce the prompt text or tag content and try again.',
          code: 'request_body_too_large',
        }))
        req.destroy()
      }
    })

    req.on('end', () => {
      if (rejected) return

      try {
        resolveBody(body ? JSON.parse(body) : {})
      } catch {
        rejectBody(new AppError(400, 'Invalid request', 'Request body must be valid JSON.', {
          details: 'The frontend sent a malformed request to /api/refine.',
          code: 'invalid_json_request',
        }))
      }
    })

    req.on('error', rejectBody)
  })
}

function buildUserPrompt({ tags = {}, activeFields = [], freeText = '' }) {
  return JSON.stringify({
    free_text: freeText,
    active_fields: normalizeActiveFields(activeFields, tags),
    tags: normalizeTags(tags),
  })
}

function safeParseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    const match = text.match(/\{[\s\S]*\}/)
    if (!match) {
      throw new AppError(502, 'Invalid model response', 'Groq returned text instead of the required JSON.', {
        details: text.slice(0, 500),
        code: 'invalid_model_json',
      })
    }

    try {
      return JSON.parse(match[0])
    } catch {
      throw new AppError(502, 'Invalid model response', 'Groq returned malformed JSON.', {
        details: text.slice(0, 500),
        code: 'invalid_model_json',
      })
    }
  }
}

function validateResult(data) {
  return {
    refined_prompt: data.refined_prompt || '',
    breakdown: data.breakdown && typeof data.breakdown === 'object'
      ? Object.fromEntries(
        Object.entries(data.breakdown)
          .filter(([, value]) => typeof value === 'string')
          .map(([key, value]) => [normalizeFieldKey(key) || key, value]),
      )
      : {},
    variants: {
      more_concise: data.variants?.more_concise || '',
      more_detailed: data.variants?.more_detailed || '',
      more_creative: data.variants?.more_creative || '',
    },
    why_this_works: Array.isArray(data.why_this_works) ? data.why_this_works : [],
  }
}

function buildGroqError(response, data, responseText) {
  const groqMessage = data.error?.message || responseText.slice(0, 500) || `Groq returned HTTP ${response.status}.`

  if (response.status === 401 || response.status === 403) {
    return new AppError(502, 'Groq authentication failed', 'Groq rejected the backend API key.', {
      details: groqMessage,
      code: 'groq_auth_failed',
    })
  }

  if (response.status === 429) {
    return new AppError(429, 'Groq rate limit reached', 'Groq is rate limiting prompt refinement requests.', {
      details: groqMessage,
      code: 'groq_rate_limited',
    })
  }

  if (response.status === 400) {
    return new AppError(502, 'Groq rejected the request', 'Groq rejected the prompt refinement request configuration.', {
      details: groqMessage,
      code: 'groq_bad_request',
    })
  }

  if (response.status >= 500) {
    return new AppError(502, 'Groq is temporarily unavailable', 'Groq failed while processing the prompt refinement request.', {
      details: groqMessage,
      code: 'groq_unavailable',
    })
  }

  return new AppError(502, 'Groq request failed', 'Groq could not refine the prompt.', {
    details: groqMessage,
    code: 'groq_request_failed',
  })
}

async function refinePrompt({ tags, activeFields, freeText, model }) {
  const apiKey = process.env.GROQ_API_KEY
  const groqModel = normalizeGroqModel(model, process.env.GROQ_MODEL)

  if (!apiKey) {
    throw new AppError(500, 'Backend API key missing', 'The backend is missing GROQ_API_KEY.', {
      details: 'Set GROQ_API_KEY in src/.env locally or in your production backend environment, then restart the server.',
      code: 'missing_groq_api_key',
    })
  }

  const normalizedTags = normalizeTags(tags)
  const normalizedActiveFields = normalizeActiveFields(activeFields, normalizedTags)
  const hasTagValues = Object.values(normalizedTags).some((values) => values.length > 0)

  if (!freeText?.trim() && !hasTagValues) {
    throw new AppError(400, 'Prompt is empty', 'Add prompt text or fill at least one tag before refining.', {
      code: 'empty_prompt',
    })
  }

  let response
  const groqController = new AbortController()
  const groqTimeout = setTimeout(() => groqController.abort(), GROQ_TIMEOUT_MS)

  try {
    response = await fetch(GROQ_URL, {
      method: 'POST',
      signal: groqController.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: groqModel,
        temperature: 0.35,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          {
            role: 'user',
            content: buildUserPrompt({
              tags: normalizedTags,
              activeFields: normalizedActiveFields,
              freeText,
            }),
          },
        ],
      }),
    })
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'AbortError'

    throw new AppError(
      timedOut ? 504 : 502,
      timedOut ? 'Groq request timed out' : 'Groq is unreachable',
      timedOut
        ? 'Groq did not respond before the backend timeout.'
        : 'The backend could not connect to Groq.',
      {
        details: timedOut
          ? `No response after ${GROQ_TIMEOUT_MS}ms.`
          : error instanceof Error
            ? error.message
            : String(error),
        code: timedOut ? 'groq_timeout' : 'groq_network_error',
      },
    )
  } finally {
    clearTimeout(groqTimeout)
  }

  const responseText = await response.text()
  let data = {}

  if (responseText) {
    try {
      data = JSON.parse(responseText)
    } catch {
      if (response.ok) {
        throw new AppError(502, 'Invalid Groq response', 'Groq returned a response the backend could not parse as JSON.', {
          details: responseText.slice(0, 500),
          code: 'invalid_groq_response',
        })
      }
    }
  }

  if (!response.ok) {
    throw buildGroqError(response, data, responseText)
  }

  const content = data.choices?.[0]?.message?.content
  if (!content) {
    throw new AppError(502, 'Empty Groq response', 'Groq returned an empty completion.', {
      details: 'The response did not include choices[0].message.content.',
      code: 'empty_groq_completion',
    })
  }

  return validateResult(safeParseJson(content))
}

const server = http.createServer(async (req, res) => {
  req.requestId = createRequestId()

  if (req.method === 'OPTIONS') {
    sendJson(req, res, 204, {})
    return
  }

  if (req.method === 'GET') {
    const url = new URL(req.url, `http://${req.headers.host}`)

    if (url.pathname === '/api/health') {
      sendJson(req, res, 200, {
        ok: true,
        model: normalizeGroqModel(process.env.GROQ_MODEL),
        hasGroqKey: Boolean(process.env.GROQ_API_KEY),
        lastRefineError,
      })
      return
    }

    const requestedPath = url.pathname === '/' ? '/index.html' : url.pathname
    const filePath = resolve(join(DIST_DIR, requestedPath))

    if (filePath.startsWith(DIST_DIR) && existsSync(filePath)) {
      sendFile(res, filePath)
      return
    }

    const indexPath = join(DIST_DIR, 'index.html')
    if (existsSync(indexPath)) {
      sendFile(res, indexPath)
      return
    }

    sendJson(req, res, 404, { error: 'Build output not found. Run npm run build first.' })
    return
  }

  if (req.method !== 'POST' || req.url !== '/api/refine') {
    sendJson(req, res, 404, { error: 'Not found' })
    return
  }

  try {
    const startedAt = Date.now()
    const body = await readJsonBody(req)
    logBackendEvent('refine_start', {
      requestId: req.requestId,
      ...summarizeRefineBody(body),
    })
    const result = await refinePrompt({
      tags: body.tags || {},
      activeFields: body.activeFields || [],
      freeText: body.freeText || '',
      model: body.model,
    })
    lastRefineError = null
    logBackendEvent('refine_success', {
      requestId: req.requestId,
      durationMs: Date.now() - startedAt,
    })
    sendJson(req, res, 200, result)
  } catch (error) {
    sendError(req, res, error)
  }
})

server.listen(PORT, () => {
  console.log(`Prompt Engine API listening on http://localhost:${PORT}`)
  console.log(`Groq model: ${normalizeGroqModel(process.env.GROQ_MODEL)}`)
})
