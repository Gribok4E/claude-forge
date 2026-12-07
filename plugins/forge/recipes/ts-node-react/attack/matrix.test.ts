import assert from 'node:assert';
import { test } from 'node:test';
import { call, isAllowed, isDenied, loadConfig, Operation } from './harness';

const config = loadConfig();

function allowRole(operation: Operation): string | undefined {
  return Object.keys(operation.cells).find((role) => operation.cells[role] === 'allow');
}

for (const operation of config.operations) {
  for (const role of Object.keys(operation.cells)) {
    const cell = operation.cells[role];
    test(`MATRIX ${operation.name} x ${role}`, async () => {
      const own = await call(config, role, operation.method, operation.ownPath, operation.body);
      if (cell === 'deny') {
        assert.ok(isDenied(own), `${role} must be denied, got ${own.status}`);
        const control = allowRole(operation);
        assert.ok(control, 'a deny cell needs one role with allow as a control');
        const answer = await call(config, control, operation.method, operation.ownPath, operation.body);
        assert.ok(isAllowed(answer), `control: ${control} must be allowed, got ${answer.status}`);
        return;
      }
      assert.ok(isAllowed(own), `${role} must be allowed, got ${own.status}`);
      if (cell === 'allow') return;
      const otherPath = cell === 'own' ? operation.otherPath : operation.otherTenantPath;
      assert.ok(otherPath, `a cell "${cell}" needs ${cell === 'own' ? 'otherPath' : 'otherTenantPath'} in attack.json`);
      const other = await call(config, role, operation.method, otherPath, operation.body);
      assert.ok(isDenied(other), `${role} must not reach the record of another ${cell === 'own' ? 'user' : 'tenant'}, got ${other.status}`);
    });
  }
}
