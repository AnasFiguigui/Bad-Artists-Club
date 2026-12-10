import { Server, Socket } from 'socket.io'
import { RoomManager } from './roomManager.js'
import { GameError } from '../errors.js'
import type { GameConfig, DrawStroke, Room, Player } from '../../../shared/types.js'
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'

interface CharacterData {
  name: string
  hintLength: number
  altName?: string
  sourceTheme?: string
}

type RoomSnapshot = Room & { canvasStrokes?: DrawStroke[] }
type Theme = Room['theme']
type Tool = DrawStroke['tool']

const VALID_THEMES: readonly Theme[] = ['lol', 'elden-ring', 'dbd', 'game-titles', 'anime', 'custom', 'crossverse']
const VALID_ROUNDS: readonly number[] = [3, 5, 8, 10]
const VALID_DRAW_TIMES: readonly number[] = [60, 90, 120, 150, 180, 240]
const VALID_TOOLS: readonly Tool[] = ['brush', 'eraser', 'fill', 'line', 'oval', 'rect', 'roundedRect', 'triangle', 'callout']
const ROOM_ID_RE = /^[a-f0-9-]{36}$/
const COLOR_RE = /^#[0-9a-fA-F]{6}$/
const CANVAS_WIDTH = 1280
const CANVAS_HEIGHT = 720
/** Folder under public/images holding each theme's reference pictures */
const THEME_IMAGE_FOLDERS: Readonly<Record<string, string>> = {
  lol: 'lol',
  dbd: 'dbd',
  'elden-ring': 'eldenring',
  'game-titles': 'games',
  anime: 'animes',
}

/** "Kai'Sa", "kai'sa.webp" and "Kai_Sa" all share the key "kaisa" */
function imageKey(name: string): string {
  return name.normalize('NFD').toLowerCase().replace(/[^a-z0-9]/g, '')
}

function levenshteinDistance(a: string, b: string): number {
  const la = a.length
  const lb = b.length
  const dp: number[][] = Array.from({ length: la + 1 }, (_, i) =>
    Array.from({ length: lb + 1 }, (_, j) => {
      if (i === 0) return j
      if (j === 0) return i
      return 0
    })
  )
  for (let i = 1; i <= la; i++) {
    for (let j = 1; j <= lb; j++) {
      dp[i][j] =
        a[i - 1] === b[j - 1]
          ? dp[i - 1][j - 1]
          : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1])
    }
  }
  return dp[la][lb]
}

/** Letters and digits are hidden in the hint; spaces and punctuation are shown */
function isHiddenChar(c: string): boolean {
  return /[\p{L}\p{N}]/u.test(c)
}

/**
 * Normalise a guess or an answer for comparison: case, accents and punctuation
 * are ignored so "kaisa" matches "Kai'sa" and "dr mundo" matches "Dr. Mundo".
 */
