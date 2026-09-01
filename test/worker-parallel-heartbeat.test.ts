import assert from "node:assert/strict";
import { test } from "node:test";
import { CompanyWorker } from "../src/worker/worker.js";

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("병렬 heartbeat 관찰 시간이 초과됐습니다.");
}

test("due 직원 heartbeat는 최대 4개까지 병렬 실행하고 다음 대기열을 이어간다", async () => {
  const gates = Array.from({ length: 5 }, deferred);
  const started: number[] = [];
  const finished: number[] = [];
  const worker = {
    async heartbeat(agent: { id: number }): Promise<void> {
      started.push(agent.id);
      await gates[agent.id - 1]!.promise;
      finished.push(agent.id);
    }
  };
  const runDueHeartbeats = (CompanyWorker.prototype as unknown as {
    runDueHeartbeats(agents: readonly { id: number }[]): Promise<void>;
  }).runDueHeartbeats;

  const execution = runDueHeartbeats.call(worker, [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
  await waitUntil(() => started.length === 4);
  assert.deepEqual(started.sort((left, right) => left - right), [1, 2, 3, 4]);

  gates[0]!.resolve();
  await waitUntil(() => started.length === 5);
  assert.equal(started[4], 5);

  for (const gate of gates.slice(1)) gate.resolve();
  await execution;
  assert.deepEqual(finished.sort((left, right) => left - right), [1, 2, 3, 4, 5]);
});
