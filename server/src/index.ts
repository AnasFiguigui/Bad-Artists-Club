import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import { createServer } from 'node:http'
import { Server, Socket } from 'socket.io'
import cors from 'cors'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { RoomManager } from './socket/roomManager.js'
import { GameManager } from './socket/gameManager.js'
import { GameError } from './errors.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// Find server root (dir with package.json) - works in both dev (src/) and prod (dist/server/src/)
let serverRoot = __dirname
while (!fs.existsSync(path.join(serverRoot, 'package.json'))) {
  serverRoot = path.dirname(serverRoot)
}

const isProduction = process.env.NODE_ENV === 'production'

// Validate required env vars in production
if (isProduction && !process.env.FRONTEND_URL) {
  throw new Error('FRONTEND_URL environment variable is required in production')
}

function readPositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

// Number of reverse proxies in front of this server (Railway/Render/nginx = 1).
// Only when set do we believe X-Forwarded-For — the header is trivially
// spoofable by anyone who can reach the server directly.
const TRUST_PROXY_HOPS = readPositiveInt(process.env.TRUST_PROXY, 0)
const MAX_CONNECTIONS_PER_IP = readPositiveInt(process.env.MAX_CONNECTIONS_PER_IP, 10)

if (isProduction && TRUST_PROXY_HOPS === 0) {
  console.warn(
    '[Config] TRUST_PROXY is not set. Behind a reverse proxy every player appears to come from the ' +
    `proxy's address, so the limit of ${MAX_CONNECTIONS_PER_IP} connections per IP applies to all players combined. ` +
    'Set TRUST_PROXY=1 if the server runs behind a single proxy.'
  )
}

const corsOrigin = process.env.FRONTEND_URL || /^http:\/\/localhost:\d+$/

const app = express()
app.disable('x-powered-by')
if (TRUST_PROXY_HOPS > 0) app.set('trust proxy', TRUST_PROXY_HOPS)

const httpServer = createServer(app)
const io = new Server(httpServer, {
  cors: {
    origin: corsOrigin,
    methods: ['GET', 'POST'],
  },
  transports: ['websocket', 'polling'],
  perMessageDeflate: !isProduction,
  maxHttpBufferSize: 1e5, // 100KB max message
})

app.use(cors({ origin: corsOrigin }))

// Security headers. This server only returns JSON and images, so it can use
// the strictest possible content policy.
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  res.setHeader('X-XSS-Protection', '0')
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
  if (isProduction) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  }
  next()
})

// Serve static files (character images) with path traversal protection and cache
app.use('/images', (req, res, next) => {
  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(req.path)
  } catch {
    // Malformed percent-encoding
    return res.status(400).json({ error: 'Invalid path' })
  }
  if (decodedPath.includes('..') || decodedPath.includes('\0')) {
    return res.status(400).json({ error: 'Invalid path' })
  }
  next()
}, express.static(path.join(serverRoot, 'public', 'images'), { maxAge: '7d', dotfiles: 'ignore', index: false }))

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok' })
})

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' })
})

// Never send stack traces or internal messages to clients
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 500
  if (status >= 500) console.error('[HTTP] Unhandled error:', err)
  res.status(status >= 400 && status < 600 ? status : 500).json({ error: status >= 500 ? 'Internal server error' : 'Bad request' })
})

const roomManager = new RoomManager()
const gameManager = new GameManager(io, roomManager)

// ---------------------------------------------------------------------------
// Per-IP connection limit
// ---------------------------------------------------------------------------

const connectionsPerIp = new Map<string, number>()

