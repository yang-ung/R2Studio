import assert from "node:assert/strict";
import test from "node:test";
import { redactText, redactValue, redactedValue, secretValuesFromEnvironment } from "../src/shared/redaction.js";

test("등록된 환경 secret과 transport credential을 문자열에서 제거한다", () => {
  const secrets = secretValuesFromEnvironment({ OPENAI_API_KEY: "sk-live-environment-secret", LLM_RUNTIME_TOKEN: "runtime-token-value", PUBLIC_LABEL: "visible" });
  const result = redactText("Authorization: Bearer runtime-token-value key=sk-live-environment-secret postgres://worker:db-password@db:5432/r2?password=query-secret", { secretValues: secrets });
  assert.equal(result.includes("runtime-token-value"), false);
  assert.equal(result.includes("sk-live-environment-secret"), false);
  assert.equal(result.includes("db-password"), false);
  assert.equal(result.includes("query-secret"), false);
  assert.equal(result.includes(redactedValue()), true);
});

test("민감 query parameter의 접두사와 percent encoding 변형을 제거한다", () => {
  const result = redactText("https://runtime.example.test/run?client_secret=topsecret&private_key=privatevalue&private%5Fkey=encodedvalue&safe=visible");
  assert.equal(result.includes("topsecret"), false);
  assert.equal(result.includes("privatevalue"), false);
  assert.equal(result.includes("encodedvalue"), false);
  assert.match(result, /client_secret=\[REDACTED\]/u);
  assert.match(result, /private_key=\[REDACTED\]/u);
  assert.match(result, /private%5Fkey=\[REDACTED\]/u);
  assert.match(result, /safe=visible/u);
});

test("중첩 JSON payload를 원본 변경 없이 redaction한다", () => {
  const original = { token: "secret-token", nested: { authorization: "Bearer another-secret", url: "https://user:password@example.test/path" }, values: ["sk-proj-secret-value", "safe"] };
  const result = redactValue(original, { secretValues: ["secret-token", "another-secret"] }) as typeof original;
  assert.equal(result.token, redactedValue());
  assert.equal(result.nested.authorization, redactedValue());
  assert.equal(typeof result.nested.url, "string");
  assert.equal((result.nested.url as string).includes("password"), false);
  assert.equal(result.values[0], redactedValue());
  assert.equal(original.token, "secret-token");
  assert.equal(original.nested.authorization, "Bearer another-secret");
});

test("error와 순환 참조를 안전하게 직렬화 가능한 값으로 바꾼다", () => {
  const input: { self?: unknown; error: Error } = { error: new Error("Bearer unit-test-secret") };
  input.self = input;
  const result = redactValue(input, { secretValues: ["unit-test-secret"] }) as { self: string; error: { message: string } };
  assert.equal(result.self, "[Circular]");
  assert.equal(result.error.message.includes("unit-test-secret"), false);
});
