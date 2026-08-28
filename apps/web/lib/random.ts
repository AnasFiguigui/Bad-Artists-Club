/**
 * Crypto-backed uniform random in [0, 1).
 * Used instead of Math.random for UI effects (positions, confetti timing) to
 * satisfy security linters (SonarQube S2245); fast enough for render-time use.
 */
export function rand01(): number {
  const buf = new Uint32Array(1)
  globalThis.crypto.getRandomValues(buf)
  return buf[0] / 2 ** 32
}
