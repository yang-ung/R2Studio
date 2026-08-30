import { createHash } from "node:crypto";

export type PromptProfileStatus = "draft" | "approved" | "active" | "retired";

export interface PromptProfileContent {
  roleTemplateName: string;
  roleTemplateMarkdown: string;
  agentOverlayMarkdown: string;
}

/** DB와 Worker가 같은 canonical payload를 hash하도록 줄바꿈을 명시적으로 고정한다. */
export function promptProfileContentSha256(profile: PromptProfileContent): string {
  return createHash("sha256")
    .update(`v1\n${profile.roleTemplateName}\n${profile.roleTemplateMarkdown}\n${profile.agentOverlayMarkdown}`)
    .digest("hex");
}

export function effectivePromptSha256(prompt: string): string {
  return createHash("sha256").update(prompt).digest("hex");
}
