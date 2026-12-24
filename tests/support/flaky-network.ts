import { connect, createServer, type AddressInfo, type Socket } from 'node:net';

/** A TCP hop in front of PostgreSQL that can break in the two ways networks break. */
export interface FlakyNetwork {
  /** The same database URL, through this hop. */
  via(url: string): string;
  /** `down`: connections are cut and refused. `stalled`: they stay open and nothing moves. */
  set(state: 'up' | 'down' | 'stalled'): void;
  close(): Promise<void>;
}

export async function flakyNetwork(target: string): Promise<FlakyNetwork> {
  const { hostname, port } = new URL(target);
  let state: 'up' | 'down' | 'stalled' = 'up';
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    if (state === 'down') return void client.destroy();
    const upstream = connect(Number(port || 5432), hostname);
    for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
      sockets.add(from);
      from.on('error', () => {});
      from.on('close', () => (sockets.delete(from), to.destroy()));
      from.on('data', (chunk) => state === 'up' && to.write(chunk));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const cut = (): void => sockets.forEach((s) => s.destroy());
  return {
    via(url) {
      const u = new URL(url);
      u.hostname = '127.0.0.1';
      u.port = String((server.address() as AddressInfo).port);
      return u.toString();
    },
    set(next) {
      // Bytes were lost while stalled, so those connections cannot continue.
      if (next === 'down' || state === 'stalled') cut();
      state = next;
    },
    async close() {
      cut();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
