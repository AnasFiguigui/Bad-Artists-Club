export interface Player {
  id: string
  username: string
  ready: boolean
  score: number
  isDrawer?: boolean
  isHost: boolean
  isSpectator?: boolean
  disconnected?: boolean // socket dropped; kept in room during reconnect grace period
}

export interface Room {
  id: string
  host: string
  players: Player[]
  state: 'lobby' | 'playing' | 'results'
  theme: 'lol' | 'elden-ring' | 'dbd' | 'game-titles' | 'anime' | 'custom' | 'crossverse'
  round: number
  totalRounds: number
  drawer?: string
  answer?: string
  sourceTheme?: string  // For crossverse: which theme the current character came from (drawer only)
  referenceImage?: string // Server path of the current character's reference image (drawer only)
  timer: number
  drawTime: number
  scores: Record<string, number>
  maxPlayers: number
  hint?: string
  hintsEnabled: boolean     // whether dynamic hints are shown to guessers
  turnIndex: number        // turns completed so far in this game
  turnNumber?: number      // 1-based position of the current turn within the round
  turnsThisRound?: number  // how many players take a turn in the current round
  correctGuessers: string[] // socket IDs of players who guessed correctly this turn
}

export interface DrawStroke {
  roomId: string
  userId: string
  color: string
  size: number
  tool: 'brush' | 'eraser' | 'fill' | 'line' | 'oval' | 'rect' | 'roundedRect' | 'triangle' | 'callout'
  points: { x: number; y: number }[]
  partial?: boolean // true = streaming mid-stroke segment, false/undefined = complete stroke
}

export interface ChatMessage {
  userId: string
  username: string
  message: string
  timestamp: number
  isCorrect?: boolean
  isClose?: boolean      // shown only to the guesser
  isSystem?: boolean     // system announcement to everyone
  guessPosition?: number // 1st, 2nd, 3rd...
}

export interface GameConfig {
  theme: 'lol' | 'elden-ring' | 'dbd' | 'game-titles' | 'anime' | 'custom' | 'crossverse'
  rounds: 3 | 5 | 8 | 10
  drawTime: 60 | 90 | 120 | 150 | 180 | 240
  maxPlayers: number
  hintsEnabled: boolean
}

export interface Character {
  name: string
  hintLength: number
  altName?: string
}
