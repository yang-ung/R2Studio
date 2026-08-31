import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const libraryRoot = join(process.cwd(), "third_party", "agency-agents");
const MAX_PROMPT_BYTES = 50_000;

const divisionCatalog: Record<string, { label: string; capabilities: string[] }> = {
  academic: { label: "학술", capabilities: ["문헌 조사", "연구 설계", "학술 글쓰기"] },
  design: { label: "디자인", capabilities: ["사용자 경험 설계", "디자인 시스템", "화면·프로토타입 검토"] },
  engineering: { label: "엔지니어링", capabilities: ["소프트웨어 구현", "코드 품질 검토", "테스트·성능 개선"] },
  finance: { label: "재무", capabilities: ["재무 분석", "예산·지표 관리", "리스크 검토"] },
  "game-development": { label: "게임 개발", capabilities: ["게임 기획·구현", "게임 밸런싱", "플레이 테스트"] },
  gis: { label: "공간 정보", capabilities: ["공간 데이터 분석", "지도·시각화", "GIS 워크플로"] },
  healthcare: { label: "헬스케어", capabilities: ["의료 도메인 분석", "임상 워크플로", "규정 고려"] },
  marketing: { label: "마케팅", capabilities: ["시장·고객 분석", "캠페인 기획", "성과 측정"] },
  "paid-media": { label: "유료 매체", capabilities: ["광고 캠페인 설계", "매체 최적화", "성과 분석"] },
  product: { label: "프로덕트", capabilities: ["제품 전략", "요구사항 정의", "사용자 가치 검증"] },
  "project-management": { label: "프로젝트 관리", capabilities: ["일정·범위 관리", "의존성 조율", "리스크·상태 보고"] },
  research: { label: "리서치", capabilities: ["정성·정량 조사", "인사이트 도출", "근거 기반 보고"] },
  sales: { label: "세일즈", capabilities: ["고객 발굴", "영업 전략", "파이프라인 관리"] },
  security: { label: "보안", capabilities: ["보안 점검", "위협 모델링", "취약점 대응"] },
  "spatial-computing": { label: "공간 컴퓨팅", capabilities: ["XR 경험 설계", "공간 인터랙션", "3D 워크플로"] },
  specialized: { label: "전문 직무", capabilities: ["전문 도메인 분석", "업무 절차 설계", "검토 가능한 산출물 작성"] },
  support: { label: "고객 지원", capabilities: ["고객 문제 해결", "지원 프로세스", "지식 문서화"] },
  testing: { label: "테스트", capabilities: ["테스트 설계", "품질 검증", "결함 분석"] }
};

export interface AgencyAgentTemplate {
  slug: string;
  name: string;
  description: string;
  division: string;
  divisionLabel: string;
  koreanDescription: string;
  capabilities: string[];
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
  const division = segments[0] ?? "specialized";
  const profile = divisionCatalog[division] ?? { label: "전문 직무", capabilities: ["전문 도메인 분석", "업무 절차 설계", "검토 가능한 산출물 작성"] };
  return {
    slug: sourcePath.replace(/\.md$/, "").replaceAll(sep, "/"),
    name,
    description,
    division,
    divisionLabel: profile.label,
    koreanDescription: `${profile.label} 분야의 ${name} 역할입니다. ${profile.capabilities.join("·")} 관점에서 업무를 수행하고, 검토 가능한 결과를 정리합니다.`,
    // 응답 redaction은 순환 참조 방지를 위해 객체 identity를 추적하므로, 카탈로그 상수 배열을 공유하지 않는다.
    capabilities: [...profile.capabilities],
    sourcePath
  };
}
