import { chmod, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * Docker의 sealed input은 scratch copy에도 mode가 보존된다. verifier가 만드는 node_modules와
 * build 산출물은 입력 volume이 아닌 job-owned tmpfs에서만 가능하도록 owner-writable로 복구한다.
 */
export async function makeVerifierScratchWorkspaceWritable(path: string): Promise<void> {
  const details = await lstat(path).catch(() => {
    throw new Error("image-owned verifier harness가 private scratch workspace를 검사하지 못했습니다.");
  });
  if (details.isSymbolicLink() || (!details.isDirectory() && !details.isFile())) {
    throw new Error("image-owned verifier harness scratch workspace에 허용되지 않은 filesystem entry가 있습니다.");
  }
  if (details.isFile()) {
    await chmod(path, details.mode & 0o111 ? 0o700 : 0o600).catch(() => {
      throw new Error("image-owned verifier harness가 private scratch file 권한을 설정하지 못했습니다.");
    });
    return;
  }
  await chmod(path, 0o700).catch(() => {
    throw new Error("image-owned verifier harness가 private scratch directory 권한을 설정하지 못했습니다.");
  });
  const entries = await readdir(path, { withFileTypes: true }).catch(() => {
    throw new Error("image-owned verifier harness가 private scratch workspace를 읽지 못했습니다.");
  });
  for (const entry of entries) await makeVerifierScratchWorkspaceWritable(join(path, entry.name));
}
