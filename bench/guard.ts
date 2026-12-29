/** The benchmark replaces role passwords and writes a lot, so it runs only against this machine. */
export function assertDisposableServer(url: string): void {
  const { hostname, search } = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(hostname) || /host=/i.test(search)) throw new Error('refusing: the benchmark runs only against a throwaway server on this machine');
}
