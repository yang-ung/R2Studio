import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

export const CONTROL_PLANE_VERIFIER_PROFILE_ID = "r2studio.project.v1";
export const CONTROL_PLANE_VERIFIER_PROFILE_TRUST_LEVEL = "self_hosted_untrusted" as const;

export type ControlPlaneTypecheckTarget = "backend" | "web";

interface ProfileSourceRoot {
  path: string;
  allowedExtensions: readonly string[];
  typecheck: ControlPlaneTypecheckTarget | null;
}

interface ControlPlaneVerifierProfile {
  id: string;
  requiredFiles: readonly string[];
  sourceRoots: readonly ProfileSourceRoot[];
  buildEntry: string;
  backendCompilerOptions: Record<string, unknown>;
  webCompilerOptions: Record<string, unknown>;
}

interface ProfileDirectoryEntry {
  name: string;
  isDirectory(): boolean;
  isFile(): boolean;
}

export interface ControlPlaneVerifierProfileEvidence {
  id: string;
  digest: string;
  suiteDigest: string;
  trustLevel: typeof CONTROL_PLANE_VERIFIER_PROFILE_TRUST_LEVEL;
}

const profile = Object.freeze<ControlPlaneVerifierProfile>({
  id: CONTROL_PLANE_VERIFIER_PROFILE_ID,
  // 외부 acceptance suite가 import·검사하는 최소 application surface다. source layout을
  // 바꾸려면 staged candidate가 아니라 control-plane profile을 versioned 변경해야 한다.
  requiredFiles: [
    "src/shared/verifier-registry.ts",
    "src/worker/verifiers.ts",
    "web/index.html",
    "web/src/main.tsx"
  ],
  sourceRoots: [
    { path: "src", allowedExtensions: [".ts", ".mjs", ".sh"], typecheck: "backend" },
    { path: "test", allowedExtensions: [".ts"], typecheck: "backend" },
    { path: "web/src", allowedExtensions: [".ts", ".tsx", ".css"], typecheck: "web" }
  ],
  buildEntry: "web/src/main.tsx",
  backendCompilerOptions: {
    target: "ES2024",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    skipLibCheck: true,
    types: ["node"]
  },
  webCompilerOptions: {
    target: "ES2022",
    lib: ["ES2022", "DOM", "DOM.Iterable"],
    module: "ESNext",
    moduleResolution: "Bundler",
    jsx: "react-jsx",
    strict: true,
    noUncheckedIndexedAccess: true,
    skipLibCheck: true
  }
});

const profileSourcePath = fileURLToPath(import.meta.url);
const suitePath = fileURLToPath(new URL("./control-plane-verifier-suite.ts", import.meta.url));
const viteConfigPath = fileURLToPath(new URL("./control-plane-vite-config.mjs", import.meta.url));
const verifierHarnessPath = fileURLToPath(new URL("./verifier-harness.ts", import.meta.url));
const verifierScratchPath = fileURLToPath(new URL("./verifier-scratch.ts", import.meta.url));
const workerVerifierReferencePath = fileURLToPath(new URL("../worker/verifiers.ts", import.meta.url));
const verifierRegistryReferencePath = fileURLToPath(new URL("../shared/verifier-registry.ts", import.meta.url));
const controlPlaneRootPath = resolve(dirname(profileSourcePath), "..", "..");
const controlPlaneArtifactDigests = Object.freeze({
  profile: sha256(readFileSync(profileSourcePath)),
  suite: sha256(readFileSync(suitePath)),
  viteConfig: sha256(readFileSync(viteConfigPath)),
  harness: sha256(readFileSync(verifierHarnessPath)),
  scratch: sha256(readFileSync(verifierScratchPath)),
  workerVerifierReference: sha256(readFileSync(workerVerifierReferencePath)),
  verifierRegistryReference: sha256(readFileSync(verifierRegistryReferencePath)),
  dependencyLock: sha256(readFileSync(join(controlPlaneRootPath, "package-lock.json")))
});

export const CONTROL_PLANE_VERIFIER_SUITE_DIGEST = controlPlaneArtifactDigests.suite;
export const CONTROL_PLANE_VERIFIER_PROFILE_DIGEST = sha256(stableJson({
  ...profile,
  artifacts: controlPlaneArtifactDigests
}));
export const CONTROL_PLANE_VERIFIER_PROFILE_EVIDENCE: Readonly<ControlPlaneVerifierProfileEvidence> = Object.freeze({
  id: CONTROL_PLANE_VERIFIER_PROFILE_ID,
  digest: CONTROL_PLANE_VERIFIER_PROFILE_DIGEST,
  suiteDigest: CONTROL_PLANE_VERIFIER_SUITE_DIGEST,
  trustLevel: CONTROL_PLANE_VERIFIER_PROFILE_TRUST_LEVEL
});
export const CONTROL_PLANE_VERIFIER_PROFILE_ENVIRONMENT = Object.freeze({
  R2STUDIO_CONTROL_PROFILE_ID: CONTROL_PLANE_VERIFIER_PROFILE_EVIDENCE.id,
  R2STUDIO_CONTROL_PROFILE_DIGEST: CONTROL_PLANE_VERIFIER_PROFILE_EVIDENCE.digest,
  R2STUDIO_CONTROL_PROFILE_SUITE_DIGEST: CONTROL_PLANE_VERIFIER_PROFILE_EVIDENCE.suiteDigest,
  R2STUDIO_CONTROL_PROFILE_TRUST_LEVEL: CONTROL_PLANE_VERIFIER_PROFILE_EVIDENCE.trustLevel
});

