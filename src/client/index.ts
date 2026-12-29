/**
 * Typed client for the reference API. Uses only `fetch` and Web Crypto, so it runs
 * in Node.js and in browsers, and imports nothing from the server.
 *
 *   const api = new TenentisClient({ baseUrl: 'https://api.example.com', token: () => getAccessToken() });
 *   const acme = api.tenant(tenantId);
 *   const contact = await acme.contacts.create({ displayName: 'Ada' });
 *   for await (const c of acme.contacts.all({ sort: '-created' })) { ... }
 *
 * Every write that supports it carries an Idempotency-Key, so the client can
 * repeat it after a lost answer without storing it twice.
 */
export interface Contact {
  id: string;
  display_name: string;
  email: string | null;
  custom_fields: Record<string, string | number | boolean | null>;
  created_by: string;
  created_at: string;
  updated_at: string;
}
export interface ContactInput {
  displayName: string;
  email?: string | null;
  customFields?: Record<string, string | number | boolean | null>;
}
export interface ContactNote {
  id: string;
  contact_id: string;
  body: string;
  created_by: string;
  created_at: string;
}
export interface Field {
  entityType: string;
  key: string;
  label: string;
  dataType: 'text' | 'number' | 'boolean' | 'date' | 'enum';
  required: boolean;
  options: { maxLength?: number; min?: number; max?: number; choices?: string[] };
  status: 'active' | 'deprecated';
  version: number;
}
export type Role = 'owner' | 'admin' | 'member' | 'viewer';
export interface Member {
  subject_id: string;
  display_name: string | null;
  role: Role;
  status: 'active' | 'suspended' | 'revoked';
  created_at: string;
  updated_at: string;
}
export interface Invitation {
  id: string;
  role: Role;
  label: string | null;
  created_by: string;
  created_at: string;
  expires_at: string;
  accepted_by: string | null;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
}
export interface AuditEvent {
  id: string;
  event_type: string;
  actor_kind: string;
  actor_subject_id: string | null;
  target_type: string | null;
  target_id: string | null;
  data: Record<string, unknown>;
  occurred_at: string;
}
export interface Job {
  id: string;
  type: string;
  status: 'queued' | 'running' | 'completed' | 'dead';
  attempts: number;
  max_attempts: number;
  run_at: string;
  last_error: string | null;
  created_by: string;
  created_at: string;
  finished_at: string | null;
}

export interface Page<T> {
  readonly data: T[];
  readonly nextCursor: string | null;
}
export interface PageOptions {
  limit?: number;
  cursor?: string;
}
export type ContactQuery = PageOptions & { sort?: 'name' | 'created' | '-created'; email?: string; field?: { key: string; value: string | number | boolean } };

/** Any answer that is not a success. Decide by `code`. */
export class TenentisApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues: readonly string[];
  /** Name it when you report a problem: the server log has the same id. */
  readonly requestId: string | null;
  constructor(status: number, code: string, message: string, issues: readonly string[], requestId: string | null) {
    super(message);
    this.name = 'TenentisApiError';
    this.status = status;
    this.code = code;
    this.issues = issues;
    this.requestId = requestId;
  }
}

export interface ClientOptions {
  readonly baseUrl: string;
  /** Called for every request, so that a refreshed token is used. */
  readonly token: () => string | Promise<string>;
  readonly fetch?: typeof fetch;
  /** Repetitions after 429, 502, 503, 504 or a lost connection. Default 2. */
  readonly retries?: number;
  /** For one attempt. Default 30 s. */
  readonly timeoutMs?: number;
}

type Query = Record<string, string | number | undefined>;
interface Call {
  readonly query?: Query;
  readonly body?: unknown;
  /** The route accepts an Idempotency-Key. */
  readonly idempotent?: boolean;
}

const MAX_WAIT_MS = 30_000;
const LOCAL = /^(localhost|127(\.\d+){3}|\[::1\])$/;

export class TenentisClient {
  readonly #options: ClientOptions;
  readonly #base: string;

  constructor(options: ClientOptions) {
    const url = new URL(options.baseUrl);
    if (url.protocol !== 'https:' && !LOCAL.test(url.hostname)) throw new Error('baseUrl must use https, because every request carries a token');
    this.#base = url.toString().replace(/\/+$/, '');
    this.#options = options;
  }

