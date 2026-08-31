export const issueVerifierKeys = ["workspace.file.v1", "npm.typecheck.v1", "npm.test.v1", "npm.build.v1"] as const;
export type IssueVerifierKey = (typeof issueVerifierKeys)[number];
export type IssueCriterionInput = { id: string; description: string; verifierKey: IssueVerifierKey; verifierConfig: Record<string, string> };
export type IssueCriterionDraft = string | IssueCriterionInput;

function isIssueVerifierKey(value: string): value is IssueVerifierKey {
  return issueVerifierKeys.includes(value as IssueVerifierKey);
}

function isSafeArtifactPath(value: string): boolean {
  const segments = value.split("/");
  return value.length > 0 && value.length <= 500 && !value.startsWith("/") && !value.includes("\\") && !segments.some((segment) => segment.length === 0 || segment === "." || segment === "..");
}

export function parseIssueCriteria(value: string): IssueCriterionDraft[] {
  const lines = value.split("\n").map((line, index) => ({ text: line.trim(), number: index + 1 })).filter((line) => line.text);
  if (lines.length === 0) throw new Error("수락 기준을 한 개 이상 입력하세요.");
  const ids = new Set<string>();
  return lines.map<IssueCriterionDraft>(({ text, number }) => {
    // 조사 업무는 사용자가 자연어 기준만 적어도 실행할 수 있다. 완료 근거는 사람이
    // 검토하며, 파이프 형식은 기존처럼 등록 verifier를 가진 엄격한 기준으로 해석한다.
    if (!text.includes("|")) {
      if (text.length < 3 || text.length > 1_000) throw new Error(`수락 기준 ${number}행의 설명은 3자 이상 1000자 이하여야 합니다.`);
      return text;
    }
    const parts = text.split("|").map((part) => part.trim());
    if (parts.length < 3 || parts.length > 4) throw new Error(`수락 기준 ${number}행은 명령 verifier 3열 또는 파일 verifier 4열 형식이어야 합니다.`);
    const [id = "", description = "", verifierKey = "", artifactPath = ""] = parts;
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(id)) throw new Error(`수락 기준 ${number}행의 id 형식이 올바르지 않습니다.`);
    if (description.length < 3 || description.length > 1_000) throw new Error(`수락 기준 ${number}행의 설명은 3자 이상 1000자 이하여야 합니다.`);
    if (!isIssueVerifierKey(verifierKey)) throw new Error(`수락 기준 ${number}행의 verifierKey가 등록되어 있지 않습니다.`);
    if (ids.has(id)) throw new Error(`수락 기준 id '${id}'가 중복되었습니다.`);
    ids.add(id);
    if (verifierKey === "workspace.file.v1") {
      if (parts.length !== 4 || !isSafeArtifactPath(artifactPath)) throw new Error(`수락 기준 ${number}행의 artifactPath는 workspace 기준 안전한 상대 경로여야 합니다.`);
      return { id, description, verifierKey, verifierConfig: { artifactPath } };
    }
    if (parts.length === 4 && artifactPath) throw new Error(`수락 기준 ${number}행의 ${verifierKey}는 artifactPath를 받을 수 없습니다.`);
    return { id, description, verifierKey, verifierConfig: {} as Record<string, string> };
  });
}
