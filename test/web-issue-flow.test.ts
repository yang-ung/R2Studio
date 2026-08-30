import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const appPath = new URL("../web/src/app.tsx", import.meta.url);

test("웹의 신규 업무 경로는 Issue만 생성하고 legacy Task 생성 호출을 두지 않는다", async () => {
  const app = await readFile(appPath, "utf8");

  assert.match(app, /title="실행 업무 \(Issue\)"/);
  assert.match(app, /setModal\("issue"\)}>업무 추가<\/button>/);
  assert.doesNotMatch(app, /setModal\("task"\)/);
  assert.doesNotMatch(app, /post\("\/api\/tasks"/);
  assert.doesNotMatch(app, /function TaskModal/);
});

test("웹은 Issue 재개와 Reviewer 전용 완료 결정을 상태별로 노출한다", async () => {
  const app = await readFile(appPath, "utf8");

  assert.match(app, /canReview: isOwner \|\| role === "reviewer"/);
  assert.match(app, /issue\.status === "blocked" \|\| issue\.status === "failed"/);
  assert.match(app, /issue\.status === "in_review"/);
  assert.match(app, /\/api\/issues\/\$\{issue\.id\}\/review/);
  assert.match(app, /\/api\/issues\/\$\{issue\.id\}\/status/);
});

test("웹은 재실행 가능한 Issue의 기준과 계약만 새 revision으로 수정한다", async () => {
  const app = await readFile(appPath, "utf8");

  assert.match(app, /function isIssueConfigurationEditable\(issue: Issue\): boolean \{ return issue\.status === "todo" \|\| issue\.status === "blocked" \|\| issue\.status === "failed";/);
  assert.match(app, /function IssueCriteriaModal/);
  assert.match(app, /function IssueContractModal/);
  assert.match(app, /\/api\/issues\/\$\{issue\.id\}\/acceptance-criteria/);
  assert.match(app, /\/api\/issues\/\$\{issue\.id\}\/execution-contract/);
  assert.match(app, /async function put\(path: string, body: unknown\)/);
  assert.match(app, /expectedStatusVersion: issue\.statusVersion/);
  assert.match(app, /criteria revision을 추가합니다/);
});
