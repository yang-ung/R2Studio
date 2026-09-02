# R2Studio 문서

## 읽기 순서

### 처음 실행하는 운영자

1. [프로젝트 README](../README.md)
2. [프로젝트 개발 현황](PROJECT_STATUS.md)
3. [운영 가이드](OPERATIONS.md)
4. [보안 모델](SECURITY.md)

### 기능을 구현하는 개발자

1. [아키텍처](ARCHITECTURE.md)
2. [데이터 모델](DATA_MODEL.md)
3. [API](API.md)
4. [개발 가이드](DEVELOPMENT.md)
5. [프로젝트 개발 현황](PROJECT_STATUS.md)
6. [구현 로드맵](ROADMAP.md)
7. [개선 실행 계획](IMPROVEMENT_PLAN.md)

### Runtime 또는 자율 루프를 만드는 개발자

1. [루프 엔지니어링](LOOP_ENGINEERING.md)
2. [TaskContract v0.1](TASK_CONTRACT_V0.1.md)
3. [JSON Schema](../schemas/task-contract-v0.1.json)
4. [보안 모델](SECURITY.md)

## 문서 권위

- 현재 동작의 최종 권위는 실행 코드, migration, 자동 테스트다.
- API와 운영자가 따라야 하는 계약은 이 디렉터리의 문서다.
- 문서와 코드가 다르면 결함으로 처리하고 같은 Issue에서 수정한다.
- 향후 설계는 [로드맵](ROADMAP.md)에 `미구현` 또는 `부분 구현`으로 표시한다.
- 외부 근거를 사용한 설계 결정은 원 출처 링크와 R2Studio 적용 판단을 함께 기록한다.
