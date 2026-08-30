export interface WorkerTickRunner {
  tick(): Promise<number>;
}

export interface WorkerSchedulerOptions {
  intervalMs: number;
  onTickCompleted?: (count: number) => void;
  onTickFailed?: (error: unknown) => void;
}

/**
 * 단일 process 안에서 heartbeat tick이 겹치지 않도록 직렬화한다.
 *
 * 한 tick은 Runtime 호출 때문에 interval보다 길 수 있다. 중첩 실행은 lease와
 * 비용 예약의 부하를 불필요하게 키우므로, 진행 중에는 다음 interval을 건너뛴다.
 */
export class WorkerScheduler {
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  private stopping = false;
  private stopPromise: Promise<boolean> | undefined;

  public constructor(
    private readonly worker: WorkerTickRunner,
    private readonly options: WorkerSchedulerOptions
  ) {
    if (!Number.isSafeInteger(options.intervalMs) || options.intervalMs <= 0) {
      throw new Error("WORKER_TICK_MS는 0보다 큰 안전한 정수여야 합니다.");
    }
  }

  public start(): void {
    if (this.stopping || this.timer !== undefined) return;
    void this.runIfIdle();
    this.timer = setInterval(() => void this.runIfIdle(), this.options.intervalMs);
  }

  public async stop(drainTimeoutMs: number): Promise<boolean> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.stopPromise = this.waitForInFlight(drainTimeoutMs);
    return this.stopPromise;
  }

  private async runIfIdle(): Promise<void> {
    if (this.stopping || this.inFlight) return;
    const run = this.run();
    this.inFlight = run;
    void run.finally(() => {
      if (this.inFlight === run) this.inFlight = undefined;
    });
    await run;
  }

  private async run(): Promise<void> {
    try {
      const count = await this.worker.tick();
      this.options.onTickCompleted?.(count);
    } catch (error: unknown) {
      try {
        this.options.onTickFailed?.(error);
      } catch (handlerError: unknown) {
        // 관측 hook 자체의 실패가 scheduler promise rejection으로 이어지면 다음 tick도 관측하기 어렵다.
        console.error("worker scheduler failure hook failed", handlerError);
      }
    }
  }

  private async waitForInFlight(drainTimeoutMs: number): Promise<boolean> {
    const active = this.inFlight;
    if (!active) return true;
    if (!Number.isSafeInteger(drainTimeoutMs) || drainTimeoutMs <= 0) return false;

    let timeout: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        active.then(() => true),
        new Promise<boolean>((resolve) => {
          timeout = setTimeout(() => resolve(false), drainTimeoutMs);
        })
      ]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }
}

export function workerDurationFromEnvironment(
  value: string | undefined,
  fallback: number,
  variableName: string
): number {
  const candidate = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(candidate) || candidate <= 0) {
    throw new Error(`${variableName}는 0보다 큰 안전한 정수여야 합니다.`);
  }
  return candidate;
}
