import assert from 'node:assert';
import { test } from 'node:test';
import { Answer } from './harness';

export interface RaceOptions {
  parallel?: number;
  rounds?: number;
  prepare?: (round: number) => Promise<void>;
  request: (round: number, index: number) => Promise<Answer>;
  invariant: (round: number, answers: Answer[]) => Promise<string | null>;
}

export function race(operation: string, options: RaceOptions): void {
  const parallel = options.parallel ?? 10;
  const rounds = options.rounds ?? 5;
  test(`RACE-${operation}`, async () => {
    for (let round = 0; round < rounds; round += 1) {
      if (options.prepare) await options.prepare(round);
      const answers = await Promise.all(Array.from({ length: parallel }, (_, index) => options.request(round, index)));
      assert.ok(answers.every((answer) => answer.status < 500), `round ${round}: a request ended with a server error`);
      const broken = await options.invariant(round, answers);
      assert.strictEqual(broken, null, `round ${round}: ${broken}`);
    }
  });
}
