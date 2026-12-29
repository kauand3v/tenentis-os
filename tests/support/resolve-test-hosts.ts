/**
 * Preloaded (node --import) into the server processes that
 * production-startup.test.ts starts. Certificates are checked against real host
 * names, so *.tenentis.test must resolve without touching /etc/hosts.
 */
import dns from 'node:dns';

const real = dns.lookup as (...args: unknown[]) => void;
dns.lookup = ((hostname: string, ...rest: unknown[]) => {
  const database = process.env.TEST_DATABASE_ADDRESS ?? '127.0.0.1';
  const target = hostname === 'idp.tenentis.test' ? '127.0.0.1' : hostname.endsWith('.tenentis.test') ? database : hostname;
  real(target, ...rest);
}) as typeof dns.lookup;
