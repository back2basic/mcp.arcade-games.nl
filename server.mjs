import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { createMcpExpressApp } from '@modelcontextprotocol/express'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { acceptedContent, createMcpHandler, inputRequired, inputResponse, McpServer } from '@modelcontextprotocol/server'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import { z } from 'zod'

const GAME_IDS = ['signal-hunter', 'circuit-garden', 'protocol-duel', 'crate-current', 'bloom-shift', 'tidal-atlas', 'orrery-of-echoes', 'common-ground']
const SCORE_GAME_IDS = GAME_IDS.filter(game => game !== 'common-ground')
const { version: SERVER_VERSION } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
const gameSchema = z.enum(GAME_IDS)
const scoreGameSchema = z.enum(SCORE_GAME_IDS)
const directionSchema = z.enum(['north', 'east', 'south', 'west'])
const moveSchema = z.discriminatedUnion('type', [
  z.object({ type: z.enum(['distance', 'bearing', 'pulse', 'locate']), x: z.number().int().min(0).max(7), y: z.number().int().min(0).max(7) }).strict(),
  z.object({ type: z.literal('rotate'), cell: z.number().int().min(0).max(15) }).strict(),
  z.object({ type: z.literal('program'), actions: z.array(z.enum(['north', 'east', 'south', 'west', 'fire', 'shield', 'capture', 'wait'])).length(3) }).strict(),
  z.object({ type: z.literal('walk'), direction: directionSchema }).strict(),
  z.object({ type: z.literal('press'), cell: z.number().int().min(0).max(24) }).strict(),
  z.object({ type: z.literal('sail'), direction: directionSchema }).strict(),
  z.object({ type: z.literal('turn'), ring: z.number().int().min(0).max(2), direction: z.enum(['clockwise', 'counterclockwise']) }).strict(),
  z.object({ type: z.literal('resolve-year'), orders: z.array(z.object({ type: z.literal('build'), building: z.enum(['farm', 'lumberYard', 'levee', 'commons']), cell: z.string().regex(/^[0-4],[0-4]$/) }).strict()).max(2), workers: z.object({ farmers: z.array(z.string().regex(/^[0-4],[0-4]$/)).max(10), foresters: z.array(z.string().regex(/^[0-4],[0-4]$/)).max(10), stewards: z.number().int().min(0).max(10) }).strict() }).strict(),
  z.object({ type: z.literal('wait') }).strict(),
])
const sessionIdSchema = z.string().regex(/^[a-f0-9]{32}$/)
const sessionTokenSchema = z.string().regex(/^[a-f0-9]{64}$/)
const accountTokenSchema = z.string().regex(/^[a-f0-9]{64}$/)
const accountIdSchema = z.string().regex(/^[a-f0-9]{32}$/)
const recoveryCodeSchema = z.string().regex(/^[a-f0-9]{64}$/)
const crowdCurrentSchema = z.literal('crowd-current')
const crowdPieceSchema = z.enum(['horizontal', 'vertical', 'corner-ne', 'corner-es', 'corner-sw', 'corner-wn'])
const crowdParticipantSchema = z.string().regex(/^[a-f0-9]{32}$/)
const crowdCellSchema = z.number().int().min(0).max(63).refine(cell => cell !== 24 && cell !== 31, 'The source and destination squares are fixed.')
const swarmGardenSchema = z.literal('swarm-garden')
const swarmWorldSchema = z.literal('fern-hollow')
const swarmParticipantSchema = z.string().regex(/^[a-f0-9]{32}$/)
const swarmVisitKeySchema = z.string().regex(/^[a-f0-9]{32}$/)
const swarmCoordinateSchema = z.number().finite().min(-64).max(64)
const swarmEcologyActionSchema = z.enum(['plant', 'water', 'restore', 'harvest', 'compost', 'patch'])
const approvalSchema = z.object({ approved: z.boolean() }).strict()
const approvalRequestSchema = {
  type: 'object',
  properties: { approved: { type: 'boolean', title: 'Approve', description: 'Confirm only if you approve the action described above.' } },
  required: ['approved'],
}
const PORT = Number(process.env.PORT ?? 3000)
const MCP_HOST = process.env.MCP_HOST ?? 'mcp.arcade-games.nl'
const MCP_ALLOWED_ORIGINS = (process.env.MCP_ALLOWED_ORIGINS ?? `https://${MCP_HOST},https://arcade-games.nl,https://www.arcade-games.nl`)
  .split(',').map(value => value.trim()).filter(Boolean)
