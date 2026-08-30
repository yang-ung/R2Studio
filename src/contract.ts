import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";

export interface EvidenceCheckpoint { artifacts: string[]; verification: string[]; blockers: string[]; }

export function hasVerifiableEvidence(checkpoint: EvidenceCheckpoint | undefined, acceptanceCriteriaCount: number): boolean {
  if (!checkpoint || checkpoint.blockers.length > 0) return false;
  if (acceptanceCriteriaCount < 1) return false;
  if (checkpoint.artifacts.length === 0 || checkpoint.verification.length < acceptanceCriteriaCount) return false;
  // URL은 존재·내용·불변성을 현재 검증하지 못하므로 자동 완료 근거로 승인하지 않는다.
  return checkpoint.artifacts.every((reference) => reference.startsWith("/"));
}

export async function artifactsExistWithinWorkspace(artifacts: readonly string[], workspacePath: string | null): Promise<boolean> {
  if (!workspacePath || artifacts.length === 0) return false;

  let workspace: string;
  try {
    workspace = await realpath(workspacePath);
  } catch {
    return false;
  }

  for (const reference of artifacts) {
    if (!reference.startsWith("/")) return false;
    try {
      const target = await realpath(reference);
      const pathFromWorkspace = relative(workspace, target);
      if (!pathFromWorkspace || pathFromWorkspace.startsWith("..") || isAbsolute(pathFromWorkspace)) return false;
      if (!(await stat(target)).isFile()) return false;
    } catch {
      return false;
    }
  }
  return true;
}
