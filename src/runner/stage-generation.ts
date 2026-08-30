import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  generationFromManifest,
  runnerGenerationPinSchema,
  stageCurrentPointerSchema,
  stageGenerationContentSha256,
  stageGenerationManifestSchema,
  sameRunnerGeneration,
  type RunnerGeneration,
  type RunnerGenerationPin,
  type StageGenerationManifest
} from "../shared/runner-generation.js";
import type { WorkspaceRoots } from "../worker/workspace-policy.js";

export const STAGE_GENERATIONS_DIRECTORY = "generations";
export const STAGE_PUBLISHING_DIRECTORY = ".publishing";
export const STAGE_GENERATION_MANIFEST_FILE = "generation.v1.json";
export const STAGE_CURRENT_POINTER_FILE = "current.v1.json";

export interface ResolvedStageGeneration {
  generation: RunnerGeneration;
  manifest: StageGenerationManifest;
  workspaceRoots: WorkspaceRoots;
}

/**
 * Runner는 pointer를 한 번만 읽어 batch 전체의 physical roots를 고정한다. 이후
 * command/file executor가 current pointer를 다시 해석하면 generation 혼합이 가능하다.
 */
export async function resolveCurrentStageGeneration(stageRoot: string): Promise<ResolvedStageGeneration> {
  const root = await canonicalStageRoot(stageRoot);
  const pointer = stageCurrentPointerSchema.parse(await readJsonFile(join(root, STAGE_CURRENT_POINTER_FILE)));
  const resolved = await resolveStageGeneration(root, pointer.generationId);
  if (!sameRunnerGeneration(pointer, resolved.generation)) {
    throw new Error("runner stage current pointer와 generation manifest가 일치하지 않습니다.");
  }
  return resolved;
}

export async function resolvePinnedStageGeneration(stageRoot: string, pin: RunnerGenerationPin): Promise<ResolvedStageGeneration> {
  const parsedPin = runnerGenerationPinSchema.parse(pin);
  const root = await canonicalStageRoot(stageRoot);
  const resolved = await resolveStageGeneration(root, parsedPin.generationId);
  if (!sameRunnerGeneration(parsedPin, resolved.generation)) {
    throw new Error("runner stage pinned generation metadata가 저장된 evidence와 일치하지 않습니다.");
  }
  return resolved;
}

export async function resolveStageGeneration(stageRoot: string, generationId: string): Promise<ResolvedStageGeneration> {
  const root = await canonicalStageRoot(stageRoot);
  const parsedGenerationId = runnerGenerationPinSchema.shape.generationId.parse(generationId);
  const generationsRoot = await canonicalChildDirectory(root, STAGE_GENERATIONS_DIRECTORY);
  const generationRoot = await canonicalChildDirectory(generationsRoot, parsedGenerationId);
  const manifest = stageGenerationManifestSchema.parse(await readJsonFile(join(generationRoot, STAGE_GENERATION_MANIFEST_FILE)));
  if (manifest.generationId !== parsedGenerationId) {
    throw new Error("runner stage generation manifest ID가 경로와 일치하지 않습니다.");
  }
  const expectedContentSha256 = stageGenerationContentSha256({
    agentsFingerprint: manifest.agentsFingerprint,
    projectsFingerprint: manifest.projectsFingerprint,
    stageFormatVersion: manifest.stageFormatVersion
  });
  if (manifest.contentSha256 !== expectedContentSha256) {
    throw new Error("runner stage generation manifest content digest가 일치하지 않습니다.");
  }
  const agentsRoot = await canonicalChildDirectory(generationRoot, "agents");
  const projectsRoot = await canonicalChildDirectory(generationRoot, "projects");
  await canonicalChildDirectory(projectsRoot, "default");
  return {
    generation: generationFromManifest(manifest),
    manifest,
    workspaceRoots: Object.freeze({ agents: agentsRoot, projects: projectsRoot })
  };
}

export async function canonicalStageRoot(stageRoot: string): Promise<string> {
  if (!stageRoot || !isAbsolute(stageRoot)) throw new Error("runner stage root는 절대 경로여야 합니다.");
  try {
    const details = await lstat(stageRoot);
    if (!details.isDirectory() || details.isSymbolicLink()) throw new Error("not-directory");
    return await realpath(stageRoot);
  } catch {
    throw new Error("runner stage root를 확인할 수 없습니다.");
  }
}

async function canonicalChildDirectory(root: string, child: string): Promise<string> {
  const candidate = resolve(root, child);
  assertWithin(root, candidate);
  try {
    const details = await lstat(candidate);
    if (!details.isDirectory() || details.isSymbolicLink()) throw new Error("not-directory");
    const canonical = await realpath(candidate);
    assertWithin(root, canonical);
    return canonical;
  } catch {
    throw new Error("runner stage generation 디렉터리를 확인할 수 없습니다.");
  }
}

async function readJsonFile(path: string): Promise<unknown> {
  try {
    const details = await lstat(path);
    if (!details.isFile() || details.isSymbolicLink() || details.size > 16 * 1024) throw new Error("invalid-file");
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error("runner stage generation metadata를 읽을 수 없습니다.");
  }
}

function assertWithin(root: string, candidate: string): void {
  const difference = relative(root, candidate);
  if (difference === "" || (!difference.startsWith(`..${sep}`) && difference !== ".." && !isAbsolute(difference))) return;
  throw new Error("runner stage generation 경로가 stage root 밖을 가리킵니다.");
}
