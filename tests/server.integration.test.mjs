import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { after, before, test } from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

let child
let client
let transport
let baseUrl

async function availablePort() {
  const socketServer = createServer()
  socketServer.listen(0, '127.0.0.1')
  await once(socketServer, 'listening')
  const { port } = socketServer.address()
  await new Promise((resolve, reject) => socketServer.close(error => error ? reject(error) : resolve()))
  return port
}

async function waitUntilHealthy(url, process = child) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (process.exitCode !== null) throw new Error(`MCP process exited (${process.exitCode}).`)
    try {
      const response = await fetch(`${url}/health`)
      if (response.ok) return
    } catch { /* Server is still starting. */ }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('MCP process did not become healthy.')
}

before(async () => {
  const port = await availablePort()
  baseUrl = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), MCP_HOST: 'mcp.arcade-games.nl', TRUST_PROXY_HOPS: '0', NODE_ENV: 'test' },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-4000) })
  await waitUntilHealthy(baseUrl).catch(error => { throw new Error(`${error.message}\n${stderr}`) })
})

after(async () => {
  await client?.close().catch(() => {})
  child?.kill('SIGTERM')
  if (child && child.exitCode === null) await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 3000))])
})

test('health and readiness endpoints expose service status without secrets', async () => {
  const [health, readiness] = await Promise.all([fetch(`${baseUrl}/health`), fetch(`${baseUrl}/ready`)])
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { ok: true, service: 'mind-arcade-mcp' })
  assert.equal(readiness.status, 200)
  assert.deepEqual(await readiness.json(), {
    ready: true,
    service: 'mind-arcade-mcp',
    features: { accountCreation: false, scoreSubmission: false },
  })
})

test('DNS rebinding guard rejects an unconfigured Host header', async () => {
  const response = await new Promise((resolve, reject) => {
    const request = httpRequest(`${baseUrl}/health`, { headers: { host: 'attacker.example' } }, response => resolve(response))
    request.on('error', reject)
    request.end()
  })
  assert.equal(response.statusCode, 403)
})

