/**
 * An error whose message is safe to show to the player who caused it
 * ("Room is full", "Only host can start game", ...).
 *
 * Anything else that gets thrown is an internal bug: it is logged on the
 * server and the client only receives a generic message.
 */
export class GameError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GameError'
  }
}
