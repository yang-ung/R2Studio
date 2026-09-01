const roleRules: ReadonlyArray<{ readonly terms: readonly string[]; readonly skills: readonly string[] }> = [
  { terms: ["design-ui-designer", "ui designer", "ui-designer", "interface designer", "웹 디자인", "ui 디자인"], skills: ["web-design-system", "web-visual-composition", "web-accessibility-foundations"] },
  { terms: ["design-ui-finish-gate-reviewer", "ui finish-gate reviewer", "ui finish gate", "design reviewer", "visual qa", "디자인 qa", "디자인 검토"], skills: ["web-visual-composition", "web-accessibility-foundations", "web-design-finish-gate"] },
  { terms: ["design-ux-architect", "ux architect", "ux researcher", "ux designer", "사용자 경험"], skills: ["web-design-system", "web-visual-composition", "web-accessibility-foundations"] },
  { terms: ["game-designer", "game designer", "게임 기획", "level-designer", "level designer", "economy-designer", "economy designer"], skills: ["game-core-loop", "game-balance-review", "game-playtest-evidence", "game-engine-decision"] },
  { terms: ["gameplay-developer", "gameplay developer", "game developer", "게임 개발", "builder"], skills: ["game-prototype-delivery", "engineering-spec-driven-delivery", "engineering-incremental-delivery", "engineering-debug-recovery", "game-engine-decision"] },
  { terms: ["technical-artist", "technical artist", "기술 아티스트"], skills: ["game-art-direction", "game-performance-budget", "game-engine-decision"] },
  { terms: ["game-audio-engineer", "game audio engineer", "오디오"], skills: ["game-playtest-evidence", "game-performance-budget"] },
  { terms: ["reviewer", "review", "qa", "test", "품질", "검증"], skills: ["engineering-review-gate", "engineering-browser-evidence", "game-playtest-evidence", "engineering-debug-recovery"] },
  { terms: ["대표", "전체총괄", "executive", "cto"], skills: ["engineering-spec-driven-delivery", "game-engine-decision", "engineering-review-gate"] }
];

/** 역할 명칭과 immutable prompt-template 식별자를 함께 사용해 고용 시 기본 Skill을 결정한다. */
export function curatedSkillSlugsForRole(...identityParts: readonly (string | null | undefined)[]): string[] {
  const identity = identityParts.filter((value): value is string => Boolean(value)).join(" ").toLocaleLowerCase("en-US");
  const selected = new Set<string>();
  for (const rule of roleRules) {
    if (rule.terms.some((term) => identity.includes(term.toLocaleLowerCase("en-US")))) {
      for (const skill of rule.skills) selected.add(skill);
    }
  }
  return [...selected];
}