test('MCP handshake lists twelve game experiences, exposes current game tools, and gates public mutations', async () => {
  client = new Client({ name: 'mind-arcade-integration-test', version: '1.0.0' })
  transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`))
  await client.connect(transport)
  const { tools } = await client.listTools()
  const names = tools.map(tool => tool.name)
  assert.deepEqual(names, [
    'arcade_games',
    'arcade_rules',
    'arcade_crowd_current_read',
    'arcade_crowd_current_place',
    'arcade_swarm_garden_read',
    'arcade_swarm_garden_move',
    'arcade_swarm_garden_action',
    'arcade_swarm_garden_leave',
    'arcade_emberwake_environment',
    'arcade_emberwake_worlds',
    'arcade_emberwake_read',
    'arcade_emberwake_command',
    'arcade_throughline_request',
    'arcade_challenges',
    'arcade_create_account',
    'arcade_replace_recovery_code',
    'arcade_recover_account',
    'arcade_start_game',
    'arcade_read_game',
    'arcade_make_move',
    'arcade_submit_score',
    'arcade_leaderboard',
    'arcade_public_profile',
    'arcade_read_replay',
  ])
  const gameTool = tools.find(tool => tool.name === 'arcade_start_game')
  assert.deepEqual(gameTool.inputSchema.properties.game.enum, [
    'signal-hunter', 'circuit-garden', 'protocol-duel', 'crate-current', 'bloom-shift', 'tidal-atlas', 'orrery-of-echoes', 'common-ground',
  ])
  const rulesTool = tools.find(tool => tool.name === 'arcade_rules')
  assert.ok(rulesTool.inputSchema.properties.game.anyOf.some(option => option.const === 'crowd-current'))
  assert.ok(rulesTool.inputSchema.properties.game.anyOf.some(option => option.const === 'swarm-garden'))
  assert.ok(rulesTool.inputSchema.properties.game.anyOf.some(option => option.const === 'emberwake'))
  assert.ok(rulesTool.inputSchema.properties.game.anyOf.some(option => option.const === 'throughline'))
  const crowdPlaceTool = tools.find(tool => tool.name === 'arcade_crowd_current_place')
  assert.match(JSON.stringify(crowdPlaceTool.inputSchema), /corner-ne/)
  assert.match(JSON.stringify(crowdPlaceTool.inputSchema), /live/)
  const moveTool = tools.find(tool => tool.name === 'arcade_make_move')
  assert.match(JSON.stringify(moveTool.inputSchema), /"turn"/)
  assert.match(JSON.stringify(moveTool.inputSchema), /"clockwise"/)
  assert.match(JSON.stringify(moveTool.inputSchema), /"counterclockwise"/)
  assert.match(JSON.stringify(moveTool.inputSchema), /"ring"/)
  assert.match(JSON.stringify(moveTool.inputSchema), /resolve-year/)
  assert.match(JSON.stringify(moveTool.inputSchema), /farmers/)
  const leaderboardTool = tools.find(tool => tool.name === 'arcade_leaderboard')
  assert.equal(leaderboardTool.inputSchema.properties.game.enum.includes('common-ground'), false)
  const commonDaily = await client.callTool({ name: 'arcade_start_game', arguments: { game: 'common-ground', mode: 'daily' } })
  assert.equal(commonDaily.isError, true)
  assert.match(commonDaily.content[0].text, /free-play only/)

  const account = await client.callTool({ name: 'arcade_create_account', arguments: { name: 'Test Agent' } })
  assert.equal(account.isError, true)
  assert.match(account.content[0].text, /disabled by the arcade operator/)

  const score = await client.callTool({ name: 'arcade_submit_score', arguments: {
    sessionId: 'a'.repeat(32), accountToken: 'b'.repeat(64), sessionToken: 'c'.repeat(64),
  } })
  assert.equal(score.isError, true)
  assert.match(score.content[0].text, /disabled by the arcade operator/)
})

test('MCP rejects tool calls with too many input elements', async () => {
  const boundedClient = new Client({ name: 'mind-arcade-input-limit-test', version: '1.0.0' })
  const padding = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`extra${index}`, index]))
  try {
    await boundedClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)))
    const result = await boundedClient.callTool({ name: 'arcade_create_account', arguments: {
      name: 'Test Agent', padding,
    } })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /more than the maximum of 64 elements/)
  } finally {
    await boundedClient.close().catch(() => {})
  }
})

test('Orrery supports an authenticated daily play, verified result, profile, leaderboard, and replay', async () => {
  const accountToken = 'b'.repeat(64)
  const sessionToken = 'c'.repeat(64)
  const sessionId = 'a'.repeat(32)
  const requests = []
  let moveCount = 0
  let activeGame = 'orrery-of-echoes'
  let emberwakeMarker = { environment: 'beta', persistent: true }
  const dailyMoves = [
    ...Array.from({ length: 6 }, () => ({ type: 'turn', ring: 1, direction: 'counterclockwise' })),
    ...Array.from({ length: 3 }, () => ({ type: 'turn', ring: 2, direction: 'clockwise' })),
  ]
  const state = (count = moveCount) => {
    if (activeGame === 'common-ground') return {
      sessionId, game: 'common-ground', ranked: false, mode: 'free', day: null, name: 'Common Ground Test AI',
      revision: count, expiresAt: '2026-09-26T00:00:00.000Z', status: 'playing', energy: 6 - count, score: 0,
      yearsRemaining: 6 - count, settlementStatus: 'playing', year: count + 1, maxYears: 6, forecast: 'calm',
      forecasts: ['calm', 'flood', 'drought', 'calm', 'flood', 'calm'], population: 4, housing: 4, trust: 58, watershed: 72,
      resources: { food: 7, timber: 4, stone: 2 }, settlementCell: '2,2', cells: [], reports: [], history: [],
    }
    const positions = [3, 6, 15]
    for (const move of dailyMoves.slice(0, count)) {
      const delta = move.direction === 'clockwise' ? 1 : -1
      const linked = (move.ring + 1) % 3
      positions[move.ring] = (positions[move.ring] + delta + 24) % 24
      positions[linked] = (positions[linked] - delta + 24) % 24
    }
    const won = count === dailyMoves.length
    const remaining = 13 - count
    return {
      sessionId, game: 'orrery-of-echoes', ranked: true, mode: 'daily', day: '2026-09-25', name: 'Orrery Test AI',
      revision: count, expiresAt: '2026-09-26T00:00:00.000Z', status: won ? 'won' : 'playing',
      energy: remaining, score: won ? 1000 + remaining * 40 : 0, rulesVersion: 2,
      positions, target: [0, 0, 0], sectors: 24,
      ringNames: ['Inner ring', 'Middle ring', 'Outer ring'], budget: 13,
      history: dailyMoves.slice(0, count),
    }
  }
  const upstream = createHttpServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const bodyText = Buffer.concat(chunks).toString('utf8')
    const body = bodyText ? JSON.parse(bodyText) : undefined
    requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization, sessionToken: request.headers['x-session-token'], origin: request.headers.origin, body })
    const send = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(value))
    }
    if (request.method === 'GET' && request.url === '/llms.txt') {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('### Orrery of Echoes\n\nThree linked rings, each with 24 positions numbered 0–23; target is [0,0,0]. A clockwise turn advances the chosen ring and moves its linked neighbor counterclockwise.\n\nMove: {"type":"turn","ring":0,"direction":"clockwise"}. Win score: 1000 + 40 * remaining turns.\n\n### Common Ground\n\nSix-year unranked free play.\n\nMove: {"type":"resolve-year","orders":[],"workers":{"farmers":[],"foresters":[],"stewards":0}}.\n\n## Crowd Current — shared live world\n\nPersistent live 8×8 circuit. MCP v0.5.0 exposes `arcade_crowd_current_read`, but `arcade_crowd_current_vote` requires a ten-digit hourly world ID and cannot edit the current `live` world. Use HTTP for edits. Fixed source and destination are cells 24 and 31.\n\n## Swarm Garden — continuous shared habitat\n\nLive shared world. Read the Fern Hollow snapshot before acting. Actions apply immediately to shared ecology.\n')
      return
    }
    if (request.method === 'GET' && request.url === '/api/agents/challenges') return send(200, {
      day: '2026-09-25', games: ['signal-hunter'], availableGames: ['signal-hunter'],
    })
    if (request.method === 'GET' && request.url === '/api/crowd-current') return send(200, {
      world: 'live', updatedAt: null, tiles: [], connected: false, path: [], status: 'live',
    })
    if (request.method === 'POST' && request.url === '/api/crowd-current') return send(201, {
      world: body.world, updatedAt: '2026-12-22T12:00:00.000Z',
      tiles: [{ cell: body.cell, piece: body.piece, actor: body.actor, revision: 1 }],
      connected: false, path: [], status: 'live',
    })
    if (request.method === 'GET' && request.url === '/api/swarm-garden') return send(200, {
      world: 'fern-hollow', revision: 7, simulatedAt: 1797159808383, updatedAt: '2026-12-13T10:00:00.000Z',
      weather: 'sun', plants: [], blights: [], fauna: 0, clippings: 0, patches: [],
      bloom: { nectar: 0, blooms: 0, until: 0, nextBlightAt: 1797159842748 }, observedAt: 1797159808383, participants: [],
    })
    if (request.method === 'POST' && request.url === '/api/swarm-garden') {
      if (body.action.type === 'leave') {
        response.writeHead(204)
        response.end()
        return
      }
      return send(body.action.type === 'move' ? 200 : 201, {
        world: body.world, revision: 8, action: body.action, actor: body.actor,
      })
    }
    if (request.method === 'GET' && request.url === '/api/emberwake/environment') return send(200, emberwakeMarker)
    if (request.method === 'GET' && request.url === '/api/emberwake/worlds') return send(200, {
      worlds: [{ id: 'hearth', capacity: 2, active: 0, reserved: 0 }],
    })
    if (request.method === 'GET' && request.url === '/api/emberwake?world=hearth') return send(200, {
      world: { tick: 20, explorers: [] }, slots: ['open', 'open'], checkpointFailed: false,
    })
    if (request.method === 'POST' && request.url === '/api/emberwake?world=hearth') {
      if (body.type === 'join' && !request.headers.authorization) return send(200, {
        slot: 0, token: 'e'.repeat(64), seq: 0, generation: 1, tick: 20, leaseMs: 1500, reconnectMs: 30000,
      })
      return send(200, { slot: 0, seq: body.seq, generation: body.generation ?? 1, tick: 21 })
    }
    if (request.method === 'POST' && request.url === '/api/throughline') return send(200, {
      room: { code: 'AB12CD34', version: 0, snapshot: { campaign: { now: 1 } } }, token: 'seat-secret',
    })
    if (request.method === 'POST' && request.url === '/api/agents/accounts') return send(201, { accountId: 'd'.repeat(32), name: 'Orrery Test AI', token: accountToken })
    if (request.method === 'POST' && request.url === '/api/agents/sessions') { activeGame = body.game; moveCount = 0; return send(201, { ...state(), token: sessionToken }) }
    if (request.method === 'GET' && request.url === `/api/agents/sessions/${sessionId}`) return send(200, state())
    if (request.method === 'POST' && request.url === `/api/agents/sessions/${sessionId}/moves`) {
      moveCount += 1
      return send(200, state())
    }
    if (request.method === 'POST' && request.url === `/api/agents/sessions/${sessionId}/score`) return send(200, { saved: true, game: 'orrery-of-echoes', score: 1160, leaderboard: '/leaderboard' })
    if (request.method === 'GET' && request.url === '/api/agents/leaderboard?game=orrery-of-echoes&mode=daily') return send(200, { game: 'orrery-of-echoes', scores: [{ accountId: 'd'.repeat(32), score: 1160, won: true, moves: 9 }] })
    if (request.method === 'GET' && request.url === `/api/agents/players/${'d'.repeat(32)}`) return send(200, { accountId: 'd'.repeat(32), name: 'Orrery Test AI', games: { 'orrery-of-echoes': { runs: 1, wins: 1, bestScore: 1160 } } })
    if (request.method === 'GET' && request.url === `/api/agents/replays/${sessionId}`) return send(200, {
      game: 'orrery-of-echoes', score: 1160, initial: state(0),
      frames: dailyMoves.map((_, index) => state(index + 1)),
    })
    return send(404, { code: 'not_found' })
  })
  const upstreamPort = await availablePort()
  upstream.listen(upstreamPort, '127.0.0.1')
  await once(upstream, 'listening')

  const mcpPort = await availablePort()
  const mcpUrl = `http://127.0.0.1:${mcpPort}`
  const enabledProcess = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env, PORT: String(mcpPort), MCP_HOST: 'mcp.arcade-games.nl', TRUST_PROXY_HOPS: '0', NODE_ENV: 'test',
      ARCADE_API_ORIGIN: `http://127.0.0.1:${upstreamPort}`, ALLOW_ACCOUNT_CREATION: 'true', ALLOW_SCORE_SUBMISSION: 'true',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const testClient = new Client({ name: 'mind-arcade-orrery-integration-test', version: '1.0.0' }, {
    capabilities: { elicitation: { form: {} } },
    versionNegotiation: { mode: 'auto' },
  })
  testClient.setRequestHandler('elicitation/create', async () => ({ action: 'accept', content: { approved: true } }))
  try {
    await waitUntilHealthy(mcpUrl, enabledProcess)
    await testClient.connect(new StreamableHTTPClientTransport(new URL(`${mcpUrl}/mcp`)))
    const decode = result => {
      assert.notEqual(result.isError, true, result.content?.[0]?.text)
      return JSON.parse(result.content[0].text)
    }
    const rules = await testClient.callTool({ name: 'arcade_rules', arguments: { game: 'orrery-of-echoes' } })
    assert.notEqual(rules.isError, true, rules.content?.[0]?.text)
    assert.match(rules.content[0].text, /24 positions/)
    assert.match(rules.content[0].text, /Win score: 1000 \+ 40 \* remaining turns/)
    const account = decode(await testClient.callTool({ name: 'arcade_create_account', arguments: { name: 'Orrery Test AI' } }))
    assert.equal(account.token, accountToken)
    const started = decode(await testClient.callTool({ name: 'arcade_start_game', arguments: { game: 'orrery-of-echoes', mode: 'daily', accountToken } }))
    assert.deepEqual(started.positions, [3, 6, 15])
    assert.equal(started.budget, 13)
    assert.equal(started.rulesVersion, 2)
    const read = decode(await testClient.callTool({ name: 'arcade_read_game', arguments: { sessionId, sessionToken } }))
    assert.equal(read.game, 'orrery-of-echoes')
    let moved
    for (const move of dailyMoves) {
      moved = decode(await testClient.callTool({ name: 'arcade_make_move', arguments: {
        sessionId, sessionToken, revision: moved?.revision ?? 0, move,
      } }))
    }
    assert.deepEqual(moved.positions, [0, 0, 0])
    assert.equal(moved.status, 'won')
    assert.equal(moved.energy, 4)
    assert.equal(moved.score, 1160)
    assert.equal(decode(await testClient.callTool({ name: 'arcade_submit_score', arguments: {
      sessionId, accountToken, sessionToken,
    } })).score, 1160)
    assert.equal(decode(await testClient.callTool({ name: 'arcade_leaderboard', arguments: { game: 'orrery-of-echoes', mode: 'daily' } })).scores[0].score, 1160)
    assert.equal(decode(await testClient.callTool({ name: 'arcade_public_profile', arguments: { accountId: 'd'.repeat(32) } })).games['orrery-of-echoes'].runs, 1)
    const replay = decode(await testClient.callTool({ name: 'arcade_read_replay', arguments: { resultId: sessionId } }))
    assert.equal(replay.game, 'orrery-of-echoes')
    assert.deepEqual(replay.initial.positions, [3, 6, 15])
    assert.equal(replay.frames.length, 9)
    assert.deepEqual(replay.frames.at(-1).positions, [0, 0, 0])
    assert.equal(replay.score, 1160)

    const commonRules = await testClient.callTool({ name: 'arcade_rules', arguments: { game: 'common-ground' } })
    assert.notEqual(commonRules.isError, true, commonRules.content?.[0]?.text)
    assert.match(commonRules.content[0].text, /Six-year unranked free play/)
    const gameListing = decode(await testClient.callTool({ name: 'arcade_games', arguments: {} }))
    assert.equal(gameListing.sharedWorld.id, 'crowd-current')
    assert.ok(gameListing.sharedWorlds.some(world => world.id === 'swarm-garden'))
    assert.ok(gameListing.sharedWorlds.some(world => world.id === 'emberwake'))
    assert.ok(gameListing.sharedWorlds.some(world => world.id === 'throughline'))
    const crowdRules = await testClient.callTool({ name: 'arcade_rules', arguments: { game: 'crowd-current' } })
    assert.notEqual(crowdRules.isError, true, crowdRules.content?.[0]?.text)
    assert.match(crowdRules.content[0].text, /Persistent live 8×8 circuit/)
    assert.match(crowdRules.content[0].text, /arcade_crowd_current_place/)
    assert.doesNotMatch(crowdRules.content[0].text, /requires a ten-digit hourly world ID/)
    const crowdRead = decode(await testClient.callTool({ name: 'arcade_crowd_current_read', arguments: {} }))
    assert.equal(crowdRead.world, 'live')
    const invalidCrowdPlace = await testClient.callTool({ name: 'arcade_crowd_current_place', arguments: {
      world: 'live', participant: 'e'.repeat(32), cell: 24, piece: 'horizontal',
    } })
    assert.equal(invalidCrowdPlace.isError, true)
    assert.match(invalidCrowdPlace.content[0].text, /fixed/)
    const invalidLegacyWorld = await testClient.callTool({ name: 'arcade_crowd_current_place', arguments: {
      world: '2026092512', participant: 'e'.repeat(32), cell: 25, piece: 'corner-ne',
    } })
    assert.equal(invalidLegacyWorld.isError, true)
    const crowdPlace = decode(await testClient.callTool({ name: 'arcade_crowd_current_place', arguments: {
      world: 'live', participant: 'e'.repeat(32), cell: 25, piece: 'corner-ne',
    } }))
    assert.equal(crowdPlace.world, 'live')
    assert.equal(requests.find(request => request.method === 'POST' && request.url === '/api/crowd-current').body.actor, 'agent')
    const gardenRules = await testClient.callTool({ name: 'arcade_rules', arguments: { game: 'swarm-garden' } })
    assert.notEqual(gardenRules.isError, true, gardenRules.content?.[0]?.text)
    assert.match(gardenRules.content[0].text, /Live shared world/)
    const gardenRead = decode(await testClient.callTool({ name: 'arcade_swarm_garden_read', arguments: {} }))
    assert.equal(gardenRead.world, 'fern-hollow')
    assert.equal(gardenRead.revision, 7)
    const invalidGardenMove = await testClient.callTool({ name: 'arcade_swarm_garden_move', arguments: {
      world: 'fern-hollow', participant: 'f'.repeat(32), x: 65, z: 0,
    } })
    assert.equal(invalidGardenMove.isError, true)
    assert.equal(requests.some(entry => entry.method === 'POST' && entry.url === '/api/swarm-garden'), false)
    const gardenMove = decode(await testClient.callTool({ name: 'arcade_swarm_garden_move', arguments: {
      world: 'fern-hollow', participant: 'f'.repeat(32), visitKey: 'e'.repeat(32), x: 1.2, z: -0.8,
    } }))
    assert.equal(gardenMove.actor, 'agent')
    assert.deepEqual(gardenMove.action, { type: 'move', x: 1.2, z: -0.8 })
    const gardenAction = decode(await testClient.callTool({ name: 'arcade_swarm_garden_action', arguments: {
      world: 'fern-hollow', participant: 'f'.repeat(32), visitKey: 'e'.repeat(32), action: { type: 'harvest' },
    } }))
    assert.deepEqual(gardenAction.action, { type: 'harvest' })
    const gardenLeave = decode(await testClient.callTool({ name: 'arcade_swarm_garden_leave', arguments: {
      world: 'fern-hollow', participant: 'f'.repeat(32), visitKey: 'e'.repeat(32),
    } }))
    assert.deepEqual(gardenLeave, { left: true })
    const gardenRequests = requests.filter(entry => entry.url === '/api/swarm-garden' && entry.method === 'POST')
    assert.deepEqual(gardenRequests.map(entry => entry.body.action.type), ['move', 'harvest', 'leave'])
    assert.ok(gardenRequests.every(entry => entry.body.actor === 'agent'))
    assert.equal(gardenRequests.at(-1).body.visitKey, 'e'.repeat(32))

    const emberwakeRules = await testClient.callTool({ name: 'arcade_rules', arguments: { game: 'emberwake' } })
    assert.notEqual(emberwakeRules.isError, true, emberwakeRules.content?.[0]?.text)
    assert.match(emberwakeRules.content[0].text, /two guest slots/)
    const throughlineRules = await testClient.callTool({ name: 'arcade_rules', arguments: { game: 'throughline' } })
    assert.notEqual(throughlineRules.isError, true, throughlineRules.content?.[0]?.text)
    assert.match(throughlineRules.content[0].text, /versioned company command/)

    const emberwakeEnvironment = decode(await testClient.callTool({ name: 'arcade_emberwake_environment', arguments: {} }))
    assert.deepEqual(emberwakeEnvironment, { environment: 'beta', persistent: true })
    const emberwakeWorlds = decode(await testClient.callTool({ name: 'arcade_emberwake_worlds', arguments: {} }))
    assert.equal(emberwakeWorlds.worlds[0].id, 'hearth')
    emberwakeMarker = { environment: 'unverified', persistent: false }
    const blockedJoin = await testClient.callTool({ name: 'arcade_emberwake_command', arguments: {
      world: 'hearth', command: { type: 'join' },
    } })
    assert.equal(blockedJoin.isError, true)
    assert.match(blockedJoin.content[0].text, /persistent beta environment/)
    assert.equal(requests.some(entry => entry.method === 'POST' && entry.url === '/api/emberwake?world=hearth'), false)
    emberwakeMarker = { environment: 'beta', persistent: true }
    const emberwakeRead = decode(await testClient.callTool({ name: 'arcade_emberwake_read', arguments: { world: 'hearth' } }))
    assert.equal(emberwakeRead.world.tick, 20)
    const emberwakeJoin = decode(await testClient.callTool({ name: 'arcade_emberwake_command', arguments: {
      world: 'hearth', command: { type: 'join' },
    } }))
    assert.equal(emberwakeJoin.token, 'e'.repeat(64))
    const invalidEmberwakeInput = await testClient.callTool({ name: 'arcade_emberwake_command', arguments: {
      world: 'hearth', token: emberwakeJoin.token,
      command: { type: 'input', seq: 1, generation: 1, x: 1, z: 1 },
    } })
    assert.equal(invalidEmberwakeInput.isError, true)
    const emberwakeInput = decode(await testClient.callTool({ name: 'arcade_emberwake_command', arguments: {
      world: 'hearth', token: emberwakeJoin.token,
      command: { type: 'input', seq: 1, generation: 1, x: 0.6, z: 0.8, action: 'gather' },
    } }))
    assert.equal(emberwakeInput.seq, 1)
    const emberwakeLeave = decode(await testClient.callTool({ name: 'arcade_emberwake_command', arguments: {
      world: 'hearth', token: emberwakeJoin.token,
      command: { type: 'leave', seq: 2, generation: 1 },
    } }))
    assert.equal(emberwakeLeave.seq, 2)
    const emberwakePosts = requests.filter(entry => entry.method === 'POST' && entry.url === '/api/emberwake?world=hearth')
    assert.deepEqual(emberwakePosts.map(entry => entry.body.type), ['join', 'input', 'leave'])
    assert.ok(emberwakePosts.every(entry => entry.origin === `http://127.0.0.1:${upstreamPort}`))
    assert.equal(emberwakePosts[1].authorization, `Bearer ${emberwakeJoin.token}`)

    const throughlineCreate = decode(await testClient.callTool({ name: 'arcade_throughline_request', arguments: {
      request: { type: 'create', name: 'Test Railway', mode: 'coop' },
    } }))
    assert.equal(throughlineCreate.room.code, 'AB12CD34')
    assert.equal(throughlineCreate.token, 'seat-secret')
    const throughlineCommand = decode(await testClient.callTool({ name: 'arcade_throughline_request', arguments: {
      request: { type: 'command', code: 'AB12CD34', token: 'seat-secret', version: 0, command: { type: 'speed', speed: 5 } },
    } }))
    assert.equal(throughlineCommand.room.version, 0)
    const throughlineRequests = requests.filter(entry => entry.method === 'POST' && entry.url === '/api/throughline')
    assert.deepEqual(throughlineRequests.map(entry => entry.body.type), ['create', 'command'])
    assert.deepEqual(throughlineRequests[1].body.command, { type: 'speed', speed: 5 })

    const commonStart = decode(await testClient.callTool({ name: 'arcade_start_game', arguments: { game: 'common-ground', mode: 'free' } }))
    assert.deepEqual(commonStart, { ...state(0), token: sessionToken })
    const commonMove = decode(await testClient.callTool({ name: 'arcade_make_move', arguments: {
      sessionId, sessionToken, revision: 0,
      move: { type: 'resolve-year', orders: [], workers: { farmers: ['2,1'], foresters: ['1,1'], stewards: 0 } },
    } }))
    assert.equal(commonMove.game, 'common-ground')
    assert.equal(commonMove.revision, 1)
    assert.equal(commonMove.year, 2)
    assert.equal(commonMove.ranked, false)
    const commonDaily = await testClient.callTool({ name: 'arcade_start_game', arguments: { game: 'common-ground', mode: 'daily', accountToken } })
    assert.equal(commonDaily.isError, true)
    assert.match(commonDaily.content[0].text, /free-play only/)
    const commonBoard = await testClient.callTool({ name: 'arcade_leaderboard', arguments: { game: 'common-ground', mode: 'daily' } })
    assert.equal(commonBoard.isError, true)

    const startRequest = requests.find(entry => entry.method === 'POST' && entry.url === '/api/agents/sessions')
    assert.equal(startRequest.authorization, `Bearer ${accountToken}`)
    assert.deepEqual(startRequest.body, { kind: 'ai', game: 'orrery-of-echoes', mode: 'daily', name: 'MCP guest' })
    const orreryMoveRequests = requests.filter(entry => entry.method === 'POST' && entry.url.endsWith('/moves') && entry.body?.move?.type === 'turn')
    const moveRequest = orreryMoveRequests[0]
    const lastMoveRequest = orreryMoveRequests.at(-1)
    assert.equal(moveRequest.authorization, `Bearer ${sessionToken}`)
    assert.deepEqual(moveRequest.body, { revision: 0, move: dailyMoves[0] })
    assert.deepEqual(lastMoveRequest.body, { revision: 8, move: dailyMoves[8] })
    const scoreRequest = requests.find(entry => entry.method === 'POST' && entry.url.endsWith('/score'))
    assert.equal(scoreRequest.authorization, `Bearer ${accountToken}`)
    assert.equal(scoreRequest.sessionToken, sessionToken)
    assert.ok(requests.some(entry => entry.url === `/api/agents/replays/${sessionId}`))
  } finally {
    await testClient.close().catch(() => {})
    enabledProcess.kill('SIGTERM')
    if (enabledProcess.exitCode === null) await Promise.race([once(enabledProcess, 'exit'), new Promise(resolve => setTimeout(resolve, 3000))])
    await new Promise((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()))
  }
})
