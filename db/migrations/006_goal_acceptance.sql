ALTER TABLE goals ADD COLUMN IF NOT EXISTS acceptance_criteria JSONB NOT NULL DEFAULT '[]';
UPDATE goals SET acceptance_criteria = '["직원은 주기적 heartbeat로 실제 LLM 업무를 수행한다", "각 업무는 산출물·검증 근거·다음 행동을 구조적으로 남긴다", "장기기억은 Wiki 승인 흐름을 거쳐 재사용된다", "목표 완료는 모든 연결 Issue의 검증 가능한 완료로만 인정된다"]'::jsonb WHERE id = '00000000-0000-4000-8000-000000000201' AND acceptance_criteria = '[]'::jsonb;
