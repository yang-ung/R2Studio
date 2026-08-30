import { stageRunnerWorkspaces } from "./workspace-stage.js";
import { redactText } from "../shared/redaction.js";
import { clearStageFreshnessSocket, startStageFreshnessServer } from "./stage-freshness.js";

const STAGE_AGENT_SOURCE_ENV = "R2STUDIO_RUNNER_STAGE_AGENT_SOURCE";
const STAGE_PROJECT_SOURCE_ENV = "R2STUDIO_RUNNER_STAGE_PROJECT_SOURCE";
const STAGE_TARGET_ROOT_ENV = "R2STUDIO_RUNNER_STAGE_ROOT";
const STAGE_FRESHNESS_SOCKET_ENV = "R2STUDIO_RUNNER_STAGE_FRESHNESS_SOCKET";

async function main(): Promise<void> {
  const agentSource = requiredEnvironmentValue(STAGE_AGENT_SOURCE_ENV);
  const projectSource = requiredEnvironmentValue(STAGE_PROJECT_SOURCE_ENV);
  const targetRoot = requiredEnvironmentValue(STAGE_TARGET_ROOT_ENV);
  const freshnessSocket = requiredEnvironmentValue(STAGE_FRESHNESS_SOCKET_ENV);
  // 이전 process가 비정상 종료해 남긴 socket inode가 stage copy 중 ready로 보이지 않게 한다.
  await clearStageFreshnessSocket(freshnessSocket);
  const result = await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot });
  const server = await startStageFreshnessServer({ agentSource, projectSource, stageRoot: targetRoot, socketPath: freshnessSocket });
  console.info(`runner workspace generation publish 완료: generation=${result.generation.generationId}, agent files=${result.stagedAgents}, project files=${result.stagedProjectFiles}, excluded entries=${result.excludedEntries}, freshness socket ready`);
  await waitForShutdown();
  await server.close();
}

function waitForShutdown(): Promise<void> {
  return new Promise((resolveShutdown) => {
    const resolveOnce = (): void => resolveShutdown();
    process.once("SIGTERM", resolveOnce);
    process.once("SIGINT", resolveOnce);
  });
}

function requiredEnvironmentValue(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name}이 필요합니다.`);
  return value;
}

main().catch((error: unknown) => {
  console.error("runner workspace staging 실패", redactText(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