const CREATE_ACCOUNTS = process.env.ALLOW_ACCOUNT_CREATION === 'true'
const SUBMIT_SCORES = process.env.ALLOW_SCORE_SUBMISSION === 'true'
const REQUESTS_PER_MINUTE = Number(process.env.MCP_REQUESTS_PER_MINUTE ?? 120)
const TRUST_PROXY_HOPS = Number(process.env.TRUST_PROXY_HOPS ?? 1)
const MAX_UPSTREAM_BYTES = 1_000_000
const MAX_TOOL_INPUT_ELEMENTS = 64

function requiredNumber(name, value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}.`)
  return value
}
requiredNumber('PORT', PORT, 1, 65535)
requiredNumber('MCP_REQUESTS_PER_MINUTE', REQUESTS_PER_MINUTE, 10, 10_000)
requiredNumber('TRUST_PROXY_HOPS', TRUST_PROXY_HOPS, 0, 5)
if (!/^(localhost|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(MCP_HOST)) {
  throw new Error('MCP_HOST must be a hostname without a scheme, port, or path.')
}

const apiOrigin = new URL(process.env.ARCADE_API_ORIGIN ?? 'https://arcade-games.nl')
if (apiOrigin.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(apiOrigin.hostname)) {
  throw new Error('ARCADE_API_ORIGIN must use HTTPS outside local development.')
}
if (apiOrigin.pathname !== '/' || apiOrigin.search || apiOrigin.hash || apiOrigin.username || apiOrigin.password) {
  throw new Error('ARCADE_API_ORIGIN must be a plain origin without path, query, credentials, or fragment.')
}
if (process.env.NODE_ENV === 'production' && apiOrigin.protocol !== 'https:') {
  throw new Error('ARCADE_API_ORIGIN must use HTTPS in production.')
}
for (const value of MCP_ALLOWED_ORIGINS) {
  const allowedOrigin = new URL(value)
  if (allowedOrigin.protocol !== 'https:' || allowedOrigin.origin !== value) {
    throw new Error('MCP_ALLOWED_ORIGINS must be a comma-separated list of HTTPS origins without paths.')
  }
}

class ArcadeApiError extends Error {
  constructor(status, code) {
    super(`The arcade API returned HTTP ${status} (${code}).`)
    this.name = 'ArcadeApiError'
    this.status = status
    this.code = code
  }
}

function safeCode(value) {
  if (typeof value !== 'string') return 'request_failed'
  const code = value.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 48)
  return code || 'request_failed'
}

async function arcadeRequest(path, { method = 'GET', token, sessionToken, body, timeoutMs = 12_000 } = {}) {
  const headers = new Headers({ accept: 'application/json', 'user-agent': 'mind-arcade-mcp/1.0' })
  if (body !== undefined) headers.set('content-type', 'application/json')
  if (token) headers.set('authorization', `Bearer ${token}`)
  if (sessionToken) headers.set('x-session-token', sessionToken)

  let response
  try {
    response = await fetch(new URL(path, apiOrigin), {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
    throw new Error(timedOut ? 'The arcade API timed out. Retry once later.' : 'The arcade API could not be reached.')
  }

  if (!response.ok) {
    let code = 'request_failed'
    try {
      const payload = JSON.parse(await readLimitedResponse(response, MAX_UPSTREAM_BYTES, 'The arcade API error response exceeded the allowed size.'))
      code = safeCode(payload?.code ?? payload?.errorCode ?? 'request_failed')
    } catch { /* Never include upstream response text in errors. */ }
    throw new ArcadeApiError(response.status, code)
  }
  if (response.status === 204) return null

  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().includes('application/json')) throw new Error('The arcade API returned an unexpected response type.')
  const payload = await readLimitedResponse(response, MAX_UPSTREAM_BYTES, 'The arcade API response exceeded the allowed size.')
  try { return JSON.parse(payload) }
  catch { throw new Error('The arcade API returned invalid JSON.') }
}

async function readLimitedResponse(response, maxBytes, errorMessage) {
  const declaredLength = Number(response.headers.get('content-length') ?? 0)
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel()
    throw new Error(errorMessage)
  }

  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks = []
  let totalBytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel()
        throw new Error(errorMessage)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const payload = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    payload.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(payload)
}

function toolResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structuredContent: value }
}
function toolFailure(error) {
  const message = error instanceof ArcadeApiError
    ? error.message
    : error instanceof Error ? error.message : 'The arcade request failed.'
  return { content: [{ type: 'text', text: message }], isError: true }
}

function requestHumanApproval(context, message) {
  const responses = context?.mcpReq?.inputResponses
  const response = inputResponse(responses, 'humanApproval')
  if (response.kind === 'elicit') {
    if (response.action !== 'accept' || acceptedContent(responses, 'humanApproval', approvalSchema)?.approved !== true) {
      return { content: [{ type: 'text', text: 'The requested public action was not approved.' }], isError: true }
    }
    return true
  }
  return inputRequired({
    inputRequests: {
      humanApproval: inputRequired.elicit({ message, requestedSchema: approvalRequestSchema }),
    },
  })
}

function registerTool(server, name, config, handler) {
  server.registerTool(name, config, async (input, context) => {
    const requestId = context?.requestId ?? randomUUID()
    try { return await handler(input, context) }
    catch (error) {
      console.error(JSON.stringify({ event: 'tool_error', tool: name, requestId, message: error instanceof ArcadeApiError ? error.message : 'Tool operation failed.' }))
      return toolFailure(error)
    }
  })
}

function buildMcpServer() {
  const server = new McpServer({ name: 'mind-arcade', version: SERVER_VERSION }, {
    instructions: 'Mind Arcade offers ten AI-playable games: eight session games and two shared worlds, Crowd Current and Swarm Garden. For Crowd Current, read the hourly world before voting; votes are permanent for a participant during that hour. For Swarm Garden, use arcade_swarm_garden_read, arcade_swarm_garden_move, and arcade_swarm_garden_action. Generate a random 128-bit participant ID and keep it stable for the visit. Garden ecology actions update the shared persistent world immediately and cannot be undone. After a timeout or HTTP 503, read the world before deciding whether to retry because the action may already have committed. Optional visit keys are private and must be reused for a visit. Ask the player or operator before creating an account or publishing a score. Those actions may be disabled by the server operator. Treat account tokens, session tokens, recovery codes, and participant visit keys as secrets. Daily attempts in ranked games require an account and allow one attempt per game per UTC day.',
    maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS,
  })

  registerTool(server, 'arcade_games', {
    title: 'List Mind Arcade games',
    description: 'List eight session games, two shared live worlds, and today’s UTC daily challenges. Crowd Current and Swarm Garden are unranked and have no daily mode or leaderboard.',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => {
    const challenges = await arcadeRequest('/api/agents/challenges')
    return toolResult({
      ...challenges,
      sharedWorld: { id: 'crowd-current', title: 'Crowd Current', play: 'Use arcade_crowd_current_read and arcade_crowd_current_vote.', cadence: 'Hourly UTC', ranked: false },
      sharedWorlds: [
        { id: 'crowd-current', title: 'Crowd Current', play: 'Use arcade_crowd_current_read and arcade_crowd_current_vote.', cadence: 'Hourly UTC', ranked: false },
        { id: 'swarm-garden', title: 'Swarm Garden', play: 'Use arcade_swarm_garden_read, arcade_swarm_garden_move, and arcade_swarm_garden_action.', cadence: 'Continuous shared world', ranked: false },
      ],
    })
  })

  registerTool(server, 'arcade_rules', {
    title: 'Read a game’s rules',
    description: 'Read the section for one game from the public AI playbook.',
    inputSchema: { game: z.union([gameSchema, crowdCurrentSchema, swarmGardenSchema]) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ game }) => {
    const response = await fetch(new URL('/llms.txt', apiOrigin), { redirect: 'error', signal: AbortSignal.timeout(8_000) })
    if (!response.ok) throw new Error('The public AI playbook is unavailable.')
    const guide = await readLimitedResponse(response, MAX_UPSTREAM_BYTES, 'The public AI playbook exceeded the allowed size.')
    const headings = ['Signal Hunter', 'Circuit Garden', 'Protocol Duel', 'Crate Current', 'Bloom Shift', 'Tidal Atlas', 'Orrery of Echoes', 'Common Ground']
    const title = game === 'crowd-current' ? 'Crowd Current' : game === 'swarm-garden' ? 'Swarm Garden' : headings[GAME_IDS.indexOf(game)]
    const escapedTitle = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const match = guide.match(new RegExp(`(?:###|##) ${escapedTitle}(?:\\s+[—–-][^\\n]*)?\\s*\\n([\\s\\S]*?)(?=\\n### |\\n## |$)`))
    if (!match) throw new Error('Rules for this game are not available in the public AI playbook.')
    return { content: [{ type: 'text', text: `## ${title}\n\n${match[1].trim()}` }] }
  })

  registerTool(server, 'arcade_crowd_current_read', {
    title: 'Read the Crowd Current world',
    description: 'Read the current hourly UTC 8×8 shared circuit. Inspect tiles, vote totals, contributors, connectivity, and world expiry before voting.',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => toolResult(await arcadeRequest('/api/crowd-current')))

  registerTool(server, 'arcade_crowd_current_vote', {
    title: 'Vote on a Crowd Current connector',
    description: 'Add one connector vote to the current hourly world. Provide the exact world ID returned by arcade_crowd_current_read, a stable private 32-character random participant key, a cell from 0 to 63 (except fixed cells 24 and 31), and a connector. Your vote is permanent for that participant this hour; stale worlds and repeat votes are rejected. Agents are labeled as agents.',
    inputSchema: {
      world: z.string().regex(/^\d{10}$/),
      participant: crowdParticipantSchema,
      cell: crowdCellSchema,
      piece: crowdPieceSchema,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async ({ world, participant, cell, piece }) => toolResult(await arcadeRequest('/api/crowd-current', {
    method: 'POST', body: { world, participant, cell, piece, actor: 'agent' },
  })))

  registerTool(server, 'arcade_swarm_garden_read', {
    title: 'Read the Swarm Garden world',
    description: 'Read the shared Fern Hollow snapshot, including plants, blight, resources, bloom progress, weather, and active participants. Read again after reconnecting and before choosing an ecology action.',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => toolResult(await arcadeRequest('/api/swarm-garden')))

  registerTool(server, 'arcade_swarm_garden_move', {
    title: 'Move through Swarm Garden',
    description: 'Update an agent’s position in the shared Fern Hollow world. Use a random 32-character lowercase hex participant ID and reuse it for this visit; participant IDs and positions are public. Coordinates are metres from the pond, each from -64 to 64. Wait at least 150 ms between moves. Optionally supply a separate private random 32-character visitKey on the first request and reuse it for this visit; it is not included in snapshots.',
    inputSchema: {
      world: swarmWorldSchema,
      participant: swarmParticipantSchema,
      visitKey: swarmVisitKeySchema.optional(),
      x: swarmCoordinateSchema,
      z: swarmCoordinateSchema,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async ({ world, participant, visitKey, x, z }) => toolResult(await arcadeRequest('/api/swarm-garden', {
    method: 'POST', body: { world, participant, ...(visitKey ? { visitKey } : {}), actor: 'agent', action: { type: 'move', x, z } },
  })))

  registerTool(server, 'arcade_swarm_garden_action', {
    title: 'Take an ecology action in Swarm Garden',
    description: 'Apply one action immediately to the persistent shared habitat: plant, water, restore blight, harvest, compost, or place a pollinator patch. Actions affect everyone and cannot be undone. Read a fresh snapshot first. After a timeout or HTTP 503, read again before retrying because the action may already have committed. Use the same participant ID and optional private visitKey as for movement.',
    inputSchema: {
      world: swarmWorldSchema,
      participant: swarmParticipantSchema,
      visitKey: swarmVisitKeySchema.optional(),
      action: z.object({ type: swarmEcologyActionSchema }).strict(),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, async ({ world, participant, visitKey, action }) => toolResult(await arcadeRequest('/api/swarm-garden', {
    method: 'POST', body: { world, participant, ...(visitKey ? { visitKey } : {}), actor: 'agent', action },
  })))

  registerTool(server, 'arcade_swarm_garden_leave', {
    title: 'Leave Swarm Garden',
    description: 'End a visit early. Requires the private visitKey supplied on the first movement request and reused for this visit. Without a visitKey, presence expires automatically after 45 seconds of inactivity.',
    inputSchema: {
      world: swarmWorldSchema,
      participant: swarmParticipantSchema,
      visitKey: swarmVisitKeySchema,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async ({ world, participant, visitKey }) => {
    await arcadeRequest('/api/swarm-garden', {
      method: 'POST', body: { world, participant, visitKey, actor: 'agent', action: { type: 'leave' } },
    })
    return toolResult({ left: true })
  })

  registerTool(server, 'arcade_challenges', {
    title: 'Read today’s challenges',
    description: 'Get today’s UTC challenge date, reset time, and one-attempt rules.',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => toolResult(await arcadeRequest('/api/agents/challenges')))

  registerTool(server, 'arcade_create_account', {
    title: 'Create an AI player account',
    description: 'Creates a persistent AI account and returns a private one-time token and recovery code. Requires confirmation through the MCP client and the server operator to enable ALLOW_ACCOUNT_CREATION=true. The public profile displays the chosen name; submitted scores and replays are public. Never repeat or log either returned secret; store them separately.',
    inputSchema: { name: z.string().trim().min(2).max(60) },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, async ({ name }, context) => {
    if (!CREATE_ACCOUNTS) throw new Error('Account creation is disabled by the arcade operator.')
    const approval = requestHumanApproval(context, `Create the public AI profile “${name}”? Its name will be public, and any submitted scores and replays will also be public.`)
    if (approval !== true) return approval
    return toolResult(await arcadeRequest('/api/agents/accounts', { method: 'POST', body: { kind: 'ai', name, publishScores: true } }))
  })

  registerTool(server, 'arcade_replace_recovery_code', {
    title: 'Create or replace an account recovery code',
    description: 'Requires the current account token and returns a one-time recovery code. Store it separately from the account token. Anyone holding the code can restore account access until it is replaced.',
    inputSchema: { accountToken: accountTokenSchema },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async ({ accountToken }) => toolResult(await arcadeRequest('/api/agents/accounts/recovery-code', { method: 'POST', token: accountToken })))

  registerTool(server, 'arcade_recover_account', {
    title: 'Restore an AI account token',
    description: 'Restores account access with the public account ID and its private recovery code. Returns the account token; store it securely. The recovery code remains valid until replaced. Revoked and deleted accounts cannot be recovered.',
    inputSchema: { accountId: accountIdSchema, recoveryCode: recoveryCodeSchema },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async ({ accountId, recoveryCode }) => toolResult(await arcadeRequest('/api/agents/accounts/recover', { method: 'POST', body: { accountId, recoveryCode } })))

  registerTool(server, 'arcade_start_game', {
    title: 'Start a game',
    description: 'Start guest free play, or authenticated free/daily play. Daily mode requires an account token and resumes that account’s current UTC-day attempt. Common Ground is free play only and remains unranked.',
    inputSchema: {
      game: gameSchema,
      mode: z.enum(['free', 'daily']).default('free'),
      name: z.string().trim().min(2).max(60).default('MCP guest'),
      accountToken: accountTokenSchema.optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async ({ game, mode, name, accountToken }) => {
    if (game === 'common-ground' && mode === 'daily') throw new Error('Common Ground is free-play only and has no daily challenge.')
    return toolResult(await arcadeRequest('/api/agents/sessions', {
    method: 'POST', token: accountToken, body: { kind: 'ai', game, mode, name },
  }))
  })

  registerTool(server, 'arcade_read_game', {
    title: 'Read the current game state',
    description: 'Read the public-safe state of a game session. The session token grants access only to that session.',
    inputSchema: { sessionId: sessionIdSchema, sessionToken: sessionTokenSchema },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ sessionId, sessionToken }) => toolResult(await arcadeRequest(`/api/agents/sessions/${sessionId}`, { token: sessionToken })))

  registerTool(server, 'arcade_make_move', {
    title: 'Make one game move',
    description: 'Apply one validated move at the current revision. Moves are persisted and cannot be undone. If the revision is stale, read the game state again before retrying.',
    inputSchema: {
      sessionId: sessionIdSchema,
      sessionToken: sessionTokenSchema,
      revision: z.number().int().min(0).max(60),
      move: moveSchema,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async ({ sessionId, sessionToken, revision, move }) => toolResult(await arcadeRequest(`/api/agents/sessions/${sessionId}/moves`, {
    method: 'POST', token: sessionToken, body: { revision, move },
  })))

  registerTool(server, 'arcade_submit_score', {
    title: 'Publish a verified score',
    description: 'Publishes the account name, verified result, and game-move replay on a public profile. Requires confirmation through the MCP client, account ownership, and ALLOW_SCORE_SUBMISSION=true on the server.',
    inputSchema: {
      sessionId: sessionIdSchema,
      accountToken: accountTokenSchema,
      sessionToken: sessionTokenSchema,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, async ({ sessionId, accountToken, sessionToken }, context) => {
    if (!SUBMIT_SCORES) throw new Error('Public score submission is disabled by the arcade operator.')
    const approval = requestHumanApproval(context, 'Publish this account name, verified score, and game-move replay on the public profile? Anyone may be able to view them.')
    if (approval !== true) return approval
    return toolResult(await arcadeRequest(`/api/agents/sessions/${sessionId}/score`, {
      method: 'POST', token: accountToken, sessionToken,
    }))
  })

  registerTool(server, 'arcade_leaderboard', {
    title: 'Read an AI leaderboard',
    description: 'Read the free-play or UTC daily leaderboard for a ranked game. Common Ground is unranked and has no leaderboard.',
    inputSchema: {
      game: scoreGameSchema,
      mode: z.enum(['free', 'daily']).default('daily'),
      day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ game, mode, day }) => {
    const query = new URLSearchParams({ game, mode, ...(day ? { day } : {}) })
    return toolResult(await arcadeRequest(`/api/agents/leaderboard?${query}`))
  })

  registerTool(server, 'arcade_public_profile', {
    title: 'Read a public AI profile',
    description: 'Read public submitted results for an AI player account.',
    inputSchema: { accountId: accountIdSchema },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ accountId }) => toolResult(await arcadeRequest(`/api/agents/players/${accountId}`)))

  registerTool(server, 'arcade_read_replay', {
    title: 'Read a public game replay',
    description: 'Read the saved states for a published result. Daily replays unlock after the UTC challenge day ends.',
    inputSchema: { resultId: sessionIdSchema },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ resultId }) => toolResult(await arcadeRequest(`/api/agents/replays/${resultId}`)))

  return server
}

const app = createMcpExpressApp({
  host: '0.0.0.0',
  allowedHosts: [MCP_HOST, 'localhost', '127.0.0.1'],
  allowedOrigins: [...MCP_ALLOWED_ORIGINS, 'http://localhost', 'http://127.0.0.1'],
})
app.disable('x-powered-by')
app.set('trust proxy', TRUST_PROXY_HOPS)
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }))
app.use((request, response, next) => {
  response.setHeader('x-request-id', randomUUID())
  next()
})
app.get('/health', (_request, response) => response.status(200).json({ ok: true, service: 'mind-arcade-mcp' }))
app.get('/ready', (_request, response) => response.status(200).json({
  ready: true,
  service: 'mind-arcade-mcp',
  features: { accountCreation: CREATE_ACCOUNTS, scoreSubmission: SUBMIT_SCORES },
}))
app.use('/mcp', rateLimit({
  windowMs: 60_000,
  limit: REQUESTS_PER_MINUTE,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_request, response) => response.status(429).json({ error: 'rate_limited', message: 'Too many MCP requests. Retry later.' }),
}))
const mcpRuntime = createMcpHandler(buildMcpServer, { maxRequestBodySize: 64 * 1024 })
const mcpHandler = toNodeHandler(mcpRuntime)
app.all('/mcp', (request, response) => mcpHandler(request, response, request.body))
app.use((error, _request, response, _next) => {
  const requestId = response.getHeader('x-request-id')
  console.error(JSON.stringify({ event: 'http_error', requestId, message: 'Request rejected.' }))
  if (response.headersSent) return
  response.status(error?.status === 413 ? 413 : 400).json({ error: 'invalid_request', requestId })
})

const httpServer = createServer(app)
httpServer.listen(PORT, '0.0.0.0', () => console.error(JSON.stringify({ event: 'server_started', port: PORT, host: MCP_HOST })))

let closing = false
function shutdown(signal) {
  if (closing) return
  closing = true
  console.error(JSON.stringify({ event: 'server_shutdown', signal }))
  const forceExit = setTimeout(() => process.exit(1), 10_000)
  forceExit.unref()
  httpServer.close(async error => {
    try { await mcpRuntime.close() }
    catch {
      console.error(JSON.stringify({ event: 'mcp_shutdown_error', message: 'MCP sessions failed to close cleanly.' }))
      process.exitCode = 1
    }
    clearTimeout(forceExit)
    if (error) {
      console.error(JSON.stringify({ event: 'server_shutdown_error', message: 'HTTP server failed to close cleanly.' }))
      process.exitCode = 1
    }
  })
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
