/**
 * Tracing hooks with the shape of the OpenTelemetry API, without depending on
 * it. A host that uses OpenTelemetry passes its own tracer:
 *
 *   tracing: {
 *     tracer: trace.getTracer('tenentis'),
 *     extract: (headers) => propagation.extract(ROOT_CONTEXT, headers),
 *   }
 *
 * Without `tracing` nothing is measured and nothing is allocated.
 *
 * Spans carry route patterns, status codes and SQL verbs. They never carry
 * tokens, parameters, SQL text, bodies or error messages.
 */
export interface TraceSpan {
  setAttribute(key: string, value: string | number | boolean): unknown;
  setStatus(status: { code: number }): unknown;
  spanContext(): { traceId: string; spanId: string };
  end(): void;
}

interface SpanOptions {
  readonly kind?: number;
  readonly attributes?: Record<string, string | number | boolean>;
}

export interface Tracer {
  startActiveSpan<T>(name: string, options: SpanOptions, fn: (span: TraceSpan) => T): T;
  // The context type belongs to the host's OpenTelemetry installation.
  startActiveSpan<T>(name: string, options: SpanOptions, context: any, fn: (span: TraceSpan) => T): T;
}

export interface Tracing {
  readonly tracer: Tracer;
  /**
   * Reads a parent span from request headers. Leave it out when requests come
   * straight from untrusted clients: they could then choose your trace ids and
   * force sampling.
   */
  readonly extract?: (headers: Readonly<Record<string, string | readonly string[] | undefined>>) => unknown;
}

export const SPAN_KIND = Object.freeze({ internal: 0, server: 1, client: 2 });
const STATUS_ERROR = 2;

/** Runs `work` in a span and marks it as failed when `work` rejects. */
export async function traced<T>(
  tracing: Tracing | undefined,
  name: string,
  options: SpanOptions,
  work: (span: TraceSpan | null) => Promise<T>,
  parent?: unknown,
): Promise<T> {
  if (!tracing) return work(null);
  const body = async (span: TraceSpan): Promise<T> => {
    try {
      return await work(span);
    } catch (error) {
      span.setStatus({ code: STATUS_ERROR });
      const code = (error as { code?: unknown }).code;
      span.setAttribute('error.type', typeof code === 'string' ? code : error instanceof Error ? error.name : 'unknown');
      throw error;
    } finally {
      span.end();
    }
  };
  return parent === undefined ? tracing.tracer.startActiveSpan(name, options, body) : tracing.tracer.startActiveSpan(name, options, parent, body);
}
