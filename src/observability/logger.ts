import pg from 'pg';
import { redactSecrets } from '../config/redact.ts';

/**
 * Structured logging: one JSON object per line. No dependency.
 *
 * What must never reach a log is removed here, not left to each caller:
 *  - values of fields whose name says they are credentials;
 *  - the parts of a PostgreSQL error that quote stored or submitted data.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** A logger that adds `fields` to every line. */
  child(fields: LogFields): Logger;
}

const SENSITIVE_NAME = /authorization|cookie|passw|secret|token|credential|api[_-]?key|signing[_-]?key|database_?url/i;

export interface LoggerOptions {
  readonly level?: LogLevel;
  readonly write?: (line: string) => void;
  readonly fields?: LogFields;
  readonly now?: () => Date;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const threshold = LOG_LEVELS.indexOf(options.level ?? 'info');
  const write = options.write ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => new Date());
  const make = (base: LogFields): Logger => {
    const at = (level: LogLevel) => (message: string, fields: LogFields = {}): void => {
      if (LOG_LEVELS.indexOf(level) < threshold) return;
      // time, level and message come last so that a field cannot replace them.
      const { time: _t, level: _l, message: _m, ...rest } = { ...base, ...fields } as Record<string, unknown>;
      write(JSON.stringify({ time: now().toISOString(), level, message, ...rest }, safeValue));
    };
    return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error'), child: (fields) => make({ ...base, ...fields }) };
  };
  return make(options.fields ?? {});
}

function safeValue(key: string, value: unknown): unknown {
  if (SENSITIVE_NAME.test(key) && value !== null && typeof value !== 'boolean') return '[redacted]';
  if (value instanceof Error) return describeError(value);
  if (typeof value === 'bigint') return value.toString();
  return value;
}

export interface LoggedError {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly table?: string;
  readonly constraint?: string;
  readonly routine?: string;
  readonly stack?: string;
  readonly cause?: LoggedError;
}

/**
 * An error as it may be logged. PostgreSQL puts row contents in `detail` and
 * submitted values in `where`, and quotes input in the message of data errors
 * (class 22). Those are left out; code, table and constraint say what failed.
 */
export function describeError(error: unknown, depth = 0): LoggedError {
  if (!(error instanceof Error)) return { name: 'NonError', message: typeof error === 'string' ? redactSecrets(error) : typeof error };
  const e = error as Error & { code?: unknown };
  const out: { -readonly [K in keyof LoggedError]: LoggedError[K] } = { name: e.name, message: redactSecrets(e.message) };
  if (typeof e.code === 'string') out.code = e.code;
  if (error instanceof pg.DatabaseError) {
    out.name = 'DatabaseError';
    if (error.code?.startsWith('22')) out.message = out.message.replace(/"[^"]*"?/g, '"[value]"');
    if (error.table) out.table = error.table;
    if (error.constraint) out.constraint = error.constraint;
    if (error.routine) out.routine = error.routine;
  }
  // Frames only: the head of a stack repeats the unfiltered message.
  const frames = e.stack?.split('\n').filter((line) => /^\s+at /.test(line)).slice(0, 8).map((line) => line.trim());
  if (frames?.length) out.stack = frames.join('\n');
  if (e.cause !== undefined && depth < 3) out.cause = describeError(e.cause, depth + 1);
  return out;
}
