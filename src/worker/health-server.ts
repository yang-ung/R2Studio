import { createServer, type Server } from "node:http";

export interface WorkerHealthSnapshot {
  live: boolean;
  ready: boolean;
  schedulerStarted: boolean;
  stopping: boolean;
  lastTickSucceededAt: string | null;
  lastTickFailedAt: string | null;
}

export class WorkerRuntimeHealth {
  private schedulerStarted = false;
  private stopping = false;
  private lastTickSucceededAt: string | undefined;
  private lastTickFailedAt: string | undefined;
  private lastTickOutcomeSequence = 0;
  private lastSuccessfulTickSequence = 0;

  public markSchedulerStarted(): void {
    if (this.stopping) return;
    this.schedulerStarted = true;
  }

  public markTickSucceeded(): void {
    if (this.stopping) return;
    this.lastTickSucceededAt = new Date().toISOString();
    this.lastSuccessfulTickSequence = ++this.lastTickOutcomeSequence;
  }

  public markTickFailed(): void {
    if (this.stopping) return;
    this.lastTickFailedAt = new Date().toISOString();
    this.lastTickOutcomeSequence += 1;
  }

  public markStopping(): void {
    this.stopping = true;
  }

  public snapshot(): WorkerHealthSnapshot {
    const ready = this.schedulerStarted
      && !this.stopping
      && this.lastSuccessfulTickSequence > 0
      && this.lastSuccessfulTickSequence === this.lastTickOutcomeSequence;
    return {
      live: !this.stopping,
      ready,
      schedulerStarted: this.schedulerStarted,
      stopping: this.stopping,
      lastTickSucceededAt: this.lastTickSucceededAt ?? null,
      lastTickFailedAt: this.lastTickFailedAt ?? null
    };
  }
}

export interface WorkerHealthServer {
  port: number;
  close(): Promise<void>;
}

/**
 * Worker는 공개 API가 아니므로 loopback listener만 연다. Compose healthcheck가 process
 * 생존이 아니라 scheduler의 마지막 tick 결과를 판정하도록 최소 상태만 노출한다.
 */
export async function startWorkerHealthServer(
  health: WorkerRuntimeHealth,
  port: number
): Promise<WorkerHealthServer> {
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new Error("worker health port는 0 이상 65535 이하의 정수여야 합니다.");
  }
  const server = createServer((request, response) => {
    const snapshot = health.snapshot();
    if (request.method !== "GET" || (request.url !== "/health" && request.url !== "/ready")) {
      response.writeHead(404, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      response.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    const readyRequest = request.url === "/ready";
    response.writeHead(readyRequest && !snapshot.ready ? 503 : 200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    });
    response.end(JSON.stringify(snapshot));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await closeServer(server);
    throw new Error("worker health listener port를 판정할 수 없습니다.");
  }
  return { port: address.port, close: () => closeServer(server) };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

export function workerHealthPortFromEnvironment(value: string | undefined): number {
  const candidate = value === undefined || value.trim() === "" ? 3_003 : Number(value);
  if (!Number.isSafeInteger(candidate) || candidate < 1 || candidate > 65_535) {
    throw new Error("R2STUDIO_WORKER_HEALTH_PORT는 1 이상 65535 이하의 정수여야 합니다.");
  }
  return candidate;
}