  tenant(tenantId: string): TenantClient {
    return new TenantClient((method, path, call) => this.#send(method, `/v1/tenants/${encodeURIComponent(tenantId)}${path}`, call ?? {}));
  }

  async acceptInvitation(token: string): Promise<{ tenantId: string; subjectId: string; role: Role }> {
    return ((await this.#send('POST', '/v1/invitations/accept', { body: { token } })) as { data: { tenantId: string; subjectId: string; role: Role } }).data;
  }

  async #send(method: string, path: string, call: Call): Promise<unknown> {
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(call.query ?? {})) if (value !== undefined) query.set(name, String(value));
    const url = `${this.#base}${path}${query.size > 0 ? `?${query}` : ''}`;
    // One key for all attempts of this operation.
    const key = call.idempotent ? globalThis.crypto.randomUUID() : null;
    const repeatable = method === 'GET' || key !== null;
    const retries = this.#options.retries ?? 2;
    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await (this.#options.fetch ?? fetch)(url, {
          method,
          headers: {
            authorization: `Bearer ${await this.#options.token()}`,
            accept: 'application/json',
            ...(method === 'GET' || method === 'DELETE' ? {} : { 'content-type': 'application/json' }),
            ...(key ? { 'idempotency-key': key } : {}),
          },
          ...(method === 'GET' || method === 'DELETE' ? {} : { body: JSON.stringify(call.body ?? {}) }),
          redirect: 'error', // never carry the token to another address
          signal: AbortSignal.timeout(this.#options.timeoutMs ?? 30_000),
        });
      } catch (error) {
        if (!repeatable || attempt >= retries) throw error;
        await pause(backoff(attempt));
        continue;
      }
      if (response.ok) return response.status === 204 ? undefined : response.json();
      // 429 is always refused before any work.
      if (attempt < retries && (response.status === 429 || (repeatable && [502, 503, 504].includes(response.status)))) {
        await response.body?.cancel();
        const wait = Number(response.headers.get('retry-after') ?? 0) * 1000;
        if (wait <= MAX_WAIT_MS) {
          await pause(Math.max(wait || 0, backoff(attempt)));
          continue;
        }
        throw new TenentisApiError(response.status, 'rate_limited', `try again in ${wait / 1000} s`, [], response.headers.get('x-request-id'));
      }
      const answer = (await response.json().catch(() => ({}))) as { error?: string; message?: string; issues?: string[] };
      throw new TenentisApiError(response.status, answer.error ?? 'unknown', answer.message ?? `HTTP ${response.status}`, answer.issues ?? [], response.headers.get('x-request-id'));
    }
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const backoff = (attempt: number): number => 200 * 2 ** attempt * (0.5 + Math.random());

type Send = (method: string, path: string, call?: Call) => Promise<unknown>;

class TenantClient {
  readonly #send: Send;
  constructor(send: Send) {
    this.#send = send;
  }

  readonly contacts = {
    list: (options: ContactQuery = {}): Promise<Page<Contact>> => {
      const { field, ...rest } = options;
      return this.#page('/contacts', { ...rest, ...(field ? { field: field.key, value: JSON.stringify(field.value) } : {}) });
    },
    /** Every contact, page by page. */
    all: (options: Omit<ContactQuery, 'cursor'> = {}): AsyncGenerator<Contact> => every((cursor) => this.contacts.list({ ...options, ...cursor })),
    get: (id: string): Promise<Contact> => this.#one('GET', `/contacts/${encodeURIComponent(id)}`),
    create: (input: ContactInput): Promise<Contact> => this.#one('POST', '/contacts', { body: input, idempotent: true }),
    update: (id: string, input: Partial<ContactInput>): Promise<Contact> => this.#one('PATCH', `/contacts/${encodeURIComponent(id)}`, { body: input, idempotent: true }),
    delete: async (id: string): Promise<void> => void (await this.#send('DELETE', `/contacts/${encodeURIComponent(id)}`, { idempotent: true })),
    addNote: (id: string, body: string): Promise<ContactNote> => this.#one('POST', `/contacts/${encodeURIComponent(id)}/notes`, { body: { body }, idempotent: true }),
    /** Runs in the background. Look at `jobs` for the outcome. */
    import: (contacts: ContactInput[]): Promise<{ jobId: string }> => this.#one('POST', '/contact-imports', { body: { contacts }, idempotent: true }),
  };

  readonly fields = {
    list: (entityType: string): Promise<Field[]> => this.#one('GET', `/fields/${encodeURIComponent(entityType)}`),
    define: (entityType: string, input: Pick<Field, 'key' | 'label' | 'dataType'> & { options?: Field['options'] }): Promise<Field> =>
      this.#one('POST', `/fields/${encodeURIComponent(entityType)}`, { body: input, idempotent: true }),
  };

  readonly members = {
    list: (options: PageOptions = {}): Promise<Page<Member>> => this.#page('/members', { ...options }),
    update: (subjectId: string, change: { role?: Role; status?: 'active' | 'suspended' }): Promise<Member> => this.#one('PATCH', `/members/${encodeURIComponent(subjectId)}`, { body: change }),
    /** With your own id: leave the tenant. */
    remove: async (subjectId: string): Promise<void> => void (await this.#send('DELETE', `/members/${encodeURIComponent(subjectId)}`)),
  };

  readonly invitations = {
    list: (options: PageOptions = {}): Promise<Page<Invitation>> => this.#page('/invitations', { ...options }),
    /** The token is only in this answer. */
    create: (input: { role: Exclude<Role, 'owner'>; label?: string; expiresInDays?: number }): Promise<Invitation & { token: string }> => this.#one('POST', '/invitations', { body: input }),
    revoke: async (id: string): Promise<void> => void (await this.#send('DELETE', `/invitations/${encodeURIComponent(id)}`)),
  };

  readonly auditEvents = {
    list: (options: PageOptions & { eventType?: string; targetId?: string; actorId?: string } = {}): Promise<Page<AuditEvent>> => this.#page('/audit-events', { ...options }),
  };

  readonly jobs = {
    list: (options: PageOptions & { status?: Job['status'] } = {}): Promise<Page<Job>> => this.#page('/jobs', { ...options }),
    requeue: (id: string): Promise<Job> => this.#one('POST', `/jobs/${encodeURIComponent(id)}/requeue`, { idempotent: true }),
  };

  async #one<T>(method: string, path: string, call?: Call): Promise<T> {
    return ((await this.#send(method, path, call)) as { data: T }).data;
  }

  async #page<T>(path: string, query: Query): Promise<Page<T>> {
    const answer = (await this.#send('GET', path, { query })) as { data: T[]; page: { nextCursor: string | null } };
    return { data: answer.data, nextCursor: answer.page.nextCursor };
  }
}

async function* every<T>(load: (cursor: { cursor?: string }) => Promise<Page<T>>): AsyncGenerator<T> {
  let cursor: string | null = null;
  do {
    const page: Page<T> = await load(cursor === null ? {} : { cursor });
    yield* page.data;
    cursor = page.nextCursor;
  } while (cursor !== null);
}
export type { TenantClient };
