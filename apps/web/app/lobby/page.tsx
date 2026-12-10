'use client'

import { useState, useEffect, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { initSocket, getSocket } from '@/lib/socket'
import { copyText } from '@/lib/clipboard'
import { gameStore } from '@/lib/store'
import { Room, GameConfig } from '@/lib/types'
import LiquidEther from '@/components/LiquidEther'
import { BackgroundDoodles } from '@/components/BackgroundDoodles'
import { THEME_CONFIGS } from '@/lib/themeConfig'

const DEFAULT_CONFIG: GameConfig = {
  theme: 'lol',
  rounds: 5,
  drawTime: 90,
  maxPlayers: 20,
  hintsEnabled: true,
}

const THEMES = [
  { key: 'lol', label: 'League of Legends' },
  { key: 'elden-ring', label: 'Elden Ring' },
  { key: 'dbd', label: 'Dead by Daylight' },
  { key: 'game-titles', label: 'Game Titles' },
  { key: 'anime', label: 'Anime' },
  { key: 'crossverse', label: 'Crossverse' },
  { key: 'custom', label: 'Custom' },
] as const

const ROUND_OPTIONS = [3, 5, 8, 10] as const
const DRAW_TIME_OPTIONS = [60, 90, 120, 150, 180, 240] as const

export default function LobbyPage() {
  const router = useRouter()
  const { username } = gameStore()
  const [room, setRoom] = useState<Room | null>(null)
  const [config, setConfig] = useState<GameConfig>(DEFAULT_CONFIG)
  const [copied, setCopied] = useState<'link' | 'id' | null>(null)
  const hasCreated = useRef(false)

  useEffect(() => {
    if (!username) {
      router.push('/')
      return
    }

    // A saved room and seat token on first mount means this page was refreshed
    // (or reached with Back). Return to that room instead of creating another
    // one and abandoning the players in the first.
    if (!hasCreated.current) {
      const saved = gameStore.getState()
      if (saved.roomId && saved.playerToken) {
        router.replace(`/room/${saved.roomId}`)
        return
      }
    }

    const socket = initSocket()

    // This page is the host's view; anyone who is no longer host uses the room page
    const leaveHostView = () => {
      const id = gameStore.getState().roomId
      if (id) router.replace(`/room/${id}`)
    }

    socket.on('host-changed', ({ newHostId }: { newHostId: string }) => {
      if (newHostId !== socket.id) leaveHostView()
    })

    socket.on('settings-updated', (updatedRoom: Room) => {
      setRoom(updatedRoom)
    })

    socket.on('kicked', () => {
      gameStore.getState().clearSession()
      alert('You have been kicked from the room.')
      router.push('/')
    })

    socket.on('session-replaced', () => {
      gameStore.getState().clearSession()
      alert('This room was opened in another tab or window, so this one was disconnected from it.')
      router.push('/')
    })

    // After a dropped connection the socket comes back with a new ID and is no
    // longer in the room: reclaim the seat with our token.
    let initialConnect = !socket.connected
    const onConnect = () => {
      if (initialConnect) {
        initialConnect = false
        return
      }
      const { roomId, playerToken } = gameStore.getState()
      if (!roomId) return
      socket.emit('rejoin-room', { roomId, username, token: playerToken }, (response: { success: boolean; room: Room | null; playerToken?: string }) => {
        if (!response.success || !response.room) {
          gameStore.getState().clearSession()
          alert('Connection to the room was lost and it no longer exists.')
          router.push('/')
          return
        }
        if (response.playerToken) gameStore.setState({ playerToken: response.playerToken })
        if (response.room.state !== 'lobby') {
          router.push('/game')
        } else if (response.room.host !== socket.id) {
          leaveHostView()
        } else {
          setRoom(response.room)
        }
      })
    }
    socket.on('connect', onConnect)

    // Listen for room created event
    socket.on('room-created', (createdRoom: Room) => {
      console.log('room-created event received:', createdRoom, 'socket.id:', socket.id)
      setRoom(createdRoom)
      gameStore.setState({ roomId: createdRoom.id })
      // Find current player in room and set it
      const currentPlayer = createdRoom.players.find((p) => p.id === socket.id)
      console.log('Current player found:', currentPlayer)
      if (currentPlayer) {
        gameStore.setState({ currentPlayer })
      }
      // Auto-ready the host
      socket.emit('ready', { roomId: createdRoom.id }, () => {})
    })

    socket.on('player-joined', (updatedRoom: Room) => {
      setRoom(updatedRoom)
      // Update current player
      const currentPlayer = updatedRoom.players.find((p) => p.id === socket.id)
      if (currentPlayer) {
        gameStore.setState({ currentPlayer })
      }
    })

    socket.on('player-ready', (updatedRoom: Room) => {
      setRoom(updatedRoom)
      // Update current player
      const currentPlayer = updatedRoom.players.find((p) => p.id === socket.id)
      if (currentPlayer) {
        gameStore.setState({ currentPlayer })
      }
    })

    socket.on('player-left', (updatedRoom: Room) => {
      setRoom(updatedRoom)
    })

    socket.on('game-started', (startedRoom: Room) => {
      console.log('game-started event received')
      setRoom(startedRoom)
      router.push('/game')
    })

    // Create room (only once — prevents React Strict Mode double-emit)
    if (!hasCreated.current) {
      hasCreated.current = true
      socket.emit('create-room', { config, username }, (response: { success: boolean; roomId?: string; playerToken?: string; error?: string }) => {
        if (!response.success || !response.roomId) {
          alert(response.error || 'Failed to create room')
          router.push('/')
          return
        }
        gameStore.setState({ roomId: response.roomId, playerToken: response.playerToken ?? null })
      })
    }

    return () => {
      socket.off('room-created')
      socket.off('player-joined')
      socket.off('player-ready')
      socket.off('player-left')
      socket.off('game-started')
      socket.off('host-changed')
      socket.off('settings-updated')
      socket.off('kicked')
      socket.off('session-replaced')
      socket.off('connect', onConnect)
    }
  }, [username, router]) // eslint-disable-line react-hooks/exhaustive-deps

  const handleStartGame = () => {
    const socket = getSocket()
    const roomId = gameStore.getState().roomId
    console.log('Start Game clicked - roomId:', roomId, 'socket.id:', socket.id)
    if (roomId) {
      socket.emit('start-game', { roomId }, (response: { success: boolean; error?: string }) => {
        console.log('Start Game response:', response)
        if (!response.success) {
          alert(response.error || 'Failed to start game')
        }
      })
    } else {
      console.error('No roomId available')
    }
  }

  const handleEnterFreeDraw = () => {
    const socket = getSocket()
    const roomId = gameStore.getState().roomId
    if (roomId) {
      socket.emit('enter-free-draw', { roomId }, (response: { success: boolean; error?: string }) => {
        if (!response.success) {
          alert(response.error || 'Failed to enter game')
        }
      })
    }
  }

  const handleUpdateConfig = (partial: Partial<GameConfig>) => {
    setConfig((prev) => ({ ...prev, ...partial }))
    const socket = getSocket()
    const roomId = gameStore.getState().roomId
    if (roomId) {
      socket.emit('update-settings', { roomId, settings: partial }, () => {})
    }
  }

  const handleCopy = async (what: 'link' | 'id') => {
    if (!room) return
    const text = what === 'link' ? `${globalThis.location.origin}/?roomId=${room.id}` : room.id
    if (!(await copyText(text))) return
    setCopied(what)
    setTimeout(() => setCopied(null), 2000)
  }

  if (!room) {
    return (
      <div className="min-h-screen bg-[#060010] flex items-center justify-center">
        <div className="text-white text-2xl">Loading lobby...</div>
      </div>
    )
  }

  const allReady = room.players.every((p) => p.ready)
  const themeConfig = THEME_CONFIGS[config.theme] || THEME_CONFIGS['lol']

  return (
    <main className="min-h-screen relative overflow-hidden flex items-center justify-center p-4">
      <LiquidEther
        colors={['#5227FF', '#FF9FFC', '#B19EEF']}
        className="fixed inset-0 -z-10"
        style={{ width: '100%', height: '100%' }}
      />
      <BackgroundDoodles />
      
      <div className="w-full max-w-6xl relative z-10">
        {/* Header */}
        <div className="mb-6 text-center">
          <h1 className="text-4xl sm:text-5xl font-caveat font-bold text-white leading-tight mb-1">Hosting Party</h1>
          <p className="text-white/60 text-sm">
            Room <span className="font-mono text-purple-300/90 font-bold">{room.id}</span>
          </p>
        </div>

        {/* Two-column layout */}
        <div className="grid md:grid-cols-2 gap-5">
          {/* LEFT COLUMN: Settings */}
          <div className="flex flex-col">
            {/* Settings Card */}
            <div className="card-hand-drawn p-5 sm:p-6 flex-1">
              <h2 className="text-xl sm:text-2xl font-caveat font-bold text-white mb-5">⚙️ Settings</h2>

              {/* Theme cards with thumbnails */}
              <div className="mb-5">
                <label className="block text-white/70 text-xs font-medium uppercase tracking-wider mb-2">Theme</label>
                <p className="text-white/50 text-xs mb-3 italic min-h-[2rem]">{themeConfig.description}</p>
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                  {THEMES.map((t) => {
                    const tc = THEME_CONFIGS[t.key]
                    return (
                      <button
                        type="button"
                        key={t.key}
                        onClick={() => handleUpdateConfig({ theme: t.key })}
                        className={`rounded-lg overflow-hidden transition-all duration-200 border group ${
                          config.theme === t.key
                            ? 'border-white/50 shadow-lg scale-[1.02] ring-1 ring-white/30'
                            : 'border-white/10 hover:border-white/25 hover:scale-[1.01]'
                        }`}
                      >
                        <div className="aspect-[3/2] w-full overflow-hidden bg-white/5">
                          <img
                            src={tc?.thumbnail || ''}
                            alt={t.label}
                            className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-110"
                          />
                        </div>
                        <div className={`px-2 py-1.5 text-[10px] font-bold text-center transition-colors ${
                          config.theme === t.key ? 'bg-white/15 text-white' : 'bg-white/5 text-white/60'
                        }`}>
                          {t.label}
                        </div>
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* Rounds buttons */}
              <div className="mb-5">
                <label className="block text-white/70 text-xs font-medium uppercase tracking-wider mb-2">Rounds</label>
                <div className="flex gap-2">
                  {ROUND_OPTIONS.map((r) => (
                    <button
                      type="button"
                      key={r}
                      onClick={() => handleUpdateConfig({ rounds: r })}
                      className={`flex-1 py-2 rounded-lg text-sm font-bold transition-all duration-200 border ${
                        config.rounds === r
                          ? 'bg-white/20 border-white/40 text-white shadow-lg'
                          : 'bg-white/5 border-white/10 text-white/60 hover:bg-white/10 hover:border-white/20'
                      }`}
                    >
                      {r}
                    </button>
                  ))}
                </div>
              </div>

              {/* Draw Time buttons */}
              <div className="mb-5">
                <label className="block text-white/70 text-xs font-medium uppercase tracking-wider mb-2">Draw Time</label>
                <div className="grid grid-cols-3 gap-2">
                  {DRAW_TIME_OPTIONS.map((t) => (
                    <button
                      type="button"
                      key={t}
                      onClick={() => handleUpdateConfig({ drawTime: t })}
                      className={`py-2 rounded-lg text-sm font-bold transition-all duration-200 border ${
                        config.drawTime === t
                          ? 'bg-white/20 border-white/40 text-white shadow-lg'
                          : 'bg-white/5 border-white/10 text-white/60 hover:bg-white/10 hover:border-white/20'
                      }`}
                    >
                      {t}s
                    </button>
                  ))}
                </div>
              </div>

              {/* Hints toggle */}
              <div>
                <label className="flex items-center gap-3 cursor-pointer group">
                  <div className="relative">
                    <input
                      type="checkbox"
                      checked={config.hintsEnabled}
                      onChange={(e) => handleUpdateConfig({ hintsEnabled: e.target.checked } as Partial<GameConfig>)}
                      className="sr-only peer"
                    />
                    <div className="w-9 h-5 bg-white/10 border border-white/20 rounded-full peer-checked:bg-purple-500/50 peer-checked:border-purple-400/50 transition-all" />
                    <div className="absolute top-0.5 left-0.5 w-4 h-4 bg-white/60 rounded-full transition-all peer-checked:translate-x-4 peer-checked:bg-white" />
                  </div>
                  <span className="text-white/70 text-xs font-medium uppercase tracking-wider group-hover:text-white/90 transition-colors">Hints</span>
                </label>
                <p className="text-white/40 text-[10px] mt-1 ml-12">Reveal letters gradually during each round</p>
              </div>
            </div>

          </div>

          {/* RIGHT COLUMN: Players + Invite */}
          <div className="flex flex-col gap-5">
          <div className="card-hand-drawn p-5 sm:p-6 flex flex-col flex-1">
            <h2 className="text-xl sm:text-2xl font-caveat font-bold text-white mb-4">👥 Players ({room.players.length})</h2>

            {/* Player list: max 5 visible, scrollable */}
            <div className="flex-1 min-h-0 overflow-y-auto scrollbar-hide mb-5" style={{ maxHeight: '275px' }}>
              <div className="space-y-2.5">
                {room.players.map((player) => (
                  <div
                    key={player.id}
                    className="bg-white/8 hover:bg-white/12 border border-white/15 p-3.5 rounded-lg flex items-center justify-between transition-all duration-200 group"
                  >
                    <div className="flex items-center gap-2.5">
                      <div className="w-8 h-8 rounded-full bg-white/10 border border-white/20 flex items-center justify-center text-sm font-bold text-white/80">
                        {player.username.charAt(0).toUpperCase()}
                      </div>
                      <div>
                        <span className="text-white font-semibold text-sm block">{player.username}</span>
                        {player.isHost && <span className="text-[10px] text-yellow-400/80 font-bold">👑 Host</span>}
                      </div>
                    </div>
                    <span className={`text-xs font-bold px-2 py-1 rounded-full transition-colors ${
                      player.ready
                        ? 'bg-green-500/20 text-green-400 border border-green-500/30'
                        : 'bg-white/5 text-gray-400 border border-white/10'
                    }`}>
                      {player.ready ? '✓ Ready' : 'Waiting'}
                    </span>
                  </div>
                ))}
                {Array.from({ length: Math.max(0, (room.maxPlayers || config.maxPlayers) - room.players.length) }).map((_, i) => (
                  <div
                    key={`empty-${i}`}
                    className="border border-dashed border-white/10 p-3.5 rounded-lg flex items-center gap-2.5"
                  >
                    <div className="w-8 h-8 rounded-full bg-white/5 border border-dashed border-white/10 flex items-center justify-center text-xs text-white/15">
                      ?
                    </div>
                    <span className="text-white/15 text-sm italic">Empty slot</span>
                  </div>
                ))}
              </div>
            </div>

            {/* Action buttons */}
            <div className="space-y-2.5 mt-auto">
              <button
                type="button"
                onClick={handleEnterFreeDraw}
                className="w-full bg-gradient-to-r from-amber-500/50 to-amber-600/50 hover:from-amber-500/60 hover:to-amber-600/60 border border-amber-400/50 text-amber-100 hover:text-amber-50 px-4 py-3 rounded-lg font-bold backdrop-blur-sm transition-all text-sm"
              >
                Free Draw Mode
              </button>

              {allReady && room.players.length >= 2 && (
                <button
                  type="button"
                  onClick={handleStartGame}
                  className="w-full bg-gradient-to-r from-indigo-500/30 to-indigo-600/30 hover:from-indigo-500/40 hover:to-indigo-600/40 border border-indigo-400/50 text-indigo-100 hover:text-indigo-50 px-4 py-3 rounded-lg font-bold backdrop-blur-sm transition-all text-sm"
                >
                  Launch Game
                </button>
              )}

              {(!allReady || room.players.length < 2) && (
                <p className="text-white/50 text-xs text-center font-medium italic">
                  {room.players.length < 2 ? 'Waiting for 2+ players' : 'All players must be ready'}
                </p>
              )}
            </div>
          </div>

          {/* Invite Card */}
          <div className="card-hand-drawn p-5 sm:p-6">
            <h2 className="text-xl sm:text-2xl font-caveat font-bold text-white mb-4">🔗 Invite Friends</h2>

            <div className="p-3 bg-purple-500/15 border border-purple-400/20 rounded-lg text-white/80 text-xs backdrop-blur-sm mb-4">
              <p className="font-medium text-white/90 mb-0.5">💡 How to join:</p>
              <p>Share your room ID or invite link. Friends can join anytime!</p>
            </div>

            <div className="space-y-2">
              <button
                type="button"
                onClick={() => handleCopy('link')}
                className="w-full bg-gradient-to-r from-blue-500/50 to-blue-600/40 hover:from-blue-500/60 hover:to-blue-600/50 border border-blue-400/40 text-blue-100 hover:text-blue-50 px-4 py-2.5 rounded-lg font-bold backdrop-blur-sm transition-all text-sm"
              >
                {copied === 'link' ? '✓ Copied!' : '📋 Copy Invite Link'}
              </button>
              
              <button
                type="button"
                onClick={() => handleCopy('id')}
                className="w-full bg-gradient-to-r from-cyan-500/25 to-cyan-600/25 hover:from-cyan-500/35 hover:to-cyan-600/45 border border-cyan-400/40 text-cyan-100 hover:text-cyan-50 px-4 py-2.5 rounded-lg font-bold backdrop-blur-sm transition-all text-sm"
              >
                {copied === 'id' ? '✓ Copied!' : `🎮 Copy Room ID`}
              </button>
            </div>
          </div>
          </div>
        </div>
      </div>
    </main>
  )
}
