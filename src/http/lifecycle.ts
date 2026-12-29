import type { Server } from 'node:http';
import type { Readiness } from './health.ts';

export interface ShutdownOptions {
  readonly servers: readonly Server[];
  readonly readiness?: Readiness;
  /** Time to keep serving after /readyz turns negative, so that a load balancer notices. */
  readonly delayMs?: number;
  /** After this long, open connections are cut. */
  readonly deadlineMs: number;
  /** Closes what the servers used, such as pools and workers. */
  readonly close: () => Promise<unknown>;
  readonly onPhase?: (phase: 'draining' | 'closing' | 'forced' | 'stopped') => void;
}

/**
 * Stops in this order: not ready, wait, no new connections, let running
 * requests finish, close pools. Resolves to "forced" when the deadline cut
 * something off: a write that was committing then has an unknown outcome.
 */
export async function shutDown(options: ShutdownOptions): Promise<'clean' | 'forced'> {
  options.readiness?.drain();
  options.onPhase?.('draining');
  if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));

  options.onPhase?.('closing');
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'forced'>((resolve) => {
    timer = setTimeout(() => {
      options.onPhase?.('forced');
      for (const server of options.servers) server.closeAllConnections();
      resolve('forced');
    }, options.deadlineMs);
  });
  const orderly = (async (): Promise<'clean'> => {
    await Promise.all(options.servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    await options.close();
    return 'clean';
  })();
  try {
    return await Promise.race([orderly, deadline]);
  } finally {
    clearTimeout(timer);
    options.onPhase?.('stopped');
  }
}
