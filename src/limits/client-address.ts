import { isIP } from 'node:net';

/**
 * The network a request comes from, as a rate-limit key.
 *
 * X-Forwarded-For is written by the client until a proxy you run adds to it.
 * Each proxy appends the address it was called from, so with `trustedHops`
 * proxies of your own the caller is that many entries from the end. Anything
 * further left is a claim of the client. With 0 (the default) the header is
 * ignored.
 *
 * IPv6 addresses are cut to their /64, because one customer line usually owns
 * at least that much and could otherwise use a new address for each request.
 */
export function clientNetwork(socketAddress: string | undefined, forwardedFor: string | readonly string[] | undefined, trustedHops: number): string {
  let address = socketAddress ?? '';
  if (trustedHops > 0 && forwardedFor !== undefined) {
    const chain = (Array.isArray(forwardedFor) ? forwardedFor.join(',') : String(forwardedFor)).split(',').map((s) => s.trim());
    const candidate = chain[chain.length - trustedHops];
    if (candidate && isIP(candidate)) address = candidate;
  }
  return network(address);
}

function network(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return mapped;
  if (isIP(address) !== 6) return address || 'unknown';
  const [head = '', tail = ''] = address.toLowerCase().split('%')[0]!.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = address.includes('::') ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