/**
 * source tsconfig/Vite config/test discovery를 acceptance gate로 읽기 전에, image-owned
 * profile이 요구하는 candidate entry와 허용 file type을 먼저 fail-closed로 확인한다.
 */
export function assertControlPlaneVerifierProfile(workspace: string): void {
  if (!isAbsolute(workspace)) throw new Error("control-plane verifier profile workspace는 절대 경로여야 합니다.");
  for (const requiredFile of profile.requiredFiles) assertRegularFile(workspace, requiredFile);
  for (const root of profile.sourceRoots) collectProfileFiles(workspace, root);
}

/** source tsconfig 없이 image-owned compiler options와 no-follow enumerated files를 쓴다. */
export function writeControlPlaneTypecheckConfig(
  target: ControlPlaneTypecheckTarget,
  workspace: string,
  destination: string
): void {
  const files = profile.sourceRoots
    .filter((root) => root.typecheck === target)
    .flatMap((root) => collectProfileFiles(workspace, root))
    .sort((left, right) => left.localeCompare(right));
  if (files.length === 0) throw new Error(`control-plane verifier profile ${target} typecheck 대상이 비어 있습니다.`);
  const compilerOptions = {
    ...(target === "backend" ? profile.backendCompilerOptions : profile.webCompilerOptions),
    // 생성 config는 private scratch에 있으므로 TypeScript가 config 위치를 기준으로
    // candidate dependency를 찾지 않게 image-owned toolchain symlink를 명시한다.
    typeRoots: [join(workspace, "node_modules", "@types")]
  };
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  writeFileSync(destination, `${JSON.stringify({ compilerOptions, files }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

export function controlPlaneBuildEntryPath(workspace: string): string {
  return join(workspace, profile.buildEntry);
}

export function controlPlaneVerifierSuitePath(): string {
  return suitePath;
}

/**
 * Docker supervisor가 job에 inject한 receipt가 job image의 baked control-plane asset과
 * 다르면 verifier를 시작하지 않는다. local compatibility executor는 해당 env를 주지
 * 않으므로 profile source 자체의 검증만 수행한다.
 */
export function assertControlPlaneVerifierProfileEnvironment(environment: Readonly<Record<string, string | undefined>>): void {
  const entries = Object.entries(CONTROL_PLANE_VERIFIER_PROFILE_ENVIRONMENT) as Array<[keyof typeof CONTROL_PLANE_VERIFIER_PROFILE_ENVIRONMENT, string]>;
  const supplied = entries.filter(([key]) => {
    const value = environment[key];
    return value !== undefined && value !== "";
  });
  if (supplied.length === 0) return;
  if (supplied.length !== entries.length) throw new Error("control-plane verifier profile receipt 환경 변수가 완전하지 않습니다.");
  for (const [key, expected] of entries) {
    if (environment[key] !== expected) throw new Error("control-plane verifier job image가 supervisor profile receipt와 일치하지 않습니다.");
  }
}

function collectProfileFiles(workspace: string, root: ProfileSourceRoot): string[] {
  const rootPath = join(workspace, root.path);
  return collectFiles(rootPath, workspace, root.allowedExtensions);
}

function collectFiles(directory: string, workspace: string, allowedExtensions: readonly string[]): string[] {
  let entries: readonly ProfileDirectoryEntry[];
  try {
    entries = readdirSync(directory, { withFileTypes: true, encoding: "utf8" }) as unknown as readonly ProfileDirectoryEntry[];
  } catch {
    throw new Error(`control-plane verifier profile source root를 읽을 수 없습니다: ${relative(workspace, directory)}`);
  }
  const files: string[] = [];
  for (const entry of entries) {
    const candidate = join(directory, entry.name);
    const candidateRelative = relative(workspace, candidate);
    if (entry.isDirectory()) {
      files.push(...collectFiles(candidate, workspace, allowedExtensions));
      continue;
    }
    if (!entry.isFile()) throw new Error(`control-plane verifier profile은 일반 파일만 허용합니다: ${candidateRelative}`);
    const extension = extname(entry.name);
    if (!allowedExtensions.includes(extension)) {
      throw new Error(`control-plane verifier profile이 허용하지 않는 source file extension입니다: ${candidateRelative}`);
    }
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(candidate);
    } catch {
      throw new Error(`control-plane verifier profile source file을 확인할 수 없습니다: ${candidateRelative}`);
    }
    if (!stat.isFile()) throw new Error(`control-plane verifier profile file type이 바뀌었습니다: ${candidateRelative}`);
    if (extension === ".ts" || extension === ".tsx") files.push(candidate);
  }
  return files;
}

function assertRegularFile(workspace: string, relativePath: string): void {
  const candidate = join(workspace, relativePath);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(candidate);
  } catch {
    throw new Error(`control-plane verifier profile 필수 파일이 없습니다: ${relativePath}`);
  }
  if (!stat.isFile()) throw new Error(`control-plane verifier profile 필수 파일 type이 올바르지 않습니다: ${relativePath}`);
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  throw new Error("control-plane verifier profile은 JSON 호환 값만 포함할 수 있습니다.");
}
