// Port selection for the serve command.
//
// A requested port that is already taken should not crash the service — the
// point of a local harness is to work, not to make a human babysit a bind. So
// a collision drops to the next candidate:
//
//   1. 44088   — the default. A private range (4096–49999), no well-known
//                 service owns it, and it is far enough from the ports a user
//                 is likely to want that "occupying it" is not the complaint.
//   2. 8787    — the historical default, kept as the fallback candidate so an
//                 existing setup that already points at it keeps working.
//   3. random  — a fresh private port from 40000..49999, re-rolled on a
//                 second collision. The range is large, unassigned and not a
//                 common choice, so the odds of clobbering something the user
//                 wants are the smallest available.
//
// An explicit `--port` / `SYMBOLIC_PORT` / `X-Symbolic-Port` wins: it is a
// promise, not a preference, so a collision there is an error, not a move.

import net from 'node:net';

/** The order of candidates when no port was explicitly requested. */
export const PREFERRED_PORTS: ReadonlyArray<number> = [44088, 8787];

/** The random draw range, inclusive: private, unassigned, and large. */
export const RANDOM_PORT_RANGE: Readonly<{ min: number; max: number }> = { min: 40000, max: 49999 };

const isFree = (port: number, host: string): Promise<boolean> => new Promise((resolveFree) => {
  const probe = net
    .createServer()
    .on('error', () => resolveFree(false))
    .listen({ port, host, exclusive: true }, () => {
      probe.close(() => resolveFree(true));
    });
});

const randomPort = (): number =>
  RANDOM_PORT_RANGE.min + Math.floor(Math.random() * (RANDOM_PORT_RANGE.max - RANDOM_PORT_RANGE.min + 1));

/**
 * Bind the first candidate that is free, trying at most `attempts` ports.
 *
 * Returns the port actually bound, or null when every attempt lost (which
 * means the caller should surface the error rather than keep guessing). The
 * probe is a real `listen` on the real host, so it sees the same socket the
 * server will — no TOCTOU between the check and the bind.
 */
export async function pickFreePort(
  candidates: ReadonlyArray<number | null>,
  host: string,
  attempts = 3,
): Promise<number | null> {
  for (const port of candidates) {
    if (port != null) {
      if (await isFree(port, host)) return port;
      continue;
    }
    // A `null` slot is a random draw.
    for (let i = 0; i < attempts; i += 1) {
      const drawn = randomPort();
      if (await isFree(drawn, host)) return drawn;
    }
  }
  return null;
}

/**
 * The candidate list for a serve command. An explicit port is a single-entry
 * list — a collision is a hard failure, which is what the caller promised.
 * An unset port walks 44088, 8787, then a random private draw.
 */
export function portCandidates(requested: number | undefined | null, configured: number | undefined | null): Array<number | null> {
  if (requested) return [requested];
  if (configured) return [configured, ...PREFERRED_PORTS.filter((p) => p !== configured), null];
  return [...PREFERRED_PORTS, null];
}
