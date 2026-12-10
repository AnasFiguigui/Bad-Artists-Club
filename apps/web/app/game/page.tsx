'use client'

import { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { useRouter } from 'next/navigation'
import { initSocket, waitForSocketConnection } from '@/lib/socket'
import { gameStore } from '@/lib/store'
import { Room, ChatMessage as ChatMessageType, DrawStroke } from '@/lib/types'
import { Canvas, CanvasHandle } from '@/components/Canvas'
import { Chat, ChatHandle } from '@/components/Chat'
import { GameNavbar } from '@/components/GameNavbar'
import { PlayerLeaderboard } from '@/components/PlayerLeaderboard'
import { BrushControls } from '@/components/BrushControls'
import { getThemeConfig } from '@/lib/themeConfig'
import { playCorrectGuess, playTimerTick, playRoundStart, playGameEnd, playVote, playPlayerJoined } from '@/lib/sounds'
import { rand01 } from '@/lib/random'

/** Map theme key to the image folder name on the server */
const THEME_IMAGE_FOLDERS: Record<string, string> = {
  lol: 'lol',
  dbd: 'dbd',
  'elden-ring': 'eldenring',
  'game-titles': 'games',
  anime: 'animes',
}

/** Build the reference image URL for a given theme + answer */
function getReferenceImageUrl(theme: string, answer: string, sourceTheme?: string, serverPath?: string): string | null {
  const baseUrl = (process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001').replace(/\/$/, '')

  // The server knows which file actually exists and sends its exact path.
  // The name-based guess below is only a fallback for older servers.
  if (serverPath?.startsWith('/images/') && !serverPath.includes('..')) return `${baseUrl}${serverPath}`

  // crossverse: use the source theme's folder
  const effectiveTheme = theme === 'crossverse' ? (sourceTheme || '') : theme
  const folder = THEME_IMAGE_FOLDERS[effectiveTheme]
  if (!folder) return null

  // game-titles uses lowercase + underscores: "Resident Evil" → "resident_evil"
  if (effectiveTheme === 'game-titles') {
    const filename = answer.toLowerCase().replaceAll(' ', '_')
    return `${baseUrl}/images/${folder}/${filename}.webp`
  }
  // dbd and elden-ring use underscores: "Ghost face" → "Ghost_face"
  if (effectiveTheme === 'dbd' || effectiveTheme === 'elden-ring') {
    return `${baseUrl}/images/${folder}/${answer.replaceAll(' ', '_')}.webp`
  }
  // lol and anime: use encodeURIComponent (preserves spaces, special chars in filename)
  return `${baseUrl}/images/${folder}/${encodeURIComponent(answer)}.webp`
}

// ---------------------------------------------------------------------------
// Socket wiring — module-level so the GamePage component stays small.
// Handlers receive a context object bundling the page's setters and refs.
// ---------------------------------------------------------------------------

type Sock = ReturnType<typeof initSocket>
type GameRoom = Room & { canvasStrokes?: DrawStroke[] }
type ToolType = 'brush' | 'eraser' | 'fill' | 'line' | 'oval' | 'rect' | 'roundedRect' | 'triangle' | 'callout'

interface RecapData {
  answer: string
  topGuesser?: string
  totalGuessers: number
  drawerLikes: number
  drawerDislikes: number
}

interface SpeedBonus {
  id: number
  text: string
  x: number
  y: number
}

interface GameSocketCtx {
  roomId: string
  push: (path: string) => void
  canvasRef: React.RefObject<CanvasHandle | null>
  chatRef: React.RefObject<ChatHandle | null>
  mutedRef: React.RefObject<boolean>
  rerollLockTimerRef: React.RefObject<NodeJS.Timeout | null>
  cooldownIntervalRef: React.RefObject<NodeJS.Timeout | null>
  speedBonusIdRef: React.RefObject<number>
  load: { done: boolean }
  clearLoadTimeout: () => void
  replayStrokes: (strokes: DrawStroke[]) => void
  updateRoomHost: (newHostId: string) => void
  bumpBrushKey: () => void
  setRoom: React.Dispatch<React.SetStateAction<Room | null>>
  setIsDrawer: (v: boolean) => void
  setMessages: React.Dispatch<React.SetStateAction<ChatMessageType[]>>
  setRoundAnswer: (v: string | null) => void
  setGameEnded: (v: boolean) => void
  setCooldown: (v: number) => void
  setIsChoosingWord: (v: boolean) => void
  setCustomWordInput: (v: string) => void
  setLikes: (v: number) => void
  setDislikes: (v: number) => void
  setHasVoted: (v: boolean) => void
  setVoteType: (v: 'like' | 'dislike' | null) => void
  setVoteAnimating: (v: boolean) => void
  setShowRecap: (v: boolean) => void
  setRecapData: (v: RecapData | null) => void
  setRerollLocked: (v: boolean) => void
  setRerollsRemaining: (v: number) => void
  setTimeRemaining: (v: number) => void
  setNotification: (v: string | null) => void
  setPlayerStreaks: React.Dispatch<React.SetStateAction<Record<string, number>>>
  setSpeedBonuses: React.Dispatch<React.SetStateAction<SpeedBonus[]>>
  setShowCelebration: (v: boolean) => void
  setIsSpectator: (v: boolean) => void
}

function getMaxRerolls(theme: Room['theme']): number {
  if (theme === 'crossverse') return 2
  if (theme === 'custom') return 0
  return 1
}

/** Merge a room broadcast, preserving fields the sanitized payload omits */
function applyRoomUpdate(ctx: GameSocketCtx, updatedRoom: Room): void {
  ctx.setRoom((prev) => ({
    ...updatedRoom,
    answer: updatedRoom.answer ?? prev?.answer,
    drawer: updatedRoom.drawer ?? prev?.drawer,
    hint: updatedRoom.hint ?? prev?.hint,
    // only the drawer is ever sent this; roster broadcasts omit it
    sourceTheme: updatedRoom.sourceTheme ?? prev?.sourceTheme,
    referenceImage: updatedRoom.referenceImage ?? prev?.referenceImage,
  }))
}

function handleRoundStart(sock: Sock, ctx: GameSocketCtx, updatedRoom: Room & { customChoosing?: boolean }): void {
  console.log('[Game] round-start received, drawer:', updatedRoom.drawer)
  ctx.setRoom(updatedRoom)
  gameStore.setState({ room: updatedRoom })
  ctx.setIsDrawer(updatedRoom.drawer === sock.id)
  ctx.setMessages([])
  ctx.setRoundAnswer(null)
  ctx.setCooldown(0)
  ctx.setIsChoosingWord(!!updatedRoom.customChoosing)
  ctx.setTimeRemaining(updatedRoom.customChoosing ? 45 : updatedRoom.drawTime)
  ctx.setCustomWordInput('')
  ctx.setLikes(0)
  ctx.setDislikes(0)
  ctx.setHasVoted(false)
  ctx.setVoteType(null)
  ctx.setVoteAnimating(false)
  ctx.setShowRecap(false)
  ctx.setRecapData(null)
  ctx.setRerollLocked(false)
  ctx.setRerollsRemaining(getMaxRerolls(updatedRoom.theme))

  // Lock reroll after 20 seconds
  if (ctx.rerollLockTimerRef.current) clearTimeout(ctx.rerollLockTimerRef.current)
  ctx.rerollLockTimerRef.current = setTimeout(() => ctx.setRerollLocked(true), 20000)

  if (!ctx.mutedRef.current) playRoundStart()
  // Reset brush controls and chat input for new round
  ctx.bumpBrushKey()
  ctx.chatRef.current?.clearInput()
  // Reset canvas internal tool state to defaults (syncs with BrushControls remount)
  ctx.canvasRef.current?.setColor('#000000')
  ctx.canvasRef.current?.setSize(5)
  ctx.canvasRef.current?.setTool('brush')
  ctx.canvasRef.current?.clear()
  ctx.load.done = true
  ctx.clearLoadTimeout()
}

function showSpeedBonus(ctx: GameSocketCtx, points: number): void {
  const id = ++ctx.speedBonusIdRef.current
  const label = points >= 180 ? `+${points} FAST!` : `+${points}`
  const xPos = 30 + rand01() * 40
  ctx.setSpeedBonuses((prev) => [...prev, { id, text: label, x: xPos, y: 50 }])
  setTimeout(() => ctx.setSpeedBonuses((prev) => prev.filter((b) => b.id !== id)), 2000)
}

function handleGuessCorrect(ctx: GameSocketCtx, updatedRoom: Room & { _guesserId?: string; _points?: number; _streak?: number }): void {
  ctx.setRoom(updatedRoom)
  const { _guesserId, _points, _streak } = updatedRoom
  if (_guesserId && _streak) {
    ctx.setPlayerStreaks((prev) => ({ ...prev, [_guesserId]: _streak }))
  }
  if (!ctx.mutedRef.current) playCorrectGuess()
  if (_guesserId && _points && _points >= 120) showSpeedBonus(ctx, _points)
}

function handleGameEnded(ctx: GameSocketCtx, endedRoom: Room): void {
  ctx.setGameEnded(true)
  ctx.setRoom(endedRoom)
  ctx.setIsChoosingWord(false)
  ctx.setCooldown(0)
  if (ctx.cooldownIntervalRef.current) {
    clearInterval(ctx.cooldownIntervalRef.current)
    ctx.cooldownIntervalRef.current = null
  }
  ctx.setRoundAnswer(null)
  ctx.setTimeRemaining(0)
  ctx.setShowRecap(false)
  ctx.setPlayerStreaks({})
  gameStore.setState({ room: endedRoom })
  if (!ctx.mutedRef.current) playGameEnd()
  ctx.setShowCelebration(true)
  setTimeout(() => ctx.setShowCelebration(false), 5000)
  // Clear canvas for free draw mode
  ctx.canvasRef.current?.clear()
}

function handleTurnCooldown(ctx: GameSocketCtx, seconds: number): void {
  ctx.setCooldown(seconds)
  let remaining = seconds
  if (ctx.cooldownIntervalRef.current) clearInterval(ctx.cooldownIntervalRef.current)
  ctx.cooldownIntervalRef.current = setInterval(() => {
    remaining--
    ctx.setCooldown(remaining)
    if (remaining <= 0 && ctx.cooldownIntervalRef.current) {
      clearInterval(ctx.cooldownIntervalRef.current)
      ctx.cooldownIntervalRef.current = null
    }
  }, 1000)
}

function handleGameRestarted(ctx: GameSocketCtx, updatedRoom: Room): void {
  ctx.setRoom(updatedRoom)
  ctx.setGameEnded(false)
  ctx.setIsDrawer(false)
  ctx.setIsChoosingWord(false)
  ctx.setMessages([])
  ctx.setRoundAnswer(null)
  ctx.setCooldown(0)
  ctx.setPlayerStreaks({})
  ctx.setShowRecap(false)
  ctx.setRecapData(null)
  ctx.setShowCelebration(false)
  ctx.setLikes(0)
  ctx.setDislikes(0)
  ctx.setHasVoted(false)
  ctx.setVoteType(null)
  ctx.canvasRef.current?.clear()
  gameStore.setState({ room: updatedRoom })
}

function wireRoundEvents(sock: Sock, ctx: GameSocketCtx): void {
  sock.on('round-start', (room: Room & { customChoosing?: boolean }) => handleRoundStart(sock, ctx, room))
  sock.on('choose-word', () => ctx.setIsChoosingWord(true))
  sock.on('custom-word-accepted', (data: { answer?: string; hint?: string }) => {
    ctx.setIsChoosingWord(false)
    ctx.setRoom((prev) => (prev ? { ...prev, answer: data.answer, hint: data.hint } : prev))
  })
  sock.on('round-ended', (data: RecapData) => {
    console.log('[Game] round-ended, answer was:', data.answer)
    ctx.setIsChoosingWord(false)
    ctx.setRoundAnswer(data.answer)
    ctx.setRecapData({
      answer: data.answer,
      topGuesser: data.topGuesser,
      totalGuessers: data.totalGuessers,
      drawerLikes: data.drawerLikes,
      drawerDislikes: data.drawerDislikes,
    })
    ctx.setShowRecap(true)
  })
  sock.on('timer-update', ({ timeRemaining }: { timeRemaining: number }) => {
    const t = Math.max(0, Number(timeRemaining) || 0)
    ctx.setTimeRemaining(t)
    if (t <= 10 && t > 0 && !ctx.mutedRef.current) playTimerTick()
  })
  sock.on('reroll', ({ hint }: { hint: string }) => ctx.setRoom((prev) => (prev ? { ...prev, hint } : prev)))
  sock.on('hint-update', ({ hint }: { hint: string }) => ctx.setRoom((prev) => (prev ? { ...prev, hint } : prev)))
}

function wireRoomEvents(sock: Sock, ctx: GameSocketCtx): void {
  sock.on('player-joined', (updatedRoom: Room) => {
    applyRoomUpdate(ctx, updatedRoom)
    const newPlayer = updatedRoom.players.at(-1)
    if (newPlayer) {
      ctx.setNotification(`${newPlayer.username} joined the game!`)
      if (!ctx.mutedRef.current) playPlayerJoined()
      setTimeout(() => ctx.setNotification(null), 3000)
    }
  })
  sock.on('player-left', (updatedRoom: Room) => applyRoomUpdate(ctx, updatedRoom))
  sock.on('settings-updated', (updatedRoom: Room) => applyRoomUpdate(ctx, updatedRoom))
  sock.on('spectator-update', (updatedRoom: Room) => {
    applyRoomUpdate(ctx, updatedRoom)
    const me = updatedRoom.players.find((p) => p.id === sock.id)
    if (me) ctx.setIsSpectator(!!me.isSpectator)
  })
  sock.on('chat-message', (message: ChatMessageType) => ctx.setMessages((prev) => [...prev, message]))
  sock.on('kicked', () => {
    gameStore.getState().clearSession()
    alert('You have been kicked from the room.')
    ctx.push('/')
  })
  sock.on('session-replaced', () => {
    gameStore.getState().clearSession()
    alert('This game was opened in another tab or window, so this one was disconnected from it.')
    ctx.push('/')
  })
  sock.on('host-changed', ({ newHostId, newHostUsername }: { newHostId: string; newHostUsername: string }) => {
    ctx.updateRoomHost(newHostId)
    ctx.setNotification(`${newHostUsername} is now the host`)
    setTimeout(() => ctx.setNotification(null), 3000)
  })
  sock.on('reaction-update', (data: { likes: number; dislikes: number }) => {
    ctx.setLikes(data.likes)
    ctx.setDislikes(data.dislikes)
  })
}

function wireGameFlowEvents(sock: Sock, ctx: GameSocketCtx): void {
  sock.on('draw', (stroke: DrawStroke) => ctx.canvasRef.current?.drawStroke(stroke))
  sock.on('guess-correct', (room: Room & { _guesserId?: string; _points?: number; _streak?: number }) => handleGuessCorrect(ctx, room))
  sock.on('game-ended', (endedRoom: Room) => handleGameEnded(ctx, endedRoom))
  sock.on('turn-cooldown', ({ seconds }: { seconds: number }) => handleTurnCooldown(ctx, seconds))
  sock.on('game-restarted', (updatedRoom: Room) => handleGameRestarted(ctx, updatedRoom))
  sock.on('canvas-cleared', () => ctx.canvasRef.current?.clear())
  sock.on('undo', () => ctx.canvasRef.current?.undo())
}

const GAME_SOCKET_EVENTS = [
  'round-start', 'round-ended', 'choose-word', 'custom-word-accepted',
  'player-joined', 'player-left', 'timer-update', 'draw', 'chat-message',
  'guess-correct', 'game-ended', 'turn-cooldown', 'game-restarted',
  'canvas-cleared', 'undo', 'reroll', 'hint-update', 'kicked',
  'host-changed', 'settings-updated', 'reaction-update', 'spectator-update',
  'session-replaced',
] as const

/** Bring the whole page in line with a full room snapshot from the server */
function applySnapshot(sock: Sock, ctx: GameSocketCtx, snapshot: GameRoom, clearCanvasFirst: boolean): void {
  const { canvasStrokes, ...roomData } = snapshot
  ctx.setRoom(roomData)
  gameStore.setState({ room: roomData })
  ctx.setIsDrawer(roomData.drawer === sock.id)
  ctx.setGameEnded(roomData.state === 'results')
  ctx.setIsSpectator(!!roomData.players.find((p) => p.id === sock.id)?.isSpectator)
  ctx.setTimeRemaining(roomData.state === 'playing' ? Math.max(0, roomData.timer) : 0)
  // Custom theme: a turn that has a drawer but no hint yet is still in word selection
  ctx.setIsChoosingWord(roomData.state === 'playing' && roomData.theme === 'custom' && !!roomData.drawer && !roomData.hint)
  if (clearCanvasFirst) ctx.canvasRef.current?.clear()
  if (canvasStrokes && canvasStrokes.length > 0) {
    setTimeout(() => ctx.replayStrokes(canvasStrokes), 100)
  }
  ctx.load.done = true
  ctx.clearLoadTimeout()
}

/** Apply room state received from request-game-state (mount race recovery) */
function applyGameState(sock: Sock, ctx: GameSocketCtx, response: { success: boolean; room: GameRoom | null }): void {
  if (!response.success || !response.room || ctx.load.done) return
  console.log('[Game] Got game state from request-game-state')
  applySnapshot(sock, ctx, response.room, false)
}

async function requestInitialState(sock: Sock, ctx: GameSocketCtx, username: string): Promise<void> {
  try {
    await waitForSocketConnection(sock)
    sock.emit('request-game-state', { roomId: ctx.roomId }, (response: { success: boolean; room: GameRoom | null }) => {
      if (response.success && response.room) {
        applyGameState(sock, ctx, response)
      } else {
        // This socket isn't in the room (e.g. after a page refresh) — rejoin.
        // The server's reconnect grace lets us reclaim our seat, score intact.
        handleReconnect(sock, ctx, username)
      }
    })
  } catch (err) {
    console.error('[Game] Failed to request game state:', err)
  }
}

/** Rejoin the room after a socket reconnection (new socket ID) */
function handleReconnect(sock: Sock, ctx: GameSocketCtx, username: string): void {
  console.log('[Game] Socket reconnected, rejoining room...')
  // The seat token proves this is our seat, so the server gives it back
  // (score and all) instead of seating us as a brand-new player
  const token = gameStore.getState().playerToken
  sock.emit('rejoin-room', { roomId: ctx.roomId, username, token }, (response: { success: boolean; room: GameRoom | null; playerToken?: string }) => {
    if (response.success && response.room) {
      console.log('[Game] Rejoined room successfully')
      if (response.playerToken) gameStore.setState({ playerToken: response.playerToken })
      applySnapshot(sock, ctx, response.room, true)
    } else {
      console.warn('[Game] Failed to rejoin room, redirecting to home')
      gameStore.getState().clearSession()
      alert('Connection to the room was lost and it no longer exists.')
      ctx.push('/')
    }
  })
}

function SettingsModalContent({ room, gameEnded, themeColor, onClose, onApply, onEndGame }: Readonly<{
  room: Room
  gameEnded: boolean
  themeColor: string
  onClose: () => void
  onApply: (settings: { theme?: string; rounds?: number; drawTime?: number; hintsEnabled?: boolean }) => void
  onEndGame: () => void
}>) {
  const [pendingTheme, setPendingTheme] = useState(room.theme)
  const [pendingRounds, setPendingRounds] = useState(room.totalRounds)
  const [pendingDrawTime, setPendingDrawTime] = useState(room.drawTime)
  const [pendingHints, setPendingHints] = useState(room.hintsEnabled ?? true)

  const hasChanges = pendingTheme !== room.theme || pendingRounds !== room.totalRounds || pendingDrawTime !== room.drawTime || pendingHints !== (room.hintsEnabled ?? true)

  const handleApply = () => {
    const settings: { theme?: string; rounds?: number; drawTime?: number; hintsEnabled?: boolean } = {}
    if (pendingTheme !== room.theme) settings.theme = pendingTheme
    if (pendingRounds !== room.totalRounds) settings.rounds = pendingRounds
    if (pendingDrawTime !== room.drawTime) settings.drawTime = pendingDrawTime
    if (pendingHints !== (room.hintsEnabled ?? true)) settings.hintsEnabled = pendingHints
    onApply(settings)
    onClose()
  }

  return (
    <div className="bg-white/10 backdrop-blur-xl rounded-2xl p-6 border border-white/20 shadow-2xl w-full max-w-sm mx-4">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-bold text-white">Game Settings</h2>
        <button type="button" onClick={onClose} className="text-gray-400 hover:text-white transition-colors">
          <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
      <div className="space-y-3">
        {!gameEnded && (
          <p className="text-yellow-300 text-xs italic">Settings can only be changed after the game ends.</p>
        )}
        <div>
          <span className="text-xs text-gray-300 block mb-1">Theme</span>
          <div className="flex flex-wrap gap-1.5">
            {[
              { value: 'lol', label: 'LoL' },
              { value: 'elden-ring', label: 'Elden Ring' },
              { value: 'dbd', label: 'DbD' },
              { value: 'game-titles', label: 'Games' },
              { value: 'anime', label: 'Anime' },
              { value: 'crossverse', label: 'Crossverse' },
              { value: 'custom', label: 'Custom' },
            ].map((t) => (
              <button
                type="button"
                key={t.value}
                onClick={() => setPendingTheme(t.value as Room['theme'])}
                disabled={!gameEnded}
                className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-all ${
                  pendingTheme === t.value
                    ? 'text-white'
                    : 'bg-white/10 border-white/20 text-white/60 hover:bg-white/20 hover:text-white'
                } border disabled:opacity-50 disabled:cursor-not-allowed`}
                style={pendingTheme === t.value ? { backgroundColor: `${themeColor}66`, borderColor: `${themeColor}99` } : undefined}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
        <div>
          <span className="text-xs text-gray-300 block mb-1">Rounds</span>
          <div className="flex gap-1.5">
            {[3, 5, 8, 10].map((r) => (
              <button
                type="button"
                key={r}
                onClick={() => setPendingRounds(r)}
                disabled={!gameEnded}
                className={`flex-1 px-2.5 py-1 rounded-lg text-xs font-bold transition-all ${
                  pendingRounds === r
                    ? 'text-white'
                    : 'bg-white/10 border-white/20 text-white/60 hover:bg-white/20 hover:text-white'
                } border disabled:opacity-50 disabled:cursor-not-allowed`}
                style={pendingRounds === r ? { backgroundColor: `${themeColor}66`, borderColor: `${themeColor}99` } : undefined}
              >
                {r}
              </button>
            ))}
          </div>
        </div>
        <div>
          <span className="text-xs text-gray-300 block mb-1">Draw Time</span>
          <div className="flex flex-wrap gap-1.5">
            {[60, 90, 120, 150, 180, 240].map((t) => (
              <button
                type="button"
                key={t}
                onClick={() => setPendingDrawTime(t)}
                disabled={!gameEnded}
                className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all ${
                  pendingDrawTime === t
                    ? 'text-white'
                    : 'bg-white/10 border-white/20 text-white/60 hover:bg-white/20 hover:text-white'
                } border disabled:opacity-50 disabled:cursor-not-allowed`}
                style={pendingDrawTime === t ? { backgroundColor: `${themeColor}66`, borderColor: `${themeColor}99` } : undefined}
              >
                {t}s
              </button>
            ))}
          </div>
        </div>
        <div>
          <label className="flex items-center gap-2.5 cursor-pointer group">
            <div className="relative">
              <input
                type="checkbox"
                checked={pendingHints}
                onChange={(e) => setPendingHints(e.target.checked)}
                disabled={!gameEnded}
                className="sr-only peer"
              />
              <div className="w-9 h-5 bg-white/10 border border-white/20 rounded-full transition-all peer-disabled:opacity-50" style={pendingHints ? { backgroundColor: `${themeColor}80`, borderColor: `${themeColor}80` } : undefined} />
              <div className="absolute top-0.5 left-0.5 w-4 h-4 bg-white/60 rounded-full transition-all peer-checked:translate-x-4 peer-checked:bg-white peer-disabled:opacity-50" />
            </div>
            <span className="text-xs text-gray-300 group-hover:text-white/80 transition-colors">Hints</span>
          </label>
        </div>
      </div>
      {gameEnded && (
        <button
          type="button"
          onClick={handleApply}
          disabled={!hasChanges}
          className="w-full mt-4 py-2 text-white rounded-lg font-bold backdrop-blur-sm transition-colors text-sm disabled:opacity-40 disabled:cursor-not-allowed hover:brightness-110"
          style={{ backgroundColor: hasChanges ? themeColor : undefined }}
        >
          Apply
        </button>
      )}
      {!gameEnded && (
        <button
          type="button"
          onClick={onEndGame}
          className="w-full mt-4 py-2 bg-red-500/20 hover:bg-red-500/30 border border-red-400/30 text-red-100 rounded-lg font-bold backdrop-blur-sm transition-colors text-sm"
        >
          End Game
        </button>
      )}
    </div>
  )
}

export default function GamePage() {
  const router = useRouter()
  const { username, roomId } = gameStore()
  const hasHydrated = gameStore((s) => s.hasHydrated)

  const [room, setRoom] = useState<Room | null>(null)
  const [isDrawer, setIsDrawer] = useState(false)
  const [messages, setMessages] = useState<ChatMessageType[]>([])
  const [timeRemaining, setTimeRemaining] = useState(0)
  const [socket, setSocket] = useState<Sock | null>(null)
  const [notification, setNotification] = useState<string | null>(null)
  const [roundAnswer, setRoundAnswer] = useState<string | null>(null)
  const [gameEnded, setGameEnded] = useState(false)
  const [cooldown, setCooldown] = useState(0)
  const [muted, setMuted] = useState(false)
  const mutedRef = useRef(false)
  const [showReference, setShowReference] = useState(true)
  const [mobilePanel, setMobilePanel] = useState<'canvas' | 'chat' | 'players'>('canvas')
  const [showSettingsModal, setShowSettingsModal] = useState(false)
  const [customWordInput, setCustomWordInput] = useState('')
  const [isChoosingWord, setIsChoosingWord] = useState(false)
  const [likes, setLikes] = useState(0)
  const [dislikes, setDislikes] = useState(0)
  const [hasVoted, setHasVoted] = useState(false)
  const [voteType, setVoteType] = useState<'like' | 'dislike' | null>(null)
  const [voteAnimating, setVoteAnimating] = useState(false)

  // Feature state: streaks, speed bonuses, floating emojis, recap, spectator, celebration
  const [playerStreaks, setPlayerStreaks] = useState<Record<string, number>>({})
  const [speedBonuses, setSpeedBonuses] = useState<SpeedBonus[]>([])
  const [floatingEmojis, setFloatingEmojis] = useState<{ id: number; emoji: string; x: number }[]>([])
  const [showRecap, setShowRecap] = useState(false)
  const [recapData, setRecapData] = useState<RecapData | null>(null)
  const [isSpectator, setIsSpectator] = useState(false)
  const [showCelebration, setShowCelebration] = useState(false)
  const [rerollLocked, setRerollLocked] = useState(false)
  const [rerollsRemaining, setRerollsRemaining] = useState(0)
  const speedBonusIdRef = useRef(0)
  const floatingEmojiIdRef = useRef(0)
  const rerollLockTimerRef = useRef<NodeJS.Timeout | null>(null)
  const cooldownIntervalRef = useRef<NodeJS.Timeout | null>(null)

  const canvasRef = useRef<CanvasHandle>(null)
  const chatRef = useRef<ChatHandle>(null)
  const [brushKey, setBrushKey] = useState(0)
  const [currentBrushSize, setCurrentBrushSize] = useState(5)
  const [currentTool, setCurrentTool] = useState<ToolType>('brush')

  const updateRoomHost = useCallback((newHostId: string) => {
    setRoom((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        host: newHostId,
        players: prev.players.map((p) => ({ ...p, isHost: p.id === newHostId })),
      }
    })
  }, [])

  const replayStrokes = useCallback((strokes: DrawStroke[]) => {
    for (const stroke of strokes) {
      canvasRef.current?.drawStroke(stroke)
    }
  }, [])

  // Keep mutedRef synced with muted state so socket callbacks read current value
  useEffect(() => { mutedRef.current = muted }, [muted])

  // Bundle setters/refs for the module-level socket handlers
  const makeSocketCtx = (): GameSocketCtx => ({
    roomId: roomId || '',
    push: (path: string) => router.push(path),
    canvasRef,
    chatRef,
    mutedRef,
    rerollLockTimerRef,
    cooldownIntervalRef,
    speedBonusIdRef,
    load: { done: false },
    clearLoadTimeout: () => {},
    replayStrokes,
    updateRoomHost,
    bumpBrushKey: () => setBrushKey((k) => k + 1),
    setRoom,
    setIsDrawer,
    setMessages,
    setRoundAnswer,
    setGameEnded,
    setCooldown,
    setIsChoosingWord,
    setCustomWordInput,
    setLikes,
    setDislikes,
    setHasVoted,
    setVoteType,
    setVoteAnimating,
    setShowRecap,
    setRecapData,
    setRerollLocked,
    setRerollsRemaining,
    setTimeRemaining,
    setNotification,
    setPlayerStreaks,
    setSpeedBonuses,
    setShowCelebration,
    setIsSpectator,
  })

  // Handle socket reconnection — rejoin room with new socket ID
  useEffect(() => {
    if (!hasHydrated || !username || !roomId) return
    const sock = initSocket()
    const ctx = makeSocketCtx()

    // 'connect' fires on reconnect too, but we only want this for reconnections
    let initialConnect = true
    const onConnect = () => {
      if (initialConnect) {
        initialConnect = false
        return
      }
      handleReconnect(sock, ctx, username)
    }
    // If already connected, the first connect event won't fire, so mark initial done
    if (sock.connected) initialConnect = false

    sock.on('connect', onConnect)
    return () => { sock.off('connect', onConnect) }
  }, [hasHydrated, username, roomId, router, replayStrokes])

  useEffect(() => {
    // Wait for the persisted session to load before judging it empty — otherwise
    // a page refresh redirects home before sessionStorage has been read back.
    if (!hasHydrated) return
    if (!username || !roomId) {
      console.log('[Game] Missing username or roomId, redirecting to home')
      router.push('/')
      return
    }

    const sock = initSocket()
    setSocket(sock)
    console.log(`[Game] Mounted, roomId: ${roomId}, socket.id: ${sock.id}`)

    const ctx = makeSocketCtx()
    const roundTimeout = setTimeout(() => {
      if (!ctx.load.done) {
        console.warn('[Game] Timeout waiting for room data')
        alert('Game failed to load - server connection timeout')
        router.push('/')
      }
    }, 10000)
    ctx.clearLoadTimeout = () => clearTimeout(roundTimeout)

    wireRoundEvents(sock, ctx)
    wireRoomEvents(sock, ctx)
    wireGameFlowEvents(sock, ctx)
    requestInitialState(sock, ctx, username)

    return () => {
      clearTimeout(roundTimeout)
      if (rerollLockTimerRef.current) clearTimeout(rerollLockTimerRef.current)
      if (cooldownIntervalRef.current) {
        clearInterval(cooldownIntervalRef.current)
        cooldownIntervalRef.current = null
      }
      for (const evt of GAME_SOCKET_EVENTS) sock.off(evt)
    }
  }, [hasHydrated, username, roomId, router])

  const handleDraw = (stroke: DrawStroke) => {
    if (socket) {
      socket.emit('draw', stroke)
    }
  }

  const handleSendMessage = (message: string) => {
    if (socket) {
      socket.emit('chat-message', { roomId, message }, (response: { success: boolean; error?: string }) => {
        if (!response.success) {
          setNotification(response.error || 'Message not sent')
          setTimeout(() => setNotification(null), 2000)
        }
      })
    }
  }

  const handleRestartGame = () => {
    if (socket && roomId) {
      socket.emit('restart-game', { roomId }, (response: { success: boolean; error?: string }) => {
        if (!response.success) {
          setNotification(response.error || 'Failed to restart game')
          setTimeout(() => setNotification(null), 3000)
        }
      })
    }
  }

  const handleClearCanvas = () => {
    if (socket && roomId) {
      canvasRef.current?.clear()
      socket.emit('clear-canvas', { roomId })
    }
  }

  const handleUndo = useCallback(() => {
    if (socket && roomId) {
      canvasRef.current?.undo()
      socket.emit('undo', { roomId })
    }
  }, [socket, roomId])

  // Compute canDraw early so hooks below can use it (hooks cannot be called after early return)
  const isCooldown = cooldown > 0
  const canDraw = isSpectator ? false : (gameEnded || (isDrawer && !isCooldown && !isChoosingWord))
  const showReactions = !gameEnded && !isCooldown && room?.state === 'playing' && !!room?.drawer && !isSpectator

  const BRUSH_SIZES = [2, 5, 10, 18, 30] as const

  const handleCanvasWheel = useCallback((e: React.WheelEvent) => {
    if (!canDraw) return
    setCurrentBrushSize((prev) => {
      const idx = BRUSH_SIZES.indexOf(prev as typeof BRUSH_SIZES[number])
      const currentIdx = idx === -1 ? 1 : idx // default to size 5 (index 1)
      const newIdx = e.deltaY < 0
        ? Math.min(currentIdx + 1, BRUSH_SIZES.length - 1)
        : Math.max(currentIdx - 1, 0)
      const newSize = BRUSH_SIZES[newIdx]
      canvasRef.current?.setSize(newSize)
      return newSize
    })
  }, [canDraw])

  // Keyboard shortcuts: Ctrl+Z undo, B brush, F fill, E eraser, Del clear
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const targetTag = (e.target as HTMLElement)?.tagName
      const isTyping = targetTag === 'INPUT' || targetTag === 'TEXTAREA'

      // Ctrl+Z undoes the last stroke — unless the player is typing, where it
      // must stay the text field's own undo
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        if (isTyping) return
        e.preventDefault()
        if (canDraw) handleUndo()
        return
      }

      // Escape closes settings modal
      if (e.key === 'Escape') {
        setShowSettingsModal(false)
        return
      }

      // Skip tool shortcuts if typing in an input/textarea, or with a modifier held
      if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return
      if (!canDraw) return

      switch (e.key.toLowerCase()) {
        case 'b':
          canvasRef.current?.setTool('brush')
          setCurrentTool('brush')
          break
        case 'f':
          canvasRef.current?.setTool('fill')
          setCurrentTool('fill')
          break
        case 'e':
          canvasRef.current?.setTool('eraser')
          setCurrentTool('eraser')
          break
        case 'delete':
          handleClearCanvas()
          break
      }
    }
    globalThis.addEventListener('keydown', handleKeyDown)
    return () => globalThis.removeEventListener('keydown', handleKeyDown)
  }, [canDraw, handleUndo])

  const handleReroll = () => {
    if (rerollsRemaining <= 0) {
      setNotification('No rerolls remaining')
      setTimeout(() => setNotification(null), 2000)
      return
    }
    if (rerollLocked) {
      setNotification('Reroll is locked after 20 seconds')
      setTimeout(() => setNotification(null), 2000)
      return
    }
    
    if (socket && roomId) {
      socket.emit('reroll', { roomId }, (response: { success: boolean; answer?: string; hint?: string; error?: string; sourceTheme?: string; referenceImage?: string }) => {
        if (response.success && response.answer && response.hint) {
          setRoom((prev) => prev ? { ...prev, answer: response.answer, hint: response.hint, sourceTheme: response.sourceTheme, referenceImage: response.referenceImage } : prev)
          setRerollsRemaining((prev) => Math.max(0, prev - 1))
          canvasRef.current?.clear()
          socket.emit('clear-canvas', { roomId })
        } else if (!response.success) {
          setNotification(response.error || 'Reroll failed')
          setTimeout(() => setNotification(null), 3000)
        }
      })
    }
  }

  const handleSubmitCustomWord = () => {
    const word = customWordInput.trim()
    if (!word || word.length > 16 || !socket || !roomId) return
    socket.emit('submit-custom-word', { roomId, word }, (response: { success: boolean; error?: string }) => {
      if (response.success) {
        setIsChoosingWord(false)
      } else {
        setNotification(response.error || 'Failed to submit word')
        setTimeout(() => setNotification(null), 3000)
      }
    })
  }

  const handleSkipTurn = () => {
    if (socket && roomId) {
      socket.emit('skip-turn', { roomId }, () => {})
    }
  }

  const handleVoteReaction = (type: 'like' | 'dislike') => {
    if (socket && roomId && !hasVoted && !isDrawer) {
      socket.emit('vote-reaction', { roomId, type })
      setHasVoted(true)
      setVoteType(type)
      setVoteAnimating(true)
      setTimeout(() => setVoteAnimating(false), 400)
      if (!muted) playVote()
      // Spawn floating emoji
      const id = ++floatingEmojiIdRef.current
      const emoji = type === 'like' ? '👍' : '👎'
      const x = 40 + rand01() * 20
      setFloatingEmojis((prev) => [...prev, { id, emoji, x }])
      setTimeout(() => setFloatingEmojis((prev) => prev.filter((e) => e.id !== id)), 1600)
    }
  }

  const handleKickPlayer = (targetId: string) => {
    if (socket && roomId) {
      const target = room?.players.find((p) => p.id === targetId)
      if (target && confirm(`Kick ${target.username}?`)) {
        socket.emit('kick-player', { roomId, targetId }, () => {})
      }
    }
  }

  const handleUpdateSettings = (settings: { theme?: string; rounds?: number; drawTime?: number; maxPlayers?: number; hintsEnabled?: boolean }) => {
    if (socket && roomId) {
      socket.emit('update-settings', { roomId, settings }, () => {})
    }
  }

  const handleEndGame = () => {
    if (socket && roomId) {
      socket.emit('end-game', { roomId }, (response: { success: boolean; error?: string }) => {
        if (!response.success) {
          setNotification(response.error || 'Failed to end game')
          setTimeout(() => setNotification(null), 3000)
        }
      })
    }
  }

  const handleToggleSpectator = () => {
    if (socket && roomId) {
      socket.emit('toggle-spectator', { roomId }, (response: { success: boolean; isSpectator?: boolean; error?: string }) => {
        if (response.success) {
          setIsSpectator(!!response.isSpectator)
        } else {
          setNotification(response.error || 'Cannot toggle spectator')
          setTimeout(() => setNotification(null), 3000)
        }
      })
    }
  }

  const confetti = useMemo(() => {
    if (!showCelebration) return []
    const colors = ['#fbbf24', '#ef4444', '#22c55e', '#3b82f6', '#a855f7', '#ec4899']
    return Array.from({ length: 20 }, (_, i) => ({
      id: i,
      left: `${10 + rand01() * 80}%`,
      color: colors[i % colors.length],
      duration: `${2 + rand01() * 2}s`,
      delay: `${rand01() * 0.5}s`,
    }))
  }, [showCelebration])

  if (!room) {
    return (
      <div className="h-screen bg-[#060010] flex items-center justify-center">
        <div className="text-white text-2xl animate-pulse">Loading game...</div>
      </div>
    )
  }

  const isHost = room.host === socket?.id
  const playerCount = room.players.length
  // Spectators and disconnected players do not take turns
  const activeCount = room.players.filter((p) => !p.isSpectator && !p.disconnected).length
  const turnsThisRound = room.turnsThisRound || activeCount || 1
  const turnNumber = Math.min(room.turnNumber || 1, turnsThisRound)
  const referenceUrl = room.answer ? getReferenceImageUrl(room.theme, room.answer, room.sourceTheme, room.referenceImage) : null
  const themeConfig = getThemeConfig(room.theme)
  const themeColors = themeConfig.colors
  const isManga = room.theme === 'anime'

  const getTimerColor = () => {
    if (timeRemaining > room.drawTime * 0.5) return isManga ? '#ffffff' : themeColors.primary
    if (timeRemaining > room.drawTime * 0.25) return '#eab308'
    return '#ef4444'
  }

  const rerollDisabled = rerollsRemaining <= 0 || rerollLocked
  let rerollTitle = 'Reroll word'
  if (rerollsRemaining <= 0) rerollTitle = 'No rerolls left'
  else if (rerollLocked) rerollTitle = 'Reroll locked after 20s'
  const rerollLabel = rerollLocked && rerollsRemaining > 0 ? 'Locked' : 'Reroll'

  return (
    <div className={`h-screen bg-gray-950 flex flex-col overflow-hidden${isManga ? ' manga-theme' : ''}`} style={{ '--theme-primary': themeColors.primary, '--theme-border': themeColors.border, '--theme-bg': themeColors.bg } as React.CSSProperties}>
      {/* Navbar */}
      <GameNavbar
        roomId={roomId || ''}
        isDrawer={isDrawer}
        answer={room.answer}
        hint={room.hint}
        roundAnswer={roundAnswer}
        timeRemaining={timeRemaining}
        totalTime={room.drawTime}
        round={room.round}
        totalRounds={room.totalRounds}
        turnIndex={room.turnIndex ?? 0}
        playerCount={playerCount}
        muted={muted}
        onToggleMute={() => setMuted(!muted)}
        isHost={isHost}
        gameEnded={gameEnded}
        onEditSettings={() => setShowSettingsModal(true)}
        themeColor={themeColors.primary}
        isChoosingWord={isChoosingWord}
        themeName={themeConfig.name}
        isSpectator={isSpectator}
        onToggleSpectator={handleToggleSpectator}
      />

      {/* Floating toast notifications */}
      {notification && (
        <div className="fixed top-16 inset-x-0 z-50 flex justify-center pointer-events-none">
          <div className="px-4 py-2 text-white text-sm rounded-lg shadow-lg backdrop-blur-sm animate-slide-down pointer-events-auto" style={{ background: `${themeColors.primary}cc` }}>
            {notification}
          </div>
        </div>
      )}
      {cooldown > 0 && (
        <div className="fixed top-16 inset-x-0 z-40 flex justify-center pointer-events-none">
          <div className="px-4 py-1.5 text-white/80 text-xs rounded-lg shadow-lg backdrop-blur-sm font-bold bg-gray-800/80 border border-gray-600/50 animate-slide-down">
            ⏳ Next turn in {cooldown}...
          </div>
        </div>
      )}

      {/* Mobile tab bar */}
      <div className="flex md:hidden border-b border-gray-800 bg-gray-900/80 shrink-0">
        {(['canvas', 'players', 'chat'] as const).map((tab) => (
          <button
            type="button"
            key={tab}
            onClick={() => setMobilePanel(tab)}
            className={`flex-1 py-2 text-xs font-bold uppercase tracking-wider transition-colors ${
              mobilePanel === tab
                ? 'border-b-2'
                : 'text-gray-500 hover:text-gray-300'
            }`}
            style={mobilePanel === tab ? { color: themeColors.primary, borderColor: themeColors.primary } : undefined}
          >
            {{ canvas: '🎨 Draw', players: '👥 Players', chat: '💬 Chat' }[tab]}
          </button>
        ))}
      </div>

      {/* Main content */}
      <div className="flex-1 flex flex-col md:flex-row min-h-0">
        {/* Left sidebar: Players + Round info + Drawer tools — hidden on mobile unless "players" tab */}
        <div className={`md:w-56 shrink-0 flex flex-col md:border-r border-gray-800 bg-gray-900/50 ${
          mobilePanel === 'players' ? 'flex' : 'hidden'
        } md:flex`} style={{ borderColor: themeColors.border }}>
          {/* Round info */}
          {!gameEnded && (
          <div className="px-3 py-2 border-b border-gray-700/50 shrink-0">
            <div className="flex items-center justify-between text-xs">
              <span className="text-gray-400">Round</span>
              <span className="text-white font-bold">{room.round}/{room.totalRounds}</span>
            </div>
            <div className="flex items-center justify-between text-xs mt-1">
              <span className="text-gray-400">Turn</span>
              <span className="text-white font-bold">{turnNumber}/{turnsThisRound}</span>
            </div>
            <div className="mt-2 w-full bg-gray-800 rounded-full h-1.5">
              <div
                className="h-1.5 rounded-full transition-all"
                style={{
                  width: `${room.drawTime > 0 ? (timeRemaining / room.drawTime) * 100 : 0}%`,
                  backgroundColor: getTimerColor(),
                }}
              />
            </div>
            <p className="text-xs text-center mt-1">
              <span className="font-semibold" style={{ color: isDrawer ? themeColors.primary : themeColors.secondary || '#60a5fa' }}>
                {isDrawer ? '✎ Drawing' : '👀 Guessing'}
              </span>
            </p>
          </div>
          )}

          {/* Player leaderboard */}
          <div className="flex-1 min-h-0 overflow-y-auto">
            <PlayerLeaderboard
              players={room.players}
              scores={room.scores}
              currentPlayerId={socket?.id || ''}
              hostId={room.host}
              drawerId={room.drawer}
              gameState={room.state}
              themeColor={themeColors.primary}
              onKick={isHost ? handleKickPlayer : undefined}
              streaks={playerStreaks}
            />
          </div>

          {/* Drawer tools: Reference image + action buttons (only when drawing, not in free draw) */}
          {isDrawer && !gameEnded && (
            <div className="shrink-0 border-t border-gray-700/50 p-2 space-y-2">
              {/* Reference image (hidden for custom theme) */}
              {showReference && room.theme !== 'custom' && (
                <div className="w-full bg-gray-800 border border-gray-700/50 rounded-lg flex items-center justify-center overflow-hidden" style={{ aspectRatio: room.theme === 'crossverse' && room.sourceTheme ? getThemeConfig(room.sourceTheme).referenceAspectRatio : themeConfig.referenceAspectRatio }}>
                  {/* Keyed by URL: a new word gets fresh elements, so one image
                      that failed to load cannot keep the next one hidden */}
                  {referenceUrl && (
                    <img
                      key={referenceUrl}
                      src={referenceUrl}
                      alt="Reference"
                      className={`w-full h-full object-contain${room.theme === 'anime' || room.sourceTheme === 'anime' ? ' manga-img' : ''}`}
                      onError={(e) => {
                        e.currentTarget.style.display = 'none'
                        e.currentTarget.nextElementSibling?.classList.remove('hidden')
                      }}
                    />
                  )}
                  <div key={`placeholder-${referenceUrl}`} className={`text-center text-gray-500 p-2 ${referenceUrl ? 'hidden' : ''}`}>
                    <svg className="w-6 h-6 mx-auto mb-1" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 15.75l5.159-5.159a2.25 2.25 0 013.182 0l5.159 5.159m-1.5-1.5l1.409-1.409a2.25 2.25 0 013.182 0l2.909 2.909M3.75 21h16.5A2.25 2.25 0 0022.5 18.75V5.25A2.25 2.25 0 0020.25 3H3.75A2.25 2.25 0 001.5 5.25v13.5A2.25 2.25 0 003.75 21z" />
                    </svg>
                    <span className="text-[10px]">Reference</span>
                  </div>
                </div>
              )}
              {/* Action buttons */}
              <div className="flex gap-1">
              {room.theme !== 'custom' && (
                  <button
                    type="button"
                    onClick={handleReroll}
                    disabled={rerollDisabled}
                    title={rerollTitle}
                    className={`flex-1 flex items-center justify-center gap-1 p-1.5 rounded-lg transition-colors text-[10px] font-medium ${
                      rerollDisabled
                        ? 'bg-gray-700 text-gray-500 cursor-not-allowed opacity-50'
                        : 'bg-gray-800 text-blue-400 hover:bg-blue-900/50 hover:text-blue-300'
                    }`}
                  >
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                    </svg>
                    {rerollLabel}
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleSkipTurn}
                  title="Skip turn"
                  className="flex-1 flex items-center justify-center gap-1 p-1.5 rounded-lg bg-gray-800 text-yellow-400 hover:bg-yellow-900/50 hover:text-yellow-300 transition-colors text-[10px] font-medium"
                >
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M13 5l7 7-7 7M5 5l7 7-7 7" />
                  </svg>
                  Skip
                </button>
                {room.theme !== 'custom' && (
                <button
                  type="button"
                  onClick={() => setShowReference(!showReference)}
                  title={showReference ? 'Hide reference' : 'Show reference'}
                  className={`flex-1 flex items-center justify-center gap-1 p-1.5 rounded-lg transition-colors text-[10px] font-medium ${
                    showReference
                      ? 'text-white'
                      : 'bg-gray-800 text-gray-400 hover:bg-gray-700 hover:text-gray-300'
                  }`}
                  style={showReference ? { backgroundColor: `${themeColors.primary}80` } : undefined}
                >
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    {showReference ? (
                      <path strokeLinecap="round" strokeLinejoin="round" d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                    ) : (
                      <path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178zM15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                    )}
                  </svg>
                  {showReference ? 'Hide' : 'Show'}
                </button>
                )}
              </div>
            </div>
          )}

          {/* Start Game button for host when game ended */}
          {gameEnded && isHost && (
            <div className="shrink-0 border-t border-gray-700/50 p-2">
              {activeCount >= 2 ? (
                <button
                  type="button"
                  onClick={handleRestartGame}
                  className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-bold transition-colors text-sm"
                >
                  Start Game
                </button>
              ) : (
                <p className="text-gray-400 text-center text-xs">Need 2+ players to start</p>
              )}
            </div>
          )}
          {gameEnded && !isHost && (
            <div className="shrink-0 border-t border-gray-700/50 p-2">
              <p className="text-gray-400 text-center text-xs">Waiting for host to start...</p>
            </div>
          )}
        </div>

        {/* Center: Canvas + Brush Controls — always visible */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0">
          {/* Canvas area */}
          <div className="flex-1 flex items-center justify-center p-2 sm:p-3 min-h-0 animate-fade-in">
            <div className="w-full max-h-full" style={{ aspectRatio: '16/9' }} onWheel={handleCanvasWheel}>
              {roomId && (
                <Canvas
                  ref={canvasRef}
                  isDrawer={canDraw}
                  onDraw={handleDraw}
                  roomId={roomId}
                  playerId={socket?.id || ''}
                />
              )}
            </div>
          </div>

          {/* Brush controls bar (drawer) */}
          {canDraw && (
            <div className="shrink-0 px-2 sm:px-3 pb-2 animate-slide-up">
              <BrushControls
                key={brushKey}
                onColorChange={(color) => canvasRef.current?.setColor(color)}
                onSizeChange={(size) => { canvasRef.current?.setSize(size); setCurrentBrushSize(size) }}
                onToolChange={(tool) => { canvasRef.current?.setTool(tool); setCurrentTool(tool) }}
                onClear={handleClearCanvas}
                onUndo={handleUndo}
                isDrawer={canDraw}
                themeColor={themeColors.primary}
                externalSize={currentBrushSize}
                externalTool={currentTool}
                likes={likes}
                dislikes={dislikes}
                showReactions={showReactions && isDrawer}
              />
            </div>
          )}

          {/* Guesser bar — always visible when not drawing, reactions inside when active */}
          {!canDraw && (
            <div className="shrink-0 px-2 sm:px-3 pb-2">
              <div className="flex items-center justify-center bg-gray-900/80 border border-gray-700/50 rounded-lg px-2 sm:px-3 py-2 min-h-[5.1rem]">
                {showReactions && !isDrawer && (
                  <div className="flex items-center gap-1">
                    {hasVoted ? (
                      <>
                        <span className={`flex items-center gap-0.5 px-2.5 py-1.5 rounded-lg text-sm transition-all ${voteType === 'like' ? 'bg-green-900/40 ring-1 ring-green-500/50' : 'bg-gray-800/50 opacity-40'} ${voteAnimating && voteType === 'like' ? 'animate-vote-bounce' : ''}`}>
                          <span>👍</span><span className="text-green-400 font-bold tabular-nums">{likes}</span>
                        </span>
                        <span className={`flex items-center gap-0.5 px-2.5 py-1.5 rounded-lg text-sm transition-all ${voteType === 'dislike' ? 'bg-red-900/40 ring-1 ring-red-500/50' : 'bg-gray-800/50 opacity-40'} ${voteAnimating && voteType === 'dislike' ? 'animate-vote-bounce' : ''}`}>
                          <span>👎</span><span className="text-red-400 font-bold tabular-nums">{dislikes}</span>
                        </span>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => handleVoteReaction('like')}
                          className="flex items-center gap-0.5 px-2.5 py-1.5 bg-gray-800 hover:bg-green-900/40 rounded-lg text-sm transition-all hover:scale-105 active:scale-95"
                        >
                          <span>👍</span><span className="text-green-400 font-bold tabular-nums">{likes}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleVoteReaction('dislike')}
                          className="flex items-center gap-0.5 px-2.5 py-1.5 bg-gray-800 hover:bg-red-900/40 rounded-lg text-sm transition-all hover:scale-105 active:scale-95"
                        >
                          <span>👎</span><span className="text-red-400 font-bold tabular-nums">{dislikes}</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Right sidebar: Chat — hidden on mobile unless "chat" tab */}
        <div className={`md:w-72 shrink-0 md:border-l border-gray-800 bg-gray-900/50 ${
          mobilePanel === 'chat' ? 'flex' : 'hidden'
        } md:flex`} style={{ borderColor: themeColors.border }}>
          {roomId && (
            <Chat
              ref={chatRef}
              isDrawer={gameEnded ? false : isDrawer}
              isCooldown={isCooldown && !gameEnded}
              isSpectator={isSpectator}
              messages={messages}
              onSendMessage={handleSendMessage}
              roomId={roomId}
              themeColor={themeColors.primary}
            />
          )}
        </div>
      </div>

      {/* Settings Modal */}
      {showSettingsModal && (
        <div
          role="presentation"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
          onClick={(e) => { if (e.target === e.currentTarget) setShowSettingsModal(false) }}
          onKeyDown={(e) => { if (e.key === 'Escape') setShowSettingsModal(false) }}
        >
          <SettingsModalContent
            room={room}
            gameEnded={gameEnded}
            themeColor={themeColors.primary}
            onClose={() => setShowSettingsModal(false)}
            onApply={handleUpdateSettings}
            onEndGame={() => { handleEndGame(); setShowSettingsModal(false) }}
          />
        </div>
      )}

      {/* Custom Word Choosing Modal */}
      {isChoosingWord && isDrawer && (
        <dialog
          open
          aria-label="Choose a word"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm m-0 w-full h-full border-none"
        >
          <div className="bg-white/10 backdrop-blur-xl rounded-2xl p-6 border border-white/20 shadow-2xl w-full max-w-sm mx-4">
            <h2 className="text-lg font-bold text-white text-center mb-1">Choose a Word</h2>
            <p className="text-gray-400 text-xs text-center mb-4">
              Type a word for others to guess (max 16 characters)
            </p>
            <div className="text-center mb-3">
              <span className="font-bold text-2xl tabular-nums" style={{ color: themeColors.primary }}>{timeRemaining}s</span>
            </div>
            <input
              type="text"
              value={customWordInput}
              onChange={(e) => {
                if (e.target.value.length <= 16) setCustomWordInput(e.target.value)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSubmitCustomWord()
              }}
              placeholder="Enter your word..."
              maxLength={16}
              autoFocus
              className="w-full px-3 py-2 bg-white/10 border border-white/20 rounded-lg text-white text-sm focus:outline-none focus:border-white/40 backdrop-blur-sm transition-colors mb-1"
            />
            <p className="text-gray-500 text-xs text-right mb-3">{customWordInput.length}/16</p>
            <button
              type="button"
              onClick={handleSubmitCustomWord}
              disabled={!customWordInput.trim()}
              className="w-full py-2.5 text-white rounded-lg font-bold transition-colors text-sm disabled:opacity-40 disabled:cursor-not-allowed hover:brightness-110"
              style={{ backgroundColor: themeColors.primary }}
            >
              Confirm Word
            </button>
          </div>
        </dialog>
      )}

      {/* Waiting for drawer to choose (guessers see this) */}
      {isChoosingWord && !isDrawer && (
        <div className="fixed top-16 inset-x-0 z-50 flex justify-center pointer-events-none">
          <div className="px-4 py-2 text-white text-sm rounded-lg shadow-lg backdrop-blur-sm font-bold animate-slide-down" style={{ background: `${themeColors.primary}cc` }}>
            ✏️ Drawer is choosing a word...
          </div>
        </div>
      )}

      {/* Spectating banner */}
      {isSpectator && (
        <div className="fixed top-16 inset-x-0 z-40 flex justify-center pointer-events-none">
          <div className="px-4 py-1.5 text-white/80 text-xs rounded-lg shadow-lg backdrop-blur-sm font-bold bg-gray-800/80 border border-gray-600/50">
            👁 Spectating
          </div>
        </div>
      )}

      {/* Floating vote emojis (Twitch-style) */}
      {floatingEmojis.map((emoji) => (
        <div
          key={emoji.id}
          className="fixed z-50 text-3xl animate-float-emoji pointer-events-none"
          style={{ left: `${emoji.x}%`, bottom: '15%' }}
        >
          {emoji.emoji}
        </div>
      ))}

      {/* Speed bonus floating text */}
      {speedBonuses.map((bonus) => (
        <div
          key={bonus.id}
          className="fixed z-50 animate-speed-bonus pointer-events-none font-bold text-lg"
          style={{ left: `${bonus.x}%`, top: '40%', color: themeColors.primary, textShadow: '0 0 8px rgba(0,0,0,0.5)' }}
        >
          {bonus.text}
        </div>
      ))}

      {/* Round Recap Overlay (3s between rounds) */}
      {showRecap && recapData && (
        <div className="fixed inset-0 z-40 flex items-center justify-center pointer-events-none">
          <div className="animate-recap bg-black/70 backdrop-blur-md rounded-2xl px-8 py-6 border border-white/10 text-center max-w-sm">
            <p className="text-gray-400 text-xs uppercase tracking-wider mb-1">{recapData.answer ? 'The answer was' : 'Turn skipped'}</p>
            <p className="text-white font-bold text-2xl mb-3">{recapData.answer || '—'}</p>
            {recapData.topGuesser && (
              <p className="text-sm text-gray-300 mb-1">
                ⚡ First guess: <span className="font-bold" style={{ color: themeColors.primary }}>{recapData.topGuesser}</span>
              </p>
            )}
            <p className="text-xs text-gray-400 mb-2">
              {recapData.totalGuessers} player{recapData.totalGuessers !== 1 ? 's' : ''} guessed correctly
            </p>
            <div className="flex items-center justify-center gap-3 text-sm">
              <span>👍 {recapData.drawerLikes}</span>
              <span>👎 {recapData.drawerDislikes}</span>
            </div>
          </div>
        </div>
      )}

      {/* Winner Celebration Overlay */}
      {showCelebration && room && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm pointer-events-none">
          <div className="animate-celebration text-center">
            {/* Confetti pieces */}
            {confetti.map((piece) => (
              <div
                key={piece.id}
                className="confetti-piece"
                style={{
                  left: piece.left,
                  top: '-10px',
                  backgroundColor: piece.color,
                  '--fall-duration': piece.duration,
                  '--fall-delay': piece.delay,
                } as React.CSSProperties}
              />
            ))}
            <p className="text-5xl mb-4">🏆</p>
            <p className="text-white font-bold text-2xl mb-2">Game Over!</p>
            {(() => {
              const sorted = [...room.players].sort((a, b) => (room.scores[b.id] || 0) - (room.scores[a.id] || 0))
              const medals = ['🥇', '🥈', '🥉']
              return (
                <div className="space-y-2">
                  {sorted.slice(0, 3).map((p, i) => (
                    <div key={p.id} className="flex items-center justify-center gap-2 text-white">
                      <span className="text-xl">{medals[i]}</span>
                      <span className="font-bold">{p.username}</span>
                      <span className="text-gray-300 tabular-nums">{room.scores[p.id] || 0}</span>
                    </div>
                  ))}
                </div>
              )
            })()}
          </div>
        </div>
      )}
    </div>
  )
}
