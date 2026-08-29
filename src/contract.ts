export interface EvidenceCheckpoint { artifacts: string[]; verification: string[]; blockers: string[]; }

export function hasVerifiableEvidence(checkpoint: EvidenceCheckpoint | undefined, acceptanceCriteriaCount: number): boolean {
  if (!checkpoint || checkpoint.blockers.length > 0) return false;
  if (checkpoint.artifacts.length === 0 || checkpoint.verification.length < acceptanceCriteriaCount) return false;
  return checkpoint.artifacts.every((reference) => reference.startsWith("/") || reference.startsWith("https://"));
}

export async function artifactsExistWithinWorkspace(artifacts: readonly string[], workspacePath: string | null): Promise<boolean> {
  const workspace = workspacePath ? resolve(workspacePath) : null;
  for (const reference of artifacts) {
    if (reference.startsWith("https://")) continue;
    if (!workspace || !reference.startsWith("/")) return false;
    const target = resolve(reference); const outside = relative(workspace, target).startsWith("..");
    if (outside) return false;
    try { if (!(await stat(target)).isFile()) return false; } catch { return false; }
  }
  return true;
}
import { stat } from "node:fs/promises";
import { relative, resolve } from "node:path";
