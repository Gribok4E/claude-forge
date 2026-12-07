import { isIP } from 'node:net';

const LOCAL_MODE = 'local-production';

function isLocalHost(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (name === 'localhost' || name === '::1') return true;
  if (isIP(name) === 4) return name.split('.')[0] === '127';
  if (isIP(name) === 6) return false;
  return /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/.test(name) && !/^[\d.]+$/.test(name) && !/^0x/.test(name);
}

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`attack guard: the environment has no ${name}. The run is stopped.`);
  return value;
}

export function baseUrl(): string {
  const url = new URL(need('ATTACK_BASE_URL'));
  if (!isLocalHost(url.hostname)) throw new Error(`attack guard: the host "${url.hostname}" is not local. The run is stopped.`);
  return url.origin;
}

export function assertLocalTarget(): void {
  baseUrl();
  const database = need('ATTACK_DB_NAME');
  const disposable = need('ATTACK_DISPOSABLE_DB');
  if (database !== disposable) throw new Error(`attack guard: the database "${database}" is not the disposable database "${disposable}". The run is stopped.`);
  const mode = need('ATTACK_LOCAL_MODE');
  if (mode !== LOCAL_MODE) throw new Error(`attack guard: the mode "${mode}" is not "${LOCAL_MODE}". The run is stopped.`);
}
