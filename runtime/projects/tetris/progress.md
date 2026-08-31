Original prompt: 테트리스 구현 완료를 자동으로 역할 나눠서 회의까지 진행하면서 사용자에게 명확하게 보여줄 수 있는 수준으로 개발해.

## 현재 상태

- 게임 기획과 구현은 R2Studio Issue로 분리한다.
- 이 workspace는 로컬 OAuth의 명시적 workspace-write 실험 범위다.
- 외부 배포와 네트워크 사용은 허용하지 않는다.

## 다음 작업

- 단일 Canvas 테트리스의 시작 화면, 조작, 줄 제거, 점수, 종료와 재시작을 구현한다.
- `window.render_game_to_text`와 `window.advanceTime(ms)`를 제공한다.
- Playwright로 시작·이동·회전·낙하·줄 제거·재시작 흐름을 검증한다.

## 구현 기록

- `index.html`, `style.css`, `game.js`에 단일 Canvas 테트리스 플레이어블을 구현했다.
- 자동 Worker의 하위 Codex는 상위 데스크톱 read-only sandbox에 막혀 파일을 생성하지 못했다. 실제 산출물은 같은 계약·workspace 범위에서 운영자가 적용했다.
