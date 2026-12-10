import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { Room, Player, ChatMessage } from './types'

interface GameStore {
  username: string
  roomId: string | null
  // Secret issued by the server for our seat in `roomId`. Sent back on
  // reconnect/refresh to reclaim the seat (score, host role) — a name alone
  // is not enough, so nobody else can take the seat over.
  playerToken: string | null
  room: Room | null
  isDrawer: boolean
  currentPlayer: Player | null
  chatMessages: ChatMessage[]
  hasHydrated: boolean
  setUsername: (username: string) => void
  setRoomId: (roomId: string) => void
  setRoom: (room: Room) => void
  setIsDrawer: (isDrawer: boolean) => void
  setCurrentPlayer: (player: Player) => void
  addChatMessage: (message: ChatMessage) => void
  clearChat: () => void
  /** Forget the current room (after leaving, being kicked, or losing the seat) */
  clearSession: () => void
}

export const gameStore = create<GameStore>()(
  persist(
    (set) => ({
      username: '',
      roomId: null,
      playerToken: null,
      room: null,
      isDrawer: false,
      currentPlayer: null,
      chatMessages: [],
      // False until sessionStorage has been read back into the store. Pages
      // must wait for this before deciding an empty username means "no session".
      hasHydrated: false,
      setUsername: (username) => set({ username }),
      setRoomId: (roomId) => set({ roomId }),
      setRoom: (room) => set({ room }),
      setIsDrawer: (isDrawer) => set({ isDrawer }),
      setCurrentPlayer: (currentPlayer) => set({ currentPlayer }),
      addChatMessage: (message) => set((state) => ({ chatMessages: [...state.chatMessages, message] })),
      clearChat: () => set({ chatMessages: [] }),
      clearSession: () => set({ roomId: null, playerToken: null, room: null, currentPlayer: null, isDrawer: false }),
    }),
    {
      // Survive page refreshes: keep identity in sessionStorage (per-tab, so
      // multiple tabs can be different players). The server's reconnect grace
      // period lets a refreshed player reclaim their seat, score intact.
      name: 'bac-session',
      storage: createJSONStorage(() => sessionStorage),
      partialize: (state) => ({ username: state.username, roomId: state.roomId, playerToken: state.playerToken }),
      onRehydrateStorage: () => (state) => {
        if (state) state.hasHydrated = true
        else gameStore.setState({ hasHydrated: true })
      },
    }
  )
)

/** Usernames the server accepts: 1-20 letters, numbers, spaces, hyphens, underscores */
export const USERNAME_PATTERN = /^[a-zA-Z0-9_ -]{1,20}$/

/** Room IDs are UUIDs */
export const ROOM_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
