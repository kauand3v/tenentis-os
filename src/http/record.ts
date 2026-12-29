/**
 * What a request log may contain. No token, header, query, body or raw path:
 * those are client input and can carry secrets or personal data. The one
 * exception is `correlationId`, limited to 64 harmless characters.
 */
export interface RequestRecord {
  /** Also sent to the client as X-Request-Id. */
  readonly requestId: string;
  /** The caller's X-Correlation-Id, when it has the accepted form. */
  readonly correlationId: string | null;
  /** Set when tracing is on. */
  readonly traceId: string | null;
  readonly method: string;
  /** Route pattern, or null when nothing matched. */
  readonly route: string | null;
  /** Tenant named in the route, when it is a UUID. On a 403 it was requested, not authorized. */
  readonly requestedTenantId: string | null;
  /** Set only after authorization. */
  readonly subjectId: string | null;
  readonly status: number;
  readonly error: string | null;
  /** Why access was refused. The client gets a uniform message instead. */
  readonly denialReason: string | null;
  /** Which protection refused the request: "overload", or the name of a rate limit. */
  readonly rejectedBy: string | null;
  readonly durationMs: number;
}