function normalizeForGuess(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** How many typos still count as "close" — short words get no slack */
function closeGuessThreshold(answer: string): number {
  if (answer.length <= 3) return 0
  if (answer.length <= 5) return 1
  return 2
}

function isClose(guess: string, answer: string): boolean {
  if (answer === '') return false
  const max = closeGuessThreshold(answer)
  if (max === 0 || Math.abs(guess.length - answer.length) > max) return false
  return levenshteinDistance(guess, answer) <= max
}

export class GameManager {
  private readonly io: Server
  private readonly roomManager: RoomManager
  // Per-room 1s drawing countdown
  private readonly timers: Map<string, NodeJS.Timeout> = new Map()
  // Set while guesses are being accepted; value is when the word became guessable
  private readonly roundStartTimes: Map<string, number> = new Map()
  private readonly characterData: Map<string, CharacterData[]> = new Map()
  // theme -> (normalised character name -> URL path of its reference image)
  private readonly referenceImages: Map<string, Map<string, string>> = new Map()
  private readonly canvasStrokes: Map<string, DrawStroke[]> = new Map()
  // Total stored points per room (memory budget for canvasStrokes)
  private readonly canvasPointCounts: Map<string, number> = new Map()
  private readonly cooldownRooms: Set<string> = new Set()
  // Per-room draw event counter for flood protection
  private readonly roomDrawCounts: Map<string, { count: number; resetTime: number }> = new Map()
  private readonly customWordTimers: Map<string, NodeJS.Timeout> = new Map()
  // Alt answers for characters with alternate names (e.g. Executioner = Pyramid Head)
  private readonly altAnswers: Map<string, string> = new Map()
  // Per-room like/dislike reactions (reset each turn)
  private readonly roomReactions: Map<string, { likes: number; dislikes: number; voted: Map<string, string> }> = new Map()
  // Per-room streak tracking: consecutive correct guesses per player
  private readonly playerStreaks: Map<string, Map<string, number>> = new Map()
  // Per-room hint reveal tracking: which positions are revealed (for spacing out reveals)
  private readonly revealedHintPositions: Map<string, Set<number>> = new Map()
  // Per-room reroll budget for the current turn
  private readonly roomRerolls: Map<string, number> = new Map()
  // O(1) socket-to-room lookup (avoids iterating all rooms on disconnect)
  private readonly socketToRoom: Map<string, string> = new Map()
  // Pending removals for disconnected players, keyed `${roomId}|${playerId}`
  private readonly disconnectGraceTimers: Map<string, NodeJS.Timeout> = new Map()
  // Rooms that already announced "waiting for players to reconnect"
  private readonly waitingNoticeRooms: Set<string> = new Set()
  // The single pending phase change per room (first turn, cooldown -> next turn,
  // "everyone guessed" -> end turn). Scheduling a new one replaces the old one,
  // so a stale timeout can never start or end a turn twice.
  private readonly turnTimeouts: Map<string, NodeJS.Timeout> = new Map()
  // Rooms with a turn in progress (between startTurn and endTurn)
  private readonly activeTurns: Set<string> = new Set()
  // Per-room: who has already drawn in the current round
  private readonly drawnThisRound: Map<string, Set<string>> = new Map()
  // Secret per-seat tokens (playerId -> token). Never placed on Room/Player
  // objects, which are broadcast to the whole room.
  private readonly seatTokens: Map<string, string> = new Map()
  // Per-room: characters already used in the current game, so none comes up twice
  private readonly usedCharacters: Map<string, Set<string>> = new Map()
  // Per-room: the host whose connection dropped and whose role was lent to
  // someone else. They get it back if they reclaim their seat.
  private readonly absentHosts: Map<string, string> = new Map()
  // Per-room: pending "the drawer did not come back" turn ending
  private readonly drawerGraceTimers: Map<string, NodeJS.Timeout> = new Map()

  private static readonly MAX_ROOM_DRAWS_PER_SECOND = 120
  private static readonly DISCONNECT_GRACE_MS = 60_000
  // How long a turn survives its drawer's connection dropping (page refresh, wifi blip)
  private static readonly DRAWER_GRACE_MS = 10_000
  private static readonly MAX_STORED_STROKES = 2000
  private static readonly MAX_STORED_POINTS = 300_000
  private static readonly MAX_POINTS_PARTIAL = 500
  // A 100KB socket message (maxHttpBufferSize) fits roughly 4500 points at
  // one decimal; the web client splits long strokes well below this.
  private static readonly MAX_POINTS_COMPLETE = 2000

  constructor(io: Server, roomManager: RoomManager) {
    this.io = io
    this.roomManager = roomManager
    this.loadCharacterData()
  }

  // ---------------------------------------------------------------------------
  // Views: what each player is allowed to see
  // ---------------------------------------------------------------------------

  /** Room as seen by a guesser: no answer, and no source theme (it narrows the answer down) */
  private publicView(room: Room): Room {
    const safe: Room = { ...room }
    delete safe.answer
    delete safe.sourceTheme
    delete safe.referenceImage
    return safe
  }

  /** Room as seen by one specific player */
  private viewFor(room: Room, playerId: string): Room {
    if (room.drawer === playerId) return { ...room }
    if (room.correctGuessers.includes(playerId)) return { ...this.publicView(room), answer: room.answer }
    return this.publicView(room)
  }

  /** Broadcast a system chat message to everyone in the room */
  private systemMessage(roomId: string, message: string): void {
    this.io.to(roomId).emit('chat-message', {
      userId: 'system',
      username: 'System',
      message,
      timestamp: Date.now(),
      isSystem: true,
    })
  }

  /** Players who can actually take a turn right now */
  private getActivePlayers(room: Room): Player[] {
    return room.players.filter((p) => !p.isSpectator && !p.disconnected)
  }

  // ---------------------------------------------------------------------------
  // Timers
  // ---------------------------------------------------------------------------

  /** Timer callbacks run outside any socket handler, so they need their own safety net */
  private guarded(label: string, fn: () => void): () => void {
    return () => {
      try {
        fn()
      } catch (err) {
        console.error(`[Timer] ${label} failed:`, err)
      }
    }
  }

  /** Schedule the room's next phase change, replacing any pending one */
  private schedule(roomId: string, ms: number, label: string, fn: () => void): void {
    const pending = this.turnTimeouts.get(roomId)
    if (pending) clearTimeout(pending)
    const timeout = setTimeout(this.guarded(label, () => {
      if (this.turnTimeouts.get(roomId) === timeout) this.turnTimeouts.delete(roomId)
      fn()
    }), ms)
    this.turnTimeouts.set(roomId, timeout)
  }

  /** Stop the countdowns of the current turn (drawing timer + custom word timer) */
  private clearTurnTimers(roomId: string): void {
    const timer = this.timers.get(roomId)
    if (timer) clearInterval(timer)
    this.timers.delete(roomId)
    const cwTimer = this.customWordTimers.get(roomId)
    if (cwTimer) clearInterval(cwTimer)
    this.customWordTimers.delete(roomId)
    this.roundStartTimes.delete(roomId)
    this.clearDrawerGrace(roomId)
  }

  private clearDrawerGrace(roomId: string): void {
    const timer = this.drawerGraceTimers.get(roomId)
    if (timer) clearTimeout(timer)
    this.drawerGraceTimers.delete(roomId)
  }

  /**
   * The drawer's connection dropped mid-turn. A refresh or a network blip
   * reconnects within seconds, so keep the turn alive briefly instead of
   * throwing it away; end it only if they are still gone afterwards.
   */
  private startDrawerGrace(roomId: string, drawerId: string, drawerName: string): void {
    this.clearDrawerGrace(roomId)
    const timer = setTimeout(this.guarded('drawer grace', () => {
      this.drawerGraceTimers.delete(roomId)
      const room = this.roomManager.getRoom(roomId)
      // Reclaiming the seat gives the drawer a new ID, and a new turn has a different drawer
      if (!room || room.drawer !== drawerId || !this.activeTurns.has(roomId)) return
      this.systemMessage(roomId, `${drawerName} didn't come back — turn skipped!`)
      this.endTurn(roomId)
    }), GameManager.DRAWER_GRACE_MS)
    this.drawerGraceTimers.set(roomId, timer)
  }

  /** Clean up all game-related state for a room (timers, strokes, tracking Maps) */
  private cleanupGameState(roomId: string): void {
    this.clearTurnTimers(roomId)
    const pending = this.turnTimeouts.get(roomId)
    if (pending) clearTimeout(pending)
    this.turnTimeouts.delete(roomId)
    this.activeTurns.delete(roomId)
    this.drawnThisRound.delete(roomId)
    this.canvasStrokes.delete(roomId)
    this.canvasPointCounts.delete(roomId)
    this.cooldownRooms.delete(roomId)
    this.roomDrawCounts.delete(roomId)
    this.altAnswers.delete(roomId)
    this.roomReactions.delete(roomId)
    this.playerStreaks.delete(roomId)
    this.revealedHintPositions.delete(roomId)
    this.roomRerolls.delete(roomId)
    this.waitingNoticeRooms.delete(roomId)
    this.usedCharacters.delete(roomId)
  }

  // ---------------------------------------------------------------------------
  // Words and hints
  // ---------------------------------------------------------------------------

  private loadCharacterData(): void {
    const __filename = fileURLToPath(import.meta.url)
    const __dirname = path.dirname(__filename)

    // Find server root (dir with package.json) - works in both dev and prod
    let serverRoot = __dirname
    while (!fs.existsSync(path.join(serverRoot, 'package.json'))) {
      serverRoot = path.dirname(serverRoot)
    }
    // Data directory is at the monorepo root (parent of server/)
    const dataPath = path.join(serverRoot, '..', 'data')
    const imagesPath = path.join(serverRoot, 'public', 'images')

    const themes = [
      { key: 'lol', file: 'lolChampions.json' },
      { key: 'elden-ring', file: 'eldenRingBosses.json' },
      { key: 'dbd', file: 'dbdKillers.json' },
      { key: 'game-titles', file: 'gameTitles.json' },
      { key: 'anime', file: 'animeCharacters.json' },
    ]

    for (const { key, file } of themes) {
      try {
        const data = JSON.parse(
          fs.readFileSync(path.join(dataPath, file), 'utf-8')
        ) as CharacterData[]
        this.characterData.set(key, data)
        console.log(`[Data] Loaded ${data.length} characters for theme '${key}'`)
      } catch (err) {
        console.error(`[Data] Failed to load ${file}:`, err)
        this.characterData.set(key, [])
      }
      this.indexReferenceImages(key, imagesPath)
    }
  }

  /**
   * Map each character to the image file that actually exists on disk. File
   * names do not follow one convention ("Goku" -> goku.webp, "Sailor Moon" ->
   * Sailor_Moon.webp), and a guessed name that only differs in case works on
   * Windows but 404s on a Linux host, so the server resolves the real name once.
   */
  private indexReferenceImages(theme: string, imagesPath: string): void {
    const folder = THEME_IMAGE_FOLDERS[theme]
    const index = new Map<string, string>()
    this.referenceImages.set(theme, index)
    if (!folder) return

    let files: string[]
    try {
      files = fs.readdirSync(path.join(imagesPath, folder))
    } catch (err) {
      console.error(`[Data] Could not read reference images for '${theme}':`, err)
      return
    }
    for (const fileName of files) {
      const ext = path.extname(fileName)
      if (ext.toLowerCase() !== '.webp') continue
      index.set(imageKey(path.basename(fileName, ext)), `/images/${folder}/${encodeURIComponent(fileName)}`)
    }

    const missing = (this.characterData.get(theme) || []).filter((c) => !index.has(imageKey(c.name)))
    if (missing.length > 0) {
      console.warn(`[Data] No reference image for ${missing.length} '${theme}' character(s): ${missing.map((c) => c.name).join(', ')}`)
    }
  }

  private referenceImageFor(theme: string, character: CharacterData): string | undefined {
    return this.referenceImages.get(character.sourceTheme ?? theme)?.get(imageKey(character.name))
  }

  /** Pick a character for the room's next word, never repeating one within a game */
  private selectRandomCharacter(room: Room): CharacterData {
    let pool: CharacterData[]
    if (room.theme === 'crossverse') {
      // Pool from all non-custom themes, tagging each with its source theme
      pool = []
      for (const [key, chars] of this.characterData.entries()) {
        for (const c of chars) {
          pool.push({ ...c, sourceTheme: key })
        }
      }
    } else {
      pool = this.characterData.get(room.theme) || []
    }
    if (pool.length === 0) return { name: 'Unknown', hintLength: 7 }

    let used = this.usedCharacters.get(room.id)
    if (!used) {
      used = new Set()
      this.usedCharacters.set(room.id, used)
    }
    const seen = used
    let candidates = pool.filter((c) => !seen.has(c.name.toLowerCase()))
    if (candidates.length === 0) {
      // A long game went through the whole list: start over, but still avoid
      // handing out the word that is on the table right now
      seen.clear()
      const current = room.answer?.toLowerCase()
      candidates = pool.filter((c) => c.name.toLowerCase() !== current)
      if (candidates.length === 0) candidates = pool
    }
    const character = candidates[Math.floor(Math.random() * candidates.length)]
    seen.add(character.name.toLowerCase())
    return character
  }

  /**
   * Build the hint string: hidden letters as "_", revealed ones in upper case,
   * punctuation shown as-is, words separated by a wider gap.
   * `revealed` holds indexes into the sequence of hidden characters.
   */
  private renderHint(answer: string, revealed: ReadonlySet<number>): string {
    let result = ''
    let hiddenIdx = 0
    for (const c of answer) {
      if (c === ' ') {
        result += '  '
      } else if (isHiddenChar(c)) {
        result += (revealed.has(hiddenIdx) ? c.toUpperCase() : '_') + ' '
        hiddenIdx++
      } else {
        result += c + ' '
      }
    }
    return result.trim()
  }

  private generateHint(name: string): string {
    return this.renderHint(name, new Set())
  }

  private getDynamicHint(roomId: string, answer: string, timeElapsed: number, drawTime: number): string {
    let revealed = this.revealedHintPositions.get(roomId)
    if (!revealed) {
      revealed = new Set()
      this.revealedHintPositions.set(roomId, revealed)
    }

    // Don't reveal during first 30 seconds
    if (timeElapsed < 30) return this.renderHint(answer, revealed)

    // Maximum letters that can be revealed (50% max, but min 1 per 3 letters)
    const letterCount = [...answer].filter(isHiddenChar).length
    const maxReveals = Math.max(Math.ceil(letterCount / 3), Math.floor(letterCount * 0.5))

    // Current reveal count based on time progression (30s to drawTime)
    const span = Math.max(drawTime - 30, 1)
    const progress = Math.min((timeElapsed - 30) / span, 1)
    const targetReveals = Math.min(Math.ceil(progress * maxReveals), maxReveals)

    if (revealed.size < targetReveals) {
      const candidates: number[] = []
      for (let i = 0; i < letterCount; i++) {
        if (!revealed.has(i)) candidates.push(i)
      }
      while (revealed.size < targetReveals && candidates.length > 0) {
        const idx = Math.floor(Math.random() * candidates.length)
        revealed.add(candidates[idx])
        candidates.splice(idx, 1)
      }
    }

    return this.renderHint(answer, revealed)
  }

  // ---------------------------------------------------------------------------
  // Validation
  // ---------------------------------------------------------------------------

  private validateUsername(name: unknown): string {
    if (typeof name !== 'string') throw new GameError('Invalid username')
    const trimmed = name.trim()
    if (trimmed.length < 1 || trimmed.length > 20) throw new GameError('Username must be 1-20 characters')
    if (!/^[a-zA-Z0-9_ -]{1,20}$/.test(trimmed)) throw new GameError('Username can only contain letters, numbers, spaces, hyphens, and underscores')
    return trimmed
  }

  /**
   * Two players in a room never share a name (compared without case): a second
   * "Sam" becomes "Sam 2". Otherwise the scoreboard and chat are ambiguous, and
   * a player could pose as someone else.
   */
  private uniqueUsername(room: Room, wanted: string): string {
    const taken = new Set(room.players.map((p) => p.username.toLowerCase()))
    if (!taken.has(wanted.toLowerCase())) return wanted
    for (let n = 2; n <= room.players.length + 2; n++) {
      const suffix = ` ${n}`
      const candidate = wanted.slice(0, 20 - suffix.length).trimEnd() + suffix
      if (!taken.has(candidate.toLowerCase())) return candidate
    }
    return wanted
  }

  /** Build a clean GameConfig from untrusted input (never store the client's object) */
  private validateConfig(raw: unknown): GameConfig {
    if (!raw || typeof raw !== 'object') throw new GameError('Invalid config')
    const config = raw as Record<string, unknown>
    if (typeof config.theme !== 'string' || !VALID_THEMES.includes(config.theme as Theme)) throw new GameError('Invalid theme')
    if (typeof config.rounds !== 'number' || !Number.isInteger(config.rounds) || config.rounds < 1 || config.rounds > 10) throw new GameError('Invalid rounds')
    if (typeof config.drawTime !== 'number' || !VALID_DRAW_TIMES.includes(config.drawTime)) throw new GameError('Invalid draw time')
    if (typeof config.maxPlayers !== 'number' || !Number.isInteger(config.maxPlayers) || config.maxPlayers < 2 || config.maxPlayers > 20) {
      throw new GameError('Invalid max players')
    }
    return {
      theme: config.theme as Theme,
      rounds: config.rounds as GameConfig['rounds'],
      drawTime: config.drawTime as GameConfig['drawTime'],
      maxPlayers: config.maxPlayers,
      hintsEnabled: config.hintsEnabled !== false,
    }
  }

  /**
   * Validate an untrusted stroke and rebuild it from known fields only, so
   * nothing the client attached (extra properties, a spoofed userId) is relayed
   * to other players or stored.
   */
  private sanitizeStroke(raw: unknown, userId: string): DrawStroke | null {
    if (!raw || typeof raw !== 'object') return null
    const s = raw as Record<string, unknown>
    if (typeof s.roomId !== 'string' || !ROOM_ID_RE.test(s.roomId)) return null
    if (typeof s.tool !== 'string' || !VALID_TOOLS.includes(s.tool as Tool)) return null
    if (s.partial !== undefined && typeof s.partial !== 'boolean') return null
    if (typeof s.size !== 'number' || !Number.isFinite(s.size) || s.size < 1 || s.size > 100) return null
    if (typeof s.color !== 'string' || !COLOR_RE.test(s.color)) return null

    const maxPoints = s.partial ? GameManager.MAX_POINTS_PARTIAL : GameManager.MAX_POINTS_COMPLETE
    if (!Array.isArray(s.points) || s.points.length < 1 || s.points.length > maxPoints) return null

    const points: { x: number; y: number }[] = []
    for (const p of s.points as unknown[]) {
      if (!p || typeof p !== 'object') return null
      const { x, y } = p as { x?: unknown; y?: unknown }
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null
      if (x < 0 || x > CANVAS_WIDTH || y < 0 || y > CANVAS_HEIGHT) return null
      points.push({ x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 })
    }

    const stroke: DrawStroke = {
      roomId: s.roomId,
      userId,
      color: s.color,
      size: s.size,
      tool: s.tool as Tool,
      points,
    }
    if (s.partial) stroke.partial = true
    return stroke
  }

  // ---------------------------------------------------------------------------
  // Seats: joining, leaving, reconnecting
  // ---------------------------------------------------------------------------

  private issueSeatToken(playerId: string): string {
    const token = randomBytes(24).toString('base64url')
    this.seatTokens.set(playerId, token)
    return token
  }

  private seatTokenMatches(playerId: string, candidate: string): boolean {
    const expected = this.seatTokens.get(playerId)
    if (!expected) return false
    const a = Buffer.from(expected)
    const b = Buffer.from(candidate)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  private clearGraceTimer(roomId: string, playerId: string): void {
    const key = `${roomId}|${playerId}`
    const graceTimer = this.disconnectGraceTimers.get(key)
    if (graceTimer) {
      clearTimeout(graceTimer)
      this.disconnectGraceTimers.delete(key)
    }
  }

  /** Give the host role to `newHost` and tell the room */
  private transferHost(room: Room, newHost: Player): void {
    room.host = newHost.id
    for (const p of room.players) p.isHost = p.id === newHost.id
    console.log(`[Room] Host of ${room.id} is now ${newHost.username}`)
    this.io.to(room.id).emit('host-changed', {
      newHostId: newHost.id,
      newHostUsername: newHost.username,
    })
  }

  /** Best replacement host: someone connected and playing, else anyone connected, else anyone */
  private pickNewHost(room: Room, excludeId?: string): Player | undefined {
    const others = room.players.filter((p) => p.id !== excludeId)
    return others.find((p) => !p.disconnected && !p.isSpectator)
      ?? others.find((p) => !p.disconnected)
      ?? others[0]
  }

  /** Remove a player's seat and every per-player record that goes with it */
  private removeSeat(room: Room, playerId: string): void {
    this.roomManager.removePlayer(room.id, playerId)
    this.socketToRoom.delete(playerId)
    this.seatTokens.delete(playerId)
    this.clearGraceTimer(room.id, playerId)
    this.playerStreaks.get(room.id)?.delete(playerId)
    // A host who is gone for good has no role to come back to
    if (this.absentHosts.get(room.id) === playerId) this.absentHosts.delete(room.id)
  }

  /** Bring the room back to a consistent state after a seat was removed */
  private afterSeatRemoved(room: Room, leftId: string): void {
    const updatedRoom = this.roomManager.getRoom(room.id)

    if (!updatedRoom || updatedRoom.players.length === 0) {
      this.cleanupGameState(room.id)
      this.absentHosts.delete(room.id)
      this.roomManager.deleteRoom(room.id)
      console.log(`[Room] Deleted empty room ${room.id}`)
      return
    }

    if (updatedRoom.host === leftId) {
      const newHost = this.pickNewHost(updatedRoom)
      if (newHost) this.transferHost(updatedRoom, newHost)
    }

    if (updatedRoom.state === 'playing') {
      const seated = updatedRoom.players.filter((p) => !p.isSpectator).length
      if (seated < 2) {
        console.log(`[Game] Not enough players left in room ${room.id}, ending game`)
        this.finishGame(room.id, 'Everyone else left — not enough players to continue. Game over.')
      } else if (updatedRoom.drawer === leftId) {
        // The drawer left mid-turn: end the turn so guessers aren't stuck
        this.endTurn(room.id)
      } else {
        this.checkAllGuessed(room.id)
      }
    }

    this.io.to(room.id).emit('player-left', this.publicView(updatedRoom))
  }

  /** Validate everything first, so a rejected request never costs the player their current room */
  handleCreateRoom(socket: Socket, data: Record<string, unknown>): { roomId: string; playerToken: string } {
    const username = this.validateUsername(data.username)
    const config = this.validateConfig(data.config)

    this.handleLeaveRoom(socket)

    const room = this.roomManager.createRoom(socket.id, username, config)
    socket.join(room.id)
    this.socketToRoom.set(socket.id, room.id)
    const playerToken = this.issueSeatToken(socket.id)
    console.log(`[Room] Created room ${room.id} by ${username} (${socket.id})`)
    this.io.to(room.id).emit('room-created', room)
    return { roomId: room.id, playerToken }
  }

  handleJoinRoom(socket: Socket, roomId: string, username: unknown): { room: Room; playerToken: string } {
    const validatedUsername = this.validateUsername(username)

    const room = this.roomManager.getRoom(roomId)
    if (!room) throw new GameError('Room not found')

    // Already seated here (e.g. the host opened their own invite link): keep the seat
    if (room.players.some((p) => p.id === socket.id)) {
      const token = this.seatTokens.get(socket.id) ?? this.issueSeatToken(socket.id)
      return { room: this.viewFor(room, socket.id), playerToken: token }
    }
    if (room.players.length >= room.maxPlayers) throw new GameError('Room is full')

    // Leave any other room first
    this.handleLeaveRoom(socket)

    const seatName = this.uniqueUsername(room, validatedUsername)
    console.log(`[Room] Player ${seatName} (${socket.id}) joining room ${roomId}`)
    const updatedRoom = this.roomManager.addPlayer(roomId, socket.id, seatName)
    socket.join(roomId)
    this.socketToRoom.set(socket.id, roomId)
    const playerToken = this.issueSeatToken(socket.id)
    console.log(`[Room] Room ${roomId} now has ${updatedRoom.players.length} players, state: ${updatedRoom.state}`)

    // Notify OTHER players that someone joined
    socket.to(roomId).emit('player-joined', this.publicView(updatedRoom))

    // Client checks room.state to know if game is already in progress
    return { room: this.publicView(updatedRoom), playerToken }
  }

  /** Move a seat (score, host/drawer role, votes, streak) to a new socket ID */
  private reseat(room: Room, seat: Player, socket: Socket): void {
    const roomId = room.id
    const oldId = seat.id
    console.log(`[Room] ${seat.username} reclaiming seat in ${roomId} (${oldId} -> ${socket.id})`)

    // The old connection may still look alive to the server (the client noticed
    // the drop first, or the tab was duplicated). It no longer owns the seat.
    this.socketToRoom.delete(oldId)
    const oldSocket = this.io.sockets.sockets.get(oldId)
    if (oldSocket) {
      oldSocket.leave(roomId)
      oldSocket.emit('session-replaced')
    }

    const wasDisconnected = !!seat.disconnected
    seat.id = socket.id
    seat.disconnected = false

    if (room.scores[oldId] !== undefined) {
      room.scores[socket.id] = room.scores[oldId]
      delete room.scores[oldId]
    }
    if (room.host === oldId) room.host = socket.id
    if (room.drawer === oldId) {
      room.drawer = socket.id
      // The drawer is back in time: their turn carries on
      this.clearDrawerGrace(roomId)
    }
    room.correctGuessers = room.correctGuessers.map((id: string) => (id === oldId ? socket.id : id))

    const streaks = this.playerStreaks.get(roomId)
    const streak = streaks?.get(oldId)
    if (streaks && streak !== undefined) {
      streaks.set(socket.id, streak)
      streaks.delete(oldId)
    }
    const drawn = this.drawnThisRound.get(roomId)
    if (drawn?.delete(oldId)) drawn.add(socket.id)
    const voted = this.roomReactions.get(roomId)?.voted
    const vote = voted?.get(oldId)
    if (voted && vote !== undefined) {
      voted.set(socket.id, vote)
      voted.delete(oldId)
    }
    const token = this.seatTokens.get(oldId)
    if (token !== undefined) {
      this.seatTokens.set(socket.id, token)
      this.seatTokens.delete(oldId)
    }
    this.clearGraceTimer(roomId, oldId)

    // The host is back from a refresh or a dropped connection: the player who
    // was covering for them hands the role back
    if (this.absentHosts.get(roomId) === oldId) {
      this.absentHosts.delete(roomId)
      if (room.host !== socket.id) this.transferHost(room, seat)
    }

    // A room must never be left with a host who cannot act
    const host = room.players.find((p) => p.id === room.host)
    if (!host || host.disconnected) this.transferHost(room, seat)

    if (wasDisconnected) this.systemMessage(roomId, `${seat.username} reconnected!`)
  }

  /**
   * Rejoin a room after a socket reconnection or page refresh (new socket ID).
   * A seat can only be reclaimed with the secret token issued when it was
   * first taken — knowing the player's name is not enough.
   */
  handleRejoinRoom(socket: Socket, roomId: string, username: unknown, token: unknown): { room: RoomSnapshot; playerToken: string } | null {
    const room = this.roomManager.getRoom(roomId)
    if (!room) return null

    let validatedUsername: string
    try {
      validatedUsername = this.validateUsername(username)
    } catch {
      return null
    }

    let seat = room.players.find((p) => p.id === socket.id)
    if (!seat) {
      // Joining this room means leaving whichever other room this socket was in
      this.handleLeaveRoom(socket)

      if (typeof token === 'string' && token.length > 0 && token.length <= 64) {
        const owned = room.players.find((p) => this.seatTokenMatches(p.id, token))
        if (owned) {
          this.reseat(room, owned, socket)
          seat = owned
        }
      }
    }

    if (!seat) {
      const seatName = this.uniqueUsername(room, validatedUsername)
      console.log(`[Room] Player ${seatName} (${socket.id}) rejoining room ${roomId} as a new player`)
      try {
        this.roomManager.addPlayer(roomId, socket.id, seatName)
      } catch {
        return null // e.g. room is full
      }
    }

    socket.join(roomId)
    this.socketToRoom.set(socket.id, roomId)
    const playerToken = this.seatTokens.get(socket.id) ?? this.issueSeatToken(socket.id)

    // Notify others (room refresh; player-left doubles as a generic roster update)
    socket.to(roomId).emit('player-left', this.publicView(room))

    // Return room with canvas strokes so client can replay
    const strokes = this.canvasStrokes.get(roomId) || []
    return { room: { ...this.viewFor(room, socket.id), canvasStrokes: strokes }, playerToken }
  }

  handleLeaveRoom(socket: Socket): void {
    const roomId = this.socketToRoom.get(socket.id)
    if (!roomId) return
    this.socketToRoom.delete(socket.id)
    socket.leave(roomId)
    const room = this.roomManager.getRoom(roomId)
    if (!room) return
    const player = room.players.find((p) => p.id === socket.id)
    if (!player) return
    this.removeSeat(room, socket.id)
    this.systemMessage(roomId, `${player.username} left the game.`)
    this.afterSeatRemoved(room, socket.id)
  }

  handleDisconnect(socket: Socket): void {
    const roomId = this.socketToRoom.get(socket.id)
    if (!roomId) return
    this.socketToRoom.delete(socket.id)

    const room = this.roomManager.getRoom(roomId)
    const player = room?.players.find((p) => p.id === socket.id)
    if (!room || !player) return

    // Don't remove immediately — transient drops (tab throttling, wifi blips,
    // reconnects) are common. Mark disconnected and give a grace period.
    player.disconnected = true
    console.log(`[Room] ${player.username} (${socket.id}) disconnected from ${roomId}, grace period started`)

    this.systemMessage(roomId, `${player.username} lost connection — waiting for them to return...`)

    // Hand host duties to a connected player so the room isn't stuck while they're gone
    if (room.host === socket.id) {
      const newHost = room.players.find((p) => !p.disconnected && !p.isSpectator)
        ?? room.players.find((p) => !p.disconnected)
      if (newHost) {
        // Remember who to give the role back to. If the stand-in drops too,
        // the original host is still the one it belongs to.
        if (!this.absentHosts.has(roomId)) this.absentHosts.set(roomId, socket.id)
        this.transferHost(room, newHost)
      }
    }

    this.io.to(roomId).emit('player-left', this.publicView(room))

    if (room.state === 'playing') {
      if (room.drawer === socket.id) {
        // The drawer dropped mid-turn: wait briefly for them, then end the
        // turn so guessers aren't stuck
        if (this.activeTurns.has(roomId)) this.startDrawerGrace(roomId, socket.id, player.username)
      } else {
        this.checkAllGuessed(roomId)
      }
    }

    // After the grace period, remove them for real (unless they reclaimed the seat)
    const playerId = socket.id
    const key = `${roomId}|${playerId}`
    const graceTimer = setTimeout(this.guarded('disconnect grace', () => {
      this.disconnectGraceTimers.delete(key)
      const r = this.roomManager.getRoom(roomId)
      const p = r?.players.find((pp) => pp.id === playerId)
      if (!r || !p || !p.disconnected) return
      console.log(`[Room] ${p.username} (${playerId}) did not reconnect, removing from ${roomId}`)
      this.removeSeat(r, playerId)
      this.systemMessage(roomId, `${p.username} left the game.`)
      this.afterSeatRemoved(r, playerId)
    }), GameManager.DISCONNECT_GRACE_MS)
    this.disconnectGraceTimers.set(key, graceTimer)
  }

  handleKickPlayer(socket: Socket, roomId: string, targetId: unknown): void {
    const room = this.roomManager.getRoom(roomId)
    if (!room) throw new GameError('Room not found')
    if (room.host !== socket.id) throw new GameError('Only the host can kick players')
    if (typeof targetId !== 'string' || targetId.length === 0 || targetId.length > 64) throw new GameError('Player not found')
    if (targetId === socket.id) throw new GameError('Cannot kick yourself')

    const target = room.players.find((p) => p.id === targetId)
    if (!target) throw new GameError('Player not found')

    console.log(`[Game] Host kicking ${target.username} from ${roomId}`)

    // Tell the kicked player, then cut them off from the room's broadcasts
    this.io.to(targetId).emit('kicked')
    this.io.in(targetId).socketsLeave(roomId)

    this.removeSeat(room, targetId)
    this.systemMessage(roomId, `${target.username} was kicked by the host.`)
    this.afterSeatRemoved(room, targetId)
  }

  handleToggleSpectator(socket: Socket, roomId: string): { success: boolean; isSpectator?: boolean; error?: string } {
    const room = this.roomManager.getRoom(roomId)
    if (!room) return { success: false, error: 'Room not found' }

    const player = room.players.find((p) => p.id === socket.id)
    if (!player) return { success: false, error: 'Player not in room' }

    // Can't toggle while drawing
    if (room.state === 'playing' && room.drawer === socket.id) {
      return { success: false, error: 'Cannot toggle while drawing' }
    }

    const newSpectator = !player.isSpectator
    player.isSpectator = newSpectator

    // If the host becomes a spectator, hand the role to a connected player who is playing
    if (newSpectator && room.host === socket.id) {
      const newHost = room.players.find((p) => p.id !== socket.id && !p.isSpectator && !p.disconnected)
      if (newHost) this.transferHost(room, newHost)
    }

    // If un-spectating and there's no playing host, become host
    if (!newSpectator && !room.players.some((p) => p.id === room.host && !p.isSpectator)) {
      this.transferHost(room, player)
    }

    // Check if game needs to end (not enough active players)
    if (room.state === 'playing' && this.getActivePlayers(room).length < 2) {
      this.finishGame(roomId, 'Not enough players to continue — game over.')
      return { success: true, isSpectator: newSpectator }
    }

    this.io.to(roomId).emit('spectator-update', this.publicView(room))
    if (room.state === 'playing') this.checkAllGuessed(roomId)
    return { success: true, isSpectator: newSpectator }
  }

  // ---------------------------------------------------------------------------
  // Lobby
  // ---------------------------------------------------------------------------

  handleReady(socket: Socket, roomId: string): void {
    const room = this.roomManager.getRoom(roomId)
    if (!room) throw new GameError('Room not found')

    // Toggle ready
    const player = room.players.find((p) => p.id === socket.id)
    if (!player) throw new GameError('Player not in room')
    player.ready = !player.ready
    console.log(`[Room] Player ${socket.id} ready=${player.ready} in room ${roomId}`)

    this.io.to(roomId).emit('player-ready', this.publicView(room))
  }

  handleEnterFreeDraw(socket: Socket, roomId: string): void {
    const room = this.roomManager.getRoom(roomId)
    if (!room) throw new GameError('Room not found')
    if (room.host !== socket.id) throw new GameError('Only host can enter free draw')
    if (room.state === 'playing') throw new GameError('Game already in progress')

    console.log(`[Game] Host entering free draw in room ${roomId}`)
    this.roomManager.updateRoomState(roomId, 'results')
    this.io.to(roomId).emit('game-started', this.publicView(room))
  }

  handleUpdateSettings(socket: Socket, roomId: string, rawSettings: unknown): void {
    const room = this.roomManager.getRoom(roomId)
    if (!room) throw new GameError('Room not found')
    if (room.host !== socket.id) throw new GameError('Only the host can update settings')
    if (room.state === 'playing') throw new GameError('Cannot change settings while game is in progress')
    if (!rawSettings || typeof rawSettings !== 'object') throw new GameError('Invalid settings')
    const settings = rawSettings as Record<string, unknown>

    if (typeof settings.theme === 'string' && VALID_THEMES.includes(settings.theme as Theme)) {
      room.theme = settings.theme as Theme
    }
    if (typeof settings.rounds === 'number' && VALID_ROUNDS.includes(settings.rounds)) {
      room.totalRounds = settings.rounds
    }
    if (typeof settings.drawTime === 'number' && VALID_DRAW_TIMES.includes(settings.drawTime)) {
      room.drawTime = settings.drawTime
      room.timer = settings.drawTime
    }
    if (typeof settings.maxPlayers === 'number' && Number.isInteger(settings.maxPlayers) && settings.maxPlayers >= 2 && settings.maxPlayers <= 20) {
      room.maxPlayers = settings.maxPlayers
    }
    if (typeof settings.hintsEnabled === 'boolean') {
      room.hintsEnabled = settings.hintsEnabled
    }

    this.io.to(roomId).emit('settings-updated', this.publicView(room))
  }

  // ---------------------------------------------------------------------------
  // Game flow
  // ---------------------------------------------------------------------------

  /** Reset everything and start a fresh game; `event` tells clients which screen it came from */
  private beginGame(roomId: string, event: 'game-started' | 'game-restarted'): void {
    this.cleanupGameState(roomId)
    const room = this.roomManager.resetGameForRestart(roomId)

    // Shuffle player order so the host doesn't always draw first
    for (let i = room.players.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[room.players[i], room.players[j]] = [room.players[j], room.players[i]]
    }

    this.io.to(roomId).emit(event, this.publicView(room))

    // Delay first turn so clients can navigate from lobby to game page
    this.schedule(roomId, 1500, 'first turn', () => this.startTurn(roomId))
  }

  handleStartGame(socket: Socket, roomId: string): void {
    const room = this.roomManager.getRoom(roomId)
    if (!room) throw new GameError('Room not found')
    if (room.host !== socket.id) throw new GameError('Only host can start game')
    if (room.state === 'playing') throw new GameError('Game already in progress')
    if (this.getActivePlayers(room).length < 2) throw new GameError('Need at least 2 connected players to start')

    console.log(`[Game] Starting game in room ${roomId}`)
    this.beginGame(roomId, 'game-started')
  }

  handleRestartGame(socket: Socket, roomId: string): void {
    const room = this.roomManager.getRoom(roomId)
    if (!room) throw new GameError('Room not found')
    if (room.host !== socket.id) throw new GameError('Only host can restart game')
    if (this.getActivePlayers(room).length < 2) throw new GameError('Need at least 2 connected players to start')

    console.log(`[Game] Restarting game in room ${roomId}`)
    this.beginGame(roomId, 'game-restarted')
  }

  handleEndGame(socket: Socket, roomId: string): void {
    const room = this.roomManager.getRoom(roomId)
    if (!room) throw new GameError('Room not found')
    if (room.host !== socket.id) throw new GameError('Only host can end game')
    if (room.state !== 'playing') throw new GameError('Game is not in progress')

    console.log(`[Game] Host ending game early in room ${roomId}`)
    this.finishGame(roomId)
  }

  /** Stop everything and show the final scores */
  private finishGame(roomId: string, message?: string): void {
    const room = this.roomManager.getRoom(roomId)
    if (!room) return
    if (message) this.systemMessage(roomId, message)
    this.cleanupGameState(roomId)
    this.roomManager.updateRoomState(roomId, 'results')
    this.roomManager.setDrawer(roomId, undefined)
    this.roomManager.syncPlayerScores(roomId)
    this.io.to(roomId).emit('game-ended', room)
  }

  /** Refresh the "turn X of Y" counters shown to players */
  private updateTurnCounters(room: Room): void {
    const drawn = this.drawnThisRound.get(room.id)
    const active = this.getActivePlayers(room)
    room.turnsThisRound = active.length
    room.turnNumber = drawn ? active.filter((p) => drawn.has(p.id)).length : 0
  }

  /** True while someone still has to draw this round, or more rounds remain */
  private hasMoreTurns(room: Room): boolean {
    if (room.round < room.totalRounds) return true
    const drawn = this.drawnThisRound.get(room.id)
    return this.getActivePlayers(room).some((p) => !drawn?.has(p.id))
  }

  private startTurn(roomId: string): void {
    const room = this.roomManager.getRoom(roomId)
    // Game may have been ended/restarted while this call was queued
    if (!room || room.state !== 'playing' || this.activeTurns.has(roomId)) return

    const activePlayers = this.getActivePlayers(room)

    if (activePlayers.length < 2) {
      // If disconnected players are still within their grace period, hold the
      // game instead of ending it — they may come right back.
      const seated = room.players.filter((p) => !p.isSpectator).length
      if (seated >= 2) {
        if (!this.waitingNoticeRooms.has(roomId)) {
          this.waitingNoticeRooms.add(roomId)
          this.systemMessage(roomId, 'Waiting for players to reconnect...')
        }
        this.schedule(roomId, 5000, 'reconnect wait', () => this.startTurn(roomId))
        return
      }
      console.log(`[Game] Not enough players in ${roomId}, ending game`)
      this.finishGame(roomId, 'Not enough players to continue — game over.')
      return
    }
    this.waitingNoticeRooms.delete(roomId)

    // Pick the next drawer: the first active player who hasn't drawn this
    // round. Tracking who has drawn (instead of indexing by turn number) keeps
    // the order fair when players join, leave or spectate mid-game.
    let drawn = this.drawnThisRound.get(roomId)
    if (!drawn) {
      drawn = new Set()
      this.drawnThisRound.set(roomId, drawn)
    }
    const hasDrawn = drawn
    if (room.round < 1) room.round = 1
    let drawer = activePlayers.find((p) => !hasDrawn.has(p.id))
    if (!drawer) {
      if (room.round >= room.totalRounds) {
        this.finishGame(roomId)
        return
      }
      room.round++
      hasDrawn.clear()
      drawer = activePlayers[0]
    }
    hasDrawn.add(drawer.id)
    this.updateTurnCounters(room)
    this.activeTurns.add(roomId)

    console.log(`[Game] Room ${roomId}: round ${room.round}/${room.totalRounds}, turn ${room.turnNumber}/${room.turnsThisRound}, drawer: ${drawer.username}`)

    this.roomManager.setDrawer(roomId, drawer.id)
    this.roomManager.resetCorrectGuessers(roomId)

    // Fresh canvas, reactions and hint reveals for the new turn
    this.canvasStrokes.set(roomId, [])
    this.canvasPointCounts.set(roomId, 0)
    this.roomReactions.set(roomId, { likes: 0, dislikes: 0, voted: new Map() })
    this.revealedHintPositions.delete(roomId)
    this.altAnswers.delete(roomId)
    room.sourceTheme = undefined
    room.referenceImage = undefined
    room.timer = room.drawTime

    // Set reroll budget for this turn: crossverse=2, custom=0, others=1
    const maxRerolls = room.theme === 'crossverse' ? 2 : room.theme === 'custom' ? 0 : 1
    this.roomRerolls.set(roomId, maxRerolls)

    // Custom theme: drawer chooses a word
    if (room.theme === 'custom') {
      this.roomManager.setAnswer(roomId, '', '')
      this.roomManager.syncPlayerScores(roomId)

      // Everyone learns a word is being chosen: the drawer gets the picker,
      // guessers get a "drawer is choosing" notice
      this.io.to(roomId).emit('round-start', { ...this.publicView(room), customChoosing: true })

      // Emit choose-word to drawer with 45 sec
      this.io.to(drawer.id).emit('choose-word', { timeLimit: 45 })

      // Start 45-sec timer for word selection
      const drawerName = drawer.username
      let wordTimeRemaining = 45
      const wordTimer = setInterval(this.guarded('custom word timer', () => {
        wordTimeRemaining--
        this.io.to(roomId).emit('timer-update', { timeRemaining: Math.max(wordTimeRemaining, 0) })
        if (wordTimeRemaining <= 0) {
          // Drawer didn't choose — skip turn
          this.systemMessage(roomId, `${drawerName} didn't choose a word — turn skipped!`)
          this.endTurn(roomId)
        }
      }), 1000)
      this.customWordTimers.set(roomId, wordTimer)
      return
    }

    // Select character
    const character = this.selectRandomCharacter(room)
    const hint = this.generateHint(character.name)

    this.roomManager.setAnswer(roomId, character.name, hint)
    // Drawer-only extras: where the character is from (crossverse) and its reference picture
    room.sourceTheme = character.sourceTheme
    room.referenceImage = this.referenceImageFor(room.theme, character)
    if (character.altName) this.altAnswers.set(roomId, character.altName)
    this.roomManager.syncPlayerScores(roomId)

    // Record start time for scoring
    this.roundStartTimes.set(roomId, Date.now())

    // Send to drawer WITH answer, to others WITHOUT answer
    this.io.to(drawer.id).emit('round-start', this.viewFor(room, drawer.id))
    this.io.to(roomId).except(drawer.id).emit('round-start', this.publicView(room))

    this.startDrawingTimer(roomId)
  }

  private startDrawingTimer(roomId: string): void {
    const existing = this.timers.get(roomId)
    if (existing) clearInterval(existing)
    this.timers.delete(roomId)

    const room = this.roomManager.getRoom(roomId)
    if (!room || !this.activeTurns.has(roomId)) return

    // Reset hint reveals for this turn
    this.revealedHintPositions.delete(roomId)

    const drawTime = room.drawTime
    let timeRemaining = drawTime
    room.timer = timeRemaining

    const timer = setInterval(this.guarded('drawing timer', () => {
      timeRemaining = Math.max(timeRemaining - 1, 0)
      room.timer = timeRemaining
      const timeElapsed = drawTime - timeRemaining

      this.io.to(roomId).emit('timer-update', { timeRemaining })

      // Reveal letters for guessers (every ~5 seconds after the first 30s)
      if (room.hintsEnabled !== false && timeElapsed >= 30 && timeElapsed % 5 === 0 && room.drawer && room.answer) {
        // Keep the revealed hint on the room so later broadcasts (and players
        // who join mid-turn) carry it instead of resetting it to blanks
        room.hint = this.getDynamicHint(roomId, room.answer, timeElapsed, drawTime)
        this.io.to(roomId).except(room.drawer).emit('hint-update', { hint: room.hint })
      }

      if (timeRemaining <= 0) this.endTurn(roomId)
    }), 1000)

    this.timers.set(roomId, timer)
  }

  /** End the turn early once every connected guesser has the answer */
  private checkAllGuessed(roomId: string): void {
    const room = this.roomManager.getRoom(roomId)
    if (!room || room.state !== 'playing' || !room.drawer) return
    // Only while guesses are open (not during word selection or once the turn is wrapping up)
    if (!this.activeTurns.has(roomId) || !this.roundStartTimes.has(roomId)) return

    const guessers = this.getActivePlayers(room).filter((p) => p.id !== room.drawer)
    if (guessers.length === 0 || !guessers.every((p) => room.correctGuessers.includes(p.id))) return

    this.clearTurnTimers(roomId)
    this.schedule(roomId, 3000, 'all guessed', () => this.endTurn(roomId))
  }

  private endTurn(roomId: string): void {
    // Several things can end a turn (timer, skip, everyone guessed, the drawer
    // leaving). Only the first one counts.
    if (!this.activeTurns.delete(roomId)) return
    this.clearTurnTimers(roomId)

    const room = this.roomManager.getRoom(roomId)
    if (!room || room.state !== 'playing') return

    // Reset streaks for players who didn't guess this turn
    const streaks = this.playerStreaks.get(roomId)
    if (streaks) {
      for (const p of this.getActivePlayers(room)) {
        if (p.id !== room.drawer && !room.correctGuessers.includes(p.id)) {
          streaks.set(p.id, 0)
        }
      }
    }

    // Build recap data: top guesser (first correct), vote scores
    const reactions = this.roomReactions.get(roomId)
    const topGuesser = room.correctGuessers.length > 0
      ? room.players.find((p) => p.id === room.correctGuessers[0])?.username
      : undefined

    // Reveal the answer to everyone
    this.io.to(roomId).emit('round-ended', {
      answer: room.answer || '',
      scores: room.scores,
      topGuesser,
      totalGuessers: room.correctGuessers.length,
      drawerLikes: reactions?.likes || 0,
      drawerDislikes: reactions?.dislikes || 0,
    })

    room.turnIndex++

    if (!this.hasMoreTurns(room)) {
      this.finishGame(roomId)
      return
    }

    this.roomManager.resetRoundState(roomId)
    // 5 second cooldown between turns
    this.cooldownRooms.add(roomId)
    this.io.to(roomId).emit('turn-cooldown', { seconds: 5 })
    this.schedule(roomId, 5000, 'next turn', () => {
      this.cooldownRooms.delete(roomId)
      this.startTurn(roomId)
    })
  }

  // Called by game page on mount to recover state after navigation
  handleRequestGameState(socket: Socket, roomId: string): RoomSnapshot | null {
    const room = this.roomManager.getRoom(roomId)
    if (!room) return null

    const isPlayer = room.players.some((p) => p.id === socket.id)
    if (!isPlayer) return null

    // Include canvas strokes for mid-game joiners
    const strokes = this.canvasStrokes.get(roomId) || []
    return { ...this.viewFor(room, socket.id), canvasStrokes: strokes }
  }

  handleReroll(socket: Socket, roomId: string): { success: boolean; answer?: string; hint?: string; error?: string; sourceTheme?: string; referenceImage?: string } {
    const room = this.roomManager.getRoom(roomId)
    if (!room) throw new GameError('Room not found')
    if (room.drawer !== socket.id || !this.activeTurns.has(roomId)) throw new GameError('Only the drawer can reroll')
    if (room.theme === 'custom') throw new GameError('Cannot reroll in custom mode')

    // Check reroll budget
    const remaining = this.roomRerolls.get(roomId) ?? 0
    if (remaining <= 0) {
      return { success: false, error: 'No rerolls remaining' }
    }

    // Only allow reroll in the first 20 seconds of the round
    const roundStart = this.roundStartTimes.get(roomId)
    if (!roundStart) return { success: false, error: 'The turn is already ending' }
    if (Date.now() - roundStart > 20000) {
      return { success: false, error: 'Reroll is locked after 20 seconds' }
    }
    if (room.correctGuessers.length > 0) {
      return { success: false, error: 'Cannot reroll after someone has guessed' }
    }

    this.roomRerolls.set(roomId, remaining - 1)

    const character = this.selectRandomCharacter(room)
    const hint = this.generateHint(character.name)
    this.roomManager.setAnswer(roomId, character.name, hint)
    room.sourceTheme = character.sourceTheme
    room.referenceImage = this.referenceImageFor(room.theme, character)
    if (character.altName) {
      this.altAnswers.set(roomId, character.altName)
    } else {
      this.altAnswers.delete(roomId)
    }

    // Reset revealed hint positions for the new word
    this.revealedHintPositions.delete(roomId)

    // Reset round start time so scoring restarts from now
    this.roundStartTimes.set(roomId, Date.now())

    console.log(`[Game] Reroll in ${roomId}`)

    // Send new hint to all guessers
    this.io.to(roomId).except(socket.id).emit('reroll', { hint })
    return { success: true, answer: character.name, hint, sourceTheme: character.sourceTheme, referenceImage: room.referenceImage }
  }

  handleSubmitCustomWord(socket: Socket, roomId: string, word: unknown): { success: boolean; error?: string } {
    if (typeof word !== 'string') return { success: false, error: 'Invalid word' }
    const trimmed = word.trim().replace(/\s+/g, ' ')
    if (trimmed.length < 1 || trimmed.length > 16) return { success: false, error: 'Word must be 1-16 characters' }
    if (!/^[a-zA-Z0-9 ]+$/.test(trimmed)) return { success: false, error: 'Only letters, numbers, and spaces allowed' }

    const room = this.roomManager.getRoom(roomId)
    if (!room) return { success: false, error: 'Room not found' }
    if (room.drawer !== socket.id || !this.activeTurns.has(roomId)) return { success: false, error: 'Only the drawer can submit a word' }
    if (room.theme !== 'custom') return { success: false, error: 'Not a custom game' }
    // One word per turn: re-submitting would swap the answer and restart the clock
    if (room.answer) return { success: false, error: 'You already chose a word for this turn' }

    // Clear the word selection timer
    const wordTimer = this.customWordTimers.get(roomId)
    if (wordTimer) {
      clearInterval(wordTimer)
      this.customWordTimers.delete(roomId)
    }

    // Set the answer and hint
    const hint = this.generateHint(trimmed)
    this.roomManager.setAnswer(roomId, trimmed, hint)
    console.log(`[Game] Custom word chosen in ${roomId}`)

    // Record start time for scoring
    this.roundStartTimes.set(roomId, Date.now())

    // Notify drawer their word was accepted
    this.io.to(socket.id).emit('custom-word-accepted', { answer: trimmed, hint })
    // Send hint to guessers
    this.io.to(roomId).except(socket.id).emit('custom-word-accepted', { hint })

    // Start the drawing timer
    this.startDrawingTimer(roomId)

    return { success: true }
  }

  handleSkipTurn(socket: Socket, roomId: string): void {
    const room = this.roomManager.getRoom(roomId)
    if (!room) throw new GameError('Room not found')
    if (room.drawer !== socket.id || !this.activeTurns.has(roomId)) throw new GameError('Only the drawer can skip')

    console.log(`[Game] Drawer ${socket.id} skipping turn in ${roomId}`)

    const player = room.players.find((p) => p.id === socket.id)
    this.systemMessage(roomId, `${player?.username || 'Drawer'} skipped their turn!`)

    this.endTurn(roomId)
  }

  // ---------------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------------

  /** Per-room draw flood protection — returns false if room exceeded draw rate */
  private isRoomDrawAllowed(roomId: string): boolean {
    const now = Date.now()
    const entry = this.roomDrawCounts.get(roomId)
    if (!entry || now >= entry.resetTime) {
      this.roomDrawCounts.set(roomId, { count: 1, resetTime: now + 1000 })
      return true
    }
    entry.count++
    return entry.count <= GameManager.MAX_ROOM_DRAWS_PER_SECOND
  }

  /** Who may change the canvas right now: the drawer during a turn, any player in free draw */
  private canEditCanvas(room: Room, socketId: string): boolean {
    if (room.state === 'results') {
      return room.players.some((p) => p.id === socketId && !p.isSpectator)
    }
    if (room.state !== 'playing') return false
    return room.drawer === socketId && this.activeTurns.has(room.id) && !this.cooldownRooms.has(room.id)
  }

  private relayStroke(socket: Socket, stroke: DrawStroke): void {
    if (!stroke.partial) {
      const strokes = this.canvasStrokes.get(stroke.roomId) || []
      const storedPoints = this.canvasPointCounts.get(stroke.roomId) || 0
      if (strokes.length < GameManager.MAX_STORED_STROKES && storedPoints + stroke.points.length <= GameManager.MAX_STORED_POINTS) {
        strokes.push(stroke)
        this.canvasStrokes.set(stroke.roomId, strokes)
        this.canvasPointCounts.set(stroke.roomId, storedPoints + stroke.points.length)
      }
    }
    socket.to(stroke.roomId).emit('draw', stroke)
  }

  handleDraw(socket: Socket, raw: unknown): void {
    const stroke = this.sanitizeStroke(raw, socket.id)
    if (!stroke) return

    const room = this.roomManager.getRoom(stroke.roomId)
    // Permission first: events from sockets that may not draw must not eat the room's rate budget
    if (!room || !this.canEditCanvas(room, socket.id)) return
    if (!this.isRoomDrawAllowed(stroke.roomId)) return

    this.relayStroke(socket, stroke)
  }

  handleClearCanvas(socket: Socket, roomId: string): void {
    const room = this.roomManager.getRoom(roomId)
    if (!room) throw new GameError('Room not found')
    if (!this.canEditCanvas(room, socket.id)) throw new GameError('Only the drawer can clear')

    // Clear stored strokes
    this.canvasStrokes.set(roomId, [])
    this.canvasPointCounts.set(roomId, 0)

    // Broadcast clear to ALL players in the room (including sender)
    this.io.to(roomId).emit('canvas-cleared')
  }

  handleUndo(socket: Socket, roomId: string): void {
    const room = this.roomManager.getRoom(roomId)
    if (!room) throw new GameError('Room not found')
    if (!this.canEditCanvas(room, socket.id)) throw new GameError('Only the drawer can undo')

    // Remove last stroke from stored history
    const removed = this.canvasStrokes.get(roomId)?.pop()
    if (removed) {
      const storedPoints = this.canvasPointCounts.get(roomId) || 0
      this.canvasPointCounts.set(roomId, Math.max(storedPoints - removed.points.length, 0))
    }

    // Broadcast undo to all other players (sender already undid locally)
    socket.to(roomId).emit('undo')
  }

  // ---------------------------------------------------------------------------
  // Chat, guesses and reactions
  // ---------------------------------------------------------------------------

  private handleCorrectGuess(socket: Socket, roomId: string, room: Room, player: Player): { success: boolean; isCorrect: boolean } {
    room.correctGuessers.push(socket.id)
    const position = room.correctGuessers.length
    const ordinals: Record<number, string> = { 1: '1st', 2: '2nd', 3: '3rd' }
    const ordinal = ordinals[position] || `${position}th`

    this.io.to(roomId).emit('chat-message', {
      userId: socket.id,
      username: player.username,
      message: `${player.username} guessed correctly! (${ordinal})`,
      timestamp: Date.now(),
      isCorrect: true,
      isSystem: true,
      guessPosition: position,
    })

    const roundStart = this.roundStartTimes.get(roomId) || Date.now()
    const elapsedSeconds = Math.floor((Date.now() - roundStart) / 1000)
    const revealedCount = this.revealedHintPositions.get(roomId)?.size || 0
    // Scoring: 200 base, -2pts/sec time penalty, -10pts per revealed hint letter
    // 0s: 200, 10s: 180, 30s: 140, 60s: 80, with hints: -10 each
    // Minimum: 50 pts, plus position bonus for early guessers
    const positionBonus = position === 1 ? 25 : position === 2 ? 15 : position === 3 ? 5 : 0
    const points = Math.max(200 - (elapsedSeconds * 2) - (revealedCount * 10), 50) + positionBonus

    this.roomManager.updateScore(roomId, socket.id, points)
    if (room.drawer) {
      let drawerPoints = Math.floor(points * 0.15)
      const reactions = this.roomReactions.get(roomId)
      if (reactions) {
        const reactionBonus = (reactions.likes * 0.1) - (reactions.dislikes * 0.1)
        drawerPoints = Math.max(Math.floor(drawerPoints * (1 + reactionBonus)), 0)
      }
      this.roomManager.updateScore(roomId, room.drawer, drawerPoints)
    }

    // Update streak for the guesser
    let streaks = this.playerStreaks.get(roomId)
    if (!streaks) {
      streaks = new Map()
      this.playerStreaks.set(roomId, streaks)
    }
    const currentStreak = (streaks.get(socket.id) || 0) + 1
    streaks.set(socket.id, currentStreak)

    this.roomManager.syncPlayerScores(roomId)

    // Each player gets their own view: only the drawer and those who already
    // guessed see the answer
    for (const p of room.players) {
      if (p.disconnected) continue
      this.io.to(p.id).emit('guess-correct', {
        ...this.viewFor(room, p.id),
        // Extra data for the guesser who just got it right
        _guesserId: socket.id,
        _points: points,
        _streak: currentStreak,
        _position: position,
      })
    }

    this.checkAllGuessed(roomId)

    return { success: true, isCorrect: true }
  }

  private handleCloseGuess(socket: Socket, room: Room, player: Player, message: string): { success: boolean; isCorrect: boolean } {
    socket.emit('chat-message', {
      userId: socket.id,
      username: player.username,
      message: 'Your guess was close to the word!',
      timestamp: Date.now(),
      isClose: true,
      isSystem: true,
    })

    if (room.drawer) {
      this.io.to(room.drawer).emit('chat-message', {
        userId: socket.id,
        username: player.username,
        message,
        timestamp: Date.now(),
      })
    }

    return { success: true, isCorrect: false }
  }

  /**
   * A message that has the answer inside it ("is it goku?") would give the
   * round away. Deliver it only to players who already know the word. The
   * sender sees it appear as usual, so it tells them nothing about the answer.
   */
  private handleSpoiler(socket: Socket, room: Room, player: Player, message: string): { success: boolean; isCorrect: boolean } {
    const audience = new Set<string>([socket.id, ...room.correctGuessers])
    if (room.drawer) audience.add(room.drawer)
    this.io.to([...audience]).emit('chat-message', {
      userId: socket.id,
      username: player.username,
      message,
      timestamp: Date.now(),
    })
    return { success: true, isCorrect: false }
  }

  handleChatMessage(socket: Socket, roomId: string, rawMessage: unknown): { success: boolean; isCorrect?: boolean; error?: string } {
    if (typeof rawMessage !== 'string' || rawMessage.length > 200) {
      return { success: false, error: 'Message must be 1-200 characters' }
    }
    // Drop control characters; React escapes the rest on display
    // eslint-disable-next-line no-control-regex
    const message = rawMessage.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
    if (message.length === 0) return { success: false, error: 'Message must be 1-200 characters' }

    const room = this.roomManager.getRoom(roomId)
    if (!room) throw new GameError('Room not found')

    const player = room.players.find((p) => p.id === socket.id)
    if (!player) throw new GameError('Player not in room')

    const broadcast = () => {
      this.io.to(roomId).emit('chat-message', {
        userId: socket.id, username: player.username, message, timestamp: Date.now(),
      })
      return { success: true, isCorrect: false }
    }

    // Outside a game (lobby, free draw) chat is just chat
    if (room.state !== 'playing') return broadcast()

    if (this.cooldownRooms.has(roomId)) {
      return { success: false, error: 'Chat is paused until the next turn' }
    }
    if (player.id === room.drawer) return { success: false, error: 'You are the drawer and cannot chat' }
    if (player.isSpectator) return { success: false, error: 'Spectators cannot chat' }
    if (room.correctGuessers.includes(socket.id)) {
      return { success: false, error: 'You already guessed — no spoilers!' }
    }

    // Guesses only count while the word is open for guessing
    const guessable = this.activeTurns.has(roomId) && this.roundStartTimes.has(roomId)
    // A leading "the" is optional on both sides: "the trapper" matches
    // "Trapper", and "witcher" or "the witcher" both match "The Witcher"
    const key = (text: string) => {
      const normalized = normalizeForGuess(text)
      return normalized.startsWith('the ') ? normalized.slice(4) : normalized
    }
    const answer = guessable ? key(room.answer || '') : ''
    if (answer === '') return broadcast()

    const guess = key(message)
    const altAnswer = key(this.altAnswers.get(roomId) || '')

    if (guess === answer || (altAnswer !== '' && guess === altAnswer)) {
      return this.handleCorrectGuess(socket, roomId, room, player)
    }
    if (isClose(guess, answer) || isClose(guess, altAnswer)) {
      return this.handleCloseGuess(socket, room, player, message)
    }
    const mentions = (word: string) => word !== '' && ` ${guess} `.includes(` ${word} `)
    if (mentions(answer) || mentions(altAnswer)) {
      return this.handleSpoiler(socket, room, player, message)
    }
    return broadcast()
  }

  handleVoteReaction(socket: Socket, roomId: string, type: unknown): void {
    if (type !== 'like' && type !== 'dislike') return

    const room = this.roomManager.getRoom(roomId)
    if (!room) return
    if (room.state !== 'playing' || !this.activeTurns.has(roomId)) return
    if (room.drawer === socket.id) return // drawer can't vote
    const voter = room.players.find((p) => p.id === socket.id)
    if (!voter || voter.isSpectator) return

    let reactions = this.roomReactions.get(roomId)
    if (!reactions) {
      reactions = { likes: 0, dislikes: 0, voted: new Map() }
      this.roomReactions.set(roomId, reactions)
    }

    if (reactions.voted.has(socket.id)) return // already voted

    if (type === 'like') reactions.likes++
    else reactions.dislikes++
    reactions.voted.set(socket.id, type)

    this.io.to(roomId).emit('reaction-update', { likes: reactions.likes, dislikes: reactions.dislikes })
  }
}
