'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { copyText } from '@/lib/clipboard'

interface GameNavbarProps {
  roomId: string
  isDrawer: boolean
  answer?: string
  hint?: string
  roundAnswer?: string | null
  timeRemaining: number
  totalTime: number
  round: number
  totalRounds: number
  turnIndex: number
  playerCount: number
  muted: boolean
  onToggleMute: () => void
  isHost?: boolean
  gameEnded?: boolean
  onEditSettings?: () => void
  themeColor?: string
  isChoosingWord?: boolean
  themeName?: string
  isSpectator?: boolean
  onToggleSpectator?: () => void
}

function getTimerColorNav(timerPercent: number): string {
  if (timerPercent > 50) return 'text-emerald-400'
  if (timerPercent > 25) return 'text-yellow-400'
  return 'text-red-400'
}

function renderCenterContent(props: Readonly<GameNavbarProps>): React.ReactNode {
  const { gameEnded, roundAnswer, isDrawer, answer, hint, themeColor, isChoosingWord } = props
  if (gameEnded) {
    return <span className="font-bold text-sm sm:text-lg" style={{ color: themeColor || '#818cf8' }}>Free Draw!</span>
  }
  if (isChoosingWord) {
    return <span className="font-bold text-sm sm:text-lg animate-pulse" style={{ color: themeColor || '#818cf8' }}>Choosing a word...</span>
  }
  if (roundAnswer) {
    return (
      <div className="flex items-center gap-1 sm:gap-2">
        <span className="text-gray-400 text-xs sm:text-sm hidden sm:inline">Answer:</span>
        <span className="text-yellow-400 font-bold text-sm sm:text-lg">{roundAnswer}</span>
      </div>
    )
  }
  if (isDrawer && answer) {
    return (
      <div className="flex items-center gap-1 sm:gap-2">
        <span className="text-gray-400 text-xs sm:text-sm hidden sm:inline">Draw:</span>
        <span className="text-emerald-400 font-bold text-sm sm:text-lg">{answer}</span>
      </div>
    )
  }
  return (
    <div className="text-gray-300 text-base sm:text-xl font-mono tracking-[0.2em] sm:tracking-[0.3em] truncate">
      {hint || '...'}
    </div>
  )
}

export function GameNavbar(props: Readonly<GameNavbarProps>) {
  const {
    roomId,
    timeRemaining,
    totalTime,
    muted,
    onToggleMute,
    isHost,
    gameEnded,
    onEditSettings,
    themeColor,
    themeName,
    isSpectator,
    onToggleSpectator,
  } = props
  const router = useRouter()
  const [copied, setCopied] = useState(false)

  const handleCopyLink = async () => {
    const link = `${globalThis.location.origin}/room/${roomId}`
    if (!(await copyText(link))) return
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  // The home page gives up our seat, so make sure that is what the player wants
  const handleGoHome = () => {
    if (confirm('Leave this room and go back to the home page?')) router.push('/')
  }

  const timerPercent = totalTime > 0 ? (timeRemaining / totalTime) * 100 : 0
  const timerColor = getTimerColorNav(timerPercent)

  return (
    <nav className="flex items-center justify-between bg-gray-900/90 border-b px-2 sm:px-4 h-12 sm:h-14 shrink-0" style={{ borderColor: `${themeColor || '#6366f1'}80` }}>
      {/* Left: Logo + Round info */}
      <div className="flex items-center gap-2 sm:gap-4 min-w-0">
        <button type="button" onClick={handleGoHome} className="w-10 h-10 sm:w-9 sm:h-9 flex-shrink-0 hover:opacity-80 transition-opacity" title="Leave room">
          <img src="/images/logo-bac-txt-white.svg" alt="Bad Artists Club" className="w-full h-full object-contain" />
        </button>
        <div className="bold text-xs hidden md:block font-medium text-white">
          {themeName || 'Bad Artists Club'}
        </div>
      </div>

      {/* Center: Drawing prompt / Hint + Timer */}
      <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1 justify-center">
        {renderCenterContent(props)}
        <div className={`font-bold text-base sm:text-xl tabular-nums ${timerColor}`}>
          {gameEnded ? '' : `${Math.max(timeRemaining, 0)}s`}
        </div>
      </div>

      {/* Right: Invite + Volume */}
      <div className="flex items-center gap-1 sm:gap-2">
        <button
          type="button"
          onClick={handleCopyLink}
          title="Copy invite link"
          className={`p-2 rounded-lg transition-colors ${
            copied ? 'bg-emerald-600 text-white' : 'bg-gray-800 text-gray-300 hover:bg-gray-700 hover:text-white'
          }`}
        >
          {copied ? (
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
            </svg>
          ) : (
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
            </svg>
          )}
        </button>
        {isHost && onEditSettings && (
          <button
            type="button"
            onClick={onEditSettings}
            title="Edit game settings"
            className="p-2 rounded-lg bg-gray-800 text-gray-300 hover:bg-gray-700 hover:text-white transition-colors"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
              <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
          </button>
        )}
        {onToggleSpectator && (
          <button
            type="button"
            onClick={onToggleSpectator}
            title={isSpectator ? 'Join as player' : 'Spectate'}
            className={`p-2 rounded-lg transition-colors text-xs font-bold ${
              isSpectator
                ? 'text-white hover:opacity-80'
                : 'bg-gray-800 text-gray-300 hover:bg-gray-700 hover:text-white'
            }`}
            style={isSpectator ? { backgroundColor: themeColor || '#4ade80' } : undefined}
          >
            {isSpectator ? '🎮 Play' : '👁 Watch'}
          </button>
        )}
        <button
          type="button"
          onClick={onToggleMute}
          title={muted ? 'Unmute' : 'Mute'}
          className="p-2 rounded-lg bg-gray-800 text-gray-300 hover:bg-gray-700 hover:text-white transition-colors"
        >
          {muted ? (
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" />
              <path strokeLinecap="round" strokeLinejoin="round" d="M17 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2" />
            </svg>
          ) : (
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" />
            </svg>
          )}
        </button>
      </div>
    </nav>
  )
}
