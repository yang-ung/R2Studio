import { createHash } from "node:crypto";
import { redactText } from "../shared/redaction.js";
import { WorkspacePolicyError } from "./workspace-policy.js";

export type WorkerFailureSource = "worker" | "reviewer" | "task";

export interface WorkerFailureMetadata {
  errorClass: string;
  errorFingerprint: string;
  message: string;
}

/**
 * 메시지 원문은 redaction 뒤 제한적으로 보관하고, 반복 판정에는 volatile ID·숫자를
 * 제거한 digest만 쓴다. fingerprint가 credential 또는 raw workspace를 새 channel로
 * 재노출해서는 안 된다.
 */
export function classifyWorkerFailure(
  source: WorkerFailureSource,
  error: unknown,
  fixedErrorClass?: string
): WorkerFailureMetadata {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = redactText(rawMessage).slice(0, 5_000);
  const errorClass = fixedErrorClass ?? inferErrorClass(error, message);
  if (!/^[a-z][a-z0-9_]{2,62}$/u.test(errorClass)) {
    throw new Error("Worker failure class 형식이 올바르지 않습니다.");
  }
  const normalized = normalizeFailureMessage(message);
  return {
    errorClass,
    errorFingerprint: createHash("sha256").update(`worker-failure-v1\n${source}\n${errorClass}\n${normalized}`, "utf8").digest("hex"),
    message
  };
}

function inferErrorClass(error: unknown, message: string): string {
  if (error instanceof WorkspacePolicyError) return "workspace_policy_violation";
  if (error instanceof Error && error.name === "AbortError") return "runtime_timeout";
  if (/\b(timeout|timed out|시간 초과)\b/iu.test(message)) return "runtime_timeout";
  if (/\b(runner|docker daemon|connection refused|fetch failed)\b/iu.test(message)) return "runner_unavailable";
  if (/\b(verifier|criterion|evidence|verification)\b/iu.test(message)) return "verification_failed";
  return "runtime_execution_failed";
}

function normalizeFailureMessage(message: string): string {
  return message
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "<uuid>")
    .replace(/[0-9a-f]{64}/giu, "<sha256>")
    .replace(/\b\d+\b/gu, "<number>")
    .replace(/\s+/gu, " ")
    .trim();
}
