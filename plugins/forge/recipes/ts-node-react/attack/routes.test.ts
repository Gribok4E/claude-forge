import assert from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { app } from '<path to the module that exports the Express app>';

interface Layer {
  route?: { path: string; methods: Record<string, boolean> };
  name?: string;
  handle?: { stack?: Layer[] };
  regexp?: RegExp;
}

function prefixOf(layer: Layer): string {
  const source = layer.regexp ? layer.regexp.source : '';
  const match = /^\^\\\/(.+?)\\\/\?\(\?=\\\/\|\$\)$/.exec(source);
  return match ? '/' + match[1].replace(/\\\//g, '/') : '';
}

function collect(stack: Layer[], prefix: string, out: Set<string>): void {
  for (const layer of stack) {
    if (layer.route) {
      for (const method of Object.keys(layer.route.methods)) out.add(`${method.toUpperCase()} ${prefix}${layer.route.path}`);
    } else if (layer.name === 'router' && layer.handle && layer.handle.stack) {
      collect(layer.handle.stack, prefix + prefixOf(layer), out);
    }
  }
}

test('ROUTES dump', () => {
  const file = process.env.ATTACK_ROUTE_DUMP ?? '.dev/routes.txt';
  const routes = new Set<string>();
  const router = (app as unknown as { _router?: { stack: Layer[] }; router?: { stack: Layer[] } });
  const stack = (router._router ?? router.router)?.stack;
  assert.ok(stack, 'the app has no router stack');
  collect(stack, '', routes);
  assert.ok(routes.size > 0, 'no route was found');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, [...routes].sort().join('\n') + '\n');
});
