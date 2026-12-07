import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertLocalTarget, baseUrl } from './guard';

export type Cell = 'allow' | 'deny' | 'own' | 'tenant';

export interface Operation {
  name: string;
  method: string;
  ownPath: string;
  otherPath?: string;
  otherTenantPath?: string;
  body: unknown;
  cells: Record<string, Cell>;
  probeFields?: string[];
  serverSet?: string[];
}

export interface AttackConfig {
  roles: Record<string, { headers: Record<string, string> }>;
  operations: Operation[];
}

export interface Answer {
  status: number;
  text: string;
}

export function loadConfig(): AttackConfig {
  assertLocalTarget();
  return JSON.parse(readFileSync(join(__dirname, 'attack.json'), 'utf8')) as AttackConfig;
}

export async function call(config: AttackConfig, role: string, method: string, path: string, body: unknown): Promise<Answer> {
  const headers: Record<string, string> = { ...config.roles[role].headers };
  if (body !== null && body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(baseUrl() + path, {
    method,
    headers,
    body: body === null || body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
  });
  return { status: response.status, text: await response.text() };
}

export function isDenied(answer: Answer): boolean {
  return answer.status === 401 || answer.status === 403 || answer.status === 404;
}

export function isAllowed(answer: Answer): boolean {
  return answer.status >= 200 && answer.status < 400;
}
