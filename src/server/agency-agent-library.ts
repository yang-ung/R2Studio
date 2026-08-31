import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const libraryRoot = join(process.cwd(), "third_party", "agency-agents");
const MAX_PROMPT_BYTES = 50_000;

export interface AgencyAgentTemplate {
  slug: string;
  name: string;
  description: string;
  division: string;
  sourcePath: string;
}

interface LoadedAgencyAgentTemplate extends AgencyAgentTemplate { prompt: string; }

/** Vendored snapshot만 탐색해 외부 저장소의 최신 내용이 runtime에 섞이지 않게 한다. */
export async function listAgencyAgentTemplates(): Promise<AgencyAgentTemplate[]> {
  const files = await markdownFiles(libraryRoot);
  const templates = await Promise.all(files.map(async (file) => templateFromFile(file)));
  return templates.filter((template): template is AgencyAgentTemplate => template !== null).sort((left, right) => left.division.localeCompare(right.division) || left.name.localeCompare(right.name));
}

export async function loadAgencyAgentTemplate(slug: string): Promise<LoadedAgencyAgentTemplate> {
  const template = (await listAgencyAgentTemplates()).find((candidate) => candidate.slug === slug);
  if (!template) throw new Error("선택한 Agency Agents 템플릿을 찾을 수 없습니다.");
  const prompt = await readFile(join(libraryRoot, template.sourcePath), "utf8");
  if (Buffer.byteLength(prompt, "utf8") > MAX_PROMPT_BYTES) throw new Error("Agency Agents 템플릿이 R2Studio 프롬프트 크기 상한을 초과합니다.");
  return { ...template, prompt };
}

async function markdownFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.isFile() && entry.name.endsWith(".md") ? [path] : [];
  }));
  return nested.flat();
}

async function templateFromFile(path: string): Promise<AgencyAgentTemplate | null> {
  const sourcePath = relative(libraryRoot, path);
  const segments = sourcePath.split(sep);
  if (segments.length < 2 || ["examples", "integrations", "scripts", "strategy"].includes(segments[0] ?? "")) return null;
  const prompt = await readFile(path, "utf8");
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(prompt)?.[1];
  const name = /^name:\s*(.+)$/m.exec(frontmatter ?? "")?.[1]?.trim();
  const description = /^description:\s*(.+)$/m.exec(frontmatter ?? "")?.[1]?.trim();
  if (!name || !description || Buffer.byteLength(prompt, "utf8") > MAX_PROMPT_BYTES) return null;
  return { slug: sourcePath.replace(/\.md$/, "").replaceAll(sep, "/"), name, description, division: segments[0] ?? "specialized", sourcePath };
}
