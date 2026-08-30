import { stageRunnerWorkspaces } from "./workspace-stage.js";
import { redactText } from "../shared/redaction.js";

const STAGE_AGENT_SOURCE_ENV = "R2STUDIO_RUNNER_STAGE_AGENT_SOURCE";
const STAGE_PROJECT_SOURCE_ENV = "R2STUDIO_RUNNER_STAGE_PROJECT_SOURCE";
const STAGE_TARGET_ROOT_ENV = "R2STUDIO_RUNNER_STAGE_ROOT";

async function main(): Promise<void> {
  const agentSource = requiredEnvironmentValue(STAGE_AGENT_SOURCE_ENV);
  const projectSource = requiredEnvironmentValue(STAGE_PROJECT_SOURCE_ENV);
  const targetRoot = requiredEnvironmentValue(STAGE_TARGET_ROOT_ENV);
  const result = await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot });
  console.info(`runner workspace staging 완료: agent files=${result.stagedAgents}, project files=${result.stagedProjectFiles}, excluded entries=${result.excludedEntries}`);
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