function getClientIp(socket: Socket): string {
  if (TRUST_PROXY_HOPS > 0) {
    const header = socket.handshake.headers['x-forwarded-for']
    const chain = (Array.isArray(header) ? header.join(',') : header ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
    // Each trusted proxy appends the address it saw, so the client is
    // TRUST_PROXY_HOPS entries from the end; anything before that is client-supplied.
    const ip = chain[chain.length - TRUST_PROXY_HOPS]
    if (ip) return ip
  }
  return socket.handshake.address
}

io.use((socket, next) => {
  const ip = getClientIp(socket)
  const count = connectionsPerIp.get(ip) || 0
  if (count >= MAX_CONNECTIONS_PER_IP) {
    return next(new Error('Too many connections from this IP'))
  }
  connectionsPerIp.set(ip, count + 1)
  socket.on('disconnect', () => {
    const current = connectionsPerIp.get(ip) || 1
    if (current <= 1) {
      connectionsPerIp.delete(ip)
    } else {
      connectionsPerIp.set(ip, current - 1)
    }
  })
  next()
})

// ---------------------------------------------------------------------------
// Per-socket rate limiter
// ---------------------------------------------------------------------------

const rateLimits = new Map<string, Map<string, number[]>>()

function rateLimit(socketId: string, event: string, max: number, windowMs: number): boolean {
  if (!rateLimits.has(socketId)) rateLimits.set(socketId, new Map())
  const events = rateLimits.get(socketId)!
  const now = Date.now()
  const timestamps = (events.get(event) || []).filter(t => now - t < windowMs)
  if (timestamps.length >= max) {
    events.set(event, timestamps)
    return false
  }
  timestamps.push(now)
  events.set(event, timestamps)
  return true
}

function isValidRoomId(roomId: unknown): roomId is string {
  return typeof roomId === 'string' && /^[a-f0-9-]{36}$/.test(roomId)
}

// ---------------------------------------------------------------------------
// Socket.IO events
// ---------------------------------------------------------------------------

type Payload = Record<string, unknown>
type Reply = Record<string, unknown>

interface EventOptions {
  /** Max events per window, per socket */
  max: number
  windowMs: number
  /** Message returned when the rate limit is hit */
  limitMessage?: string
  /** Events that do not target an existing room (create-room) skip the roomId check */
  needsRoom?: boolean
  /** Shape of a failure reply, for events whose clients expect something other than { success, error } */
  failure?: (message: string) => Reply
}

const defaultFailure = (message: string): Reply => ({ success: false, error: message })

/**
 * Register a socket event behind the checks every handler needs. Everything a
 * client sends is untrusted — including whether it sent a payload or an
 * acknowledgement callback at all — and an exception that escapes a handler
 * would take the whole server down, so nothing is allowed to.
 */
function on(
  socket: Socket,
  event: string,
  options: EventOptions,
  handler: (data: Payload & { roomId: string }) => Reply | void,
): void {
  const failure = options.failure ?? defaultFailure
  const needsRoom = options.needsRoom ?? true

  socket.on(event, (...args: unknown[]) => {
    const last = args.at(-1)
    const ack = typeof last === 'function' ? (last as (response: Reply) => void) : undefined
    const raw = args[0] === ack ? undefined : args[0]
    const reply = (response: Reply) => {
      if (!ack) return
      try {
        ack(response)
      } catch (err) {
        console.error(`[${event}] Failed to send acknowledgement:`, err)
      }
    }

    try {
      if (!rateLimit(socket.id, event, options.max, options.windowMs)) {
        return reply(failure(options.limitMessage ?? 'Too many requests'))
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return reply(failure('Invalid request'))
      }
      const data = raw as Payload & { roomId: string }
      if (needsRoom && !isValidRoomId(data.roomId)) {
        return reply(failure('Invalid room'))
      }
      reply(handler(data) ?? { success: true })
    } catch (error) {
      if (error instanceof GameError) {
        reply(failure(error.message))
      } else {
        console.error(`[${event}] Unexpected error:`, error)
        reply(failure('Something went wrong'))
      }
    }
  })
}

const noRoom = (): Reply => ({ success: false, room: null })

io.on('connection', (socket: Socket) => {
  console.log(`User connected: ${socket.id}`)

  on(socket, 'create-room', { max: 3, windowMs: 10000, needsRoom: false }, (data) => {
    const { roomId, playerToken } = gameManager.handleCreateRoom(socket, data)
    return { success: true, roomId, playerToken }
  })

  on(socket, 'join-room', { max: 5, windowMs: 10000 }, (data) => {
    const { room, playerToken } = gameManager.handleJoinRoom(socket, data.roomId, data.username)
    return { success: true, room, playerToken }
  })

  on(socket, 'rejoin-room', { max: 3, windowMs: 5000, failure: noRoom }, (data) => {
    const result = gameManager.handleRejoinRoom(socket, data.roomId, data.username, data.token)
    if (!result) return noRoom()
    return { success: true, room: result.room, playerToken: result.playerToken }
  })

  on(socket, 'request-game-state', { max: 5, windowMs: 5000, failure: noRoom }, (data) => {
    const room = gameManager.handleRequestGameState(socket, data.roomId)
    return { success: !!room, room }
  })

  on(socket, 'ready', { max: 5, windowMs: 5000 }, (data) => {
    gameManager.handleReady(socket, data.roomId)
  })

  on(socket, 'start-game', { max: 2, windowMs: 5000 }, (data) => {
    gameManager.handleStartGame(socket, data.roomId)
  })

  on(socket, 'enter-free-draw', { max: 2, windowMs: 5000 }, (data) => {
    gameManager.handleEnterFreeDraw(socket, data.roomId)
  })

  on(socket, 'restart-game', { max: 2, windowMs: 10000 }, (data) => {
    gameManager.handleRestartGame(socket, data.roomId)
  })

  on(socket, 'end-game', { max: 2, windowMs: 10000 }, (data) => {
    gameManager.handleEndGame(socket, data.roomId)
  })

  on(socket, 'update-settings', { max: 5, windowMs: 5000 }, (data) => {
    gameManager.handleUpdateSettings(socket, data.roomId, data.settings)
  })

  on(socket, 'kick-player', { max: 3, windowMs: 10000 }, (data) => {
    gameManager.handleKickPlayer(socket, data.roomId, data.targetId)
  })

  on(socket, 'toggle-spectator', { max: 3, windowMs: 5000 }, (data) => {
    return gameManager.handleToggleSpectator(socket, data.roomId)
  })

  on(socket, 'chat-message', { max: 2, windowMs: 2000, limitMessage: 'Sending too fast' }, (data) => {
    return gameManager.handleChatMessage(socket, data.roomId, data.message)
  })

  on(socket, 'reroll', { max: 3, windowMs: 20000, limitMessage: 'Too many rerolls' }, (data) => {
    return gameManager.handleReroll(socket, data.roomId)
  })

  on(socket, 'submit-custom-word', { max: 3, windowMs: 5000 }, (data) => {
    return gameManager.handleSubmitCustomWord(socket, data.roomId, data.word)
  })

  on(socket, 'skip-turn', { max: 2, windowMs: 5000 }, (data) => {
    gameManager.handleSkipTurn(socket, data.roomId)
  })

  on(socket, 'draw', { max: 60, windowMs: 1000 }, (data) => {
    gameManager.handleDraw(socket, data)
  })

  on(socket, 'clear-canvas', { max: 5, windowMs: 5000 }, (data) => {
    gameManager.handleClearCanvas(socket, data.roomId)
  })

  on(socket, 'undo', { max: 10, windowMs: 5000 }, (data) => {
    gameManager.handleUndo(socket, data.roomId)
  })

  on(socket, 'vote-reaction', { max: 2, windowMs: 5000 }, (data) => {
    gameManager.handleVoteReaction(socket, data.roomId, data.type)
  })

  socket.on('leave-room', () => {
    try {
      if (!rateLimit(socket.id, 'leave-room', 5, 5000)) return
      gameManager.handleLeaveRoom(socket)
    } catch (error) {
      console.error('[leave-room] Unexpected error:', error)
    }
  })

  socket.on('disconnect', () => {
    console.log(`User disconnected: ${socket.id}`)
    try {
      gameManager.handleDisconnect(socket)
    } catch (error) {
      console.error('[disconnect] Unexpected error:', error)
    }
    rateLimits.delete(socket.id)
  })
})

const PORT = process.env.PORT || 3001

// Periodic cleanup: remove stale rate limit entries every 60s
setInterval(() => {
  const now = Date.now()
  for (const [socketId, events] of rateLimits.entries()) {
    for (const [eventName, timestamps] of events.entries()) {
      const fresh = timestamps.filter(t => now - t < 60000)
      if (fresh.length === 0) events.delete(eventName)
      else events.set(eventName, fresh)
    }
    if (events.size === 0) rateLimits.delete(socketId)
  }
}, 60000).unref()

// A rejected promise must not take every running game down with it
process.on('unhandledRejection', (reason) => {
  console.error('[Process] Unhandled promise rejection:', reason)
})

httpServer.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`)
})

export { io, roomManager, gameManager }
