/**
 * Result of one executed check. `not-tested` and `inconclusive` are results of
 * their own: they are never counted as success.
 */
export type ScenarioStatus = 'held' | 'violated' | 'inconclusive' | 'not-tested';

export type ScenarioFamily =
  | 'read' | 'insert' | 'update' | 'delete' | 'missing-context' | 'invalid-context' | 'context-switch'
  | 'cross-tenant-reference' | 'privileged-role' | 'connection-reuse' | 'api' | 'async' | 'background-job'
  | 'route-access' | 'production-config';

export interface ScenarioResult {
  /** Stable across runs: no random ids. */
  readonly id: string;
  readonly family: ScenarioFamily;
  readonly object: string;
  readonly title: string;
  readonly status: ScenarioStatus;
  /** What was observed, in plain words. */
  readonly observed: string;
  readonly durationMs: number;
}

export type Observation = Pick<ScenarioResult, 'status' | 'observed'>;

export const held = (observed: string): Observation => ({ status: 'held', observed });
export const violated = (observed: string): Observation => ({ status: 'violated', observed });
export const inconclusive = (observed: string): Observation => ({ status: 'inconclusive', observed });
export const notTested = (observed: string): Observation => ({ status: 'not-tested', observed });

/** Runs one check. An unexpected exception is inconclusive, never a pass. */
export async function scenario(
  meta: Pick<ScenarioResult, 'id' | 'family' | 'object' | 'title'>,
  check: () => Promise<Observation>,
): Promise<ScenarioResult> {
  const start = performance.now();
  let observation: Observation;
  try {
    observation = await check();
  } catch (error) {
    observation = inconclusive(`unexpected ${describeError(error)}`);
  }
  return { ...meta, ...observation, durationMs: Math.round((performance.now() - start) * 100) / 100 };
}

export function describeError(error: unknown): string {
  const e = error as { code?: string; message?: string };
  return `${e?.code ?? 'error'}: ${e?.message ?? String(error)}`;
}
