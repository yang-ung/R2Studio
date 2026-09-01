#!/bin/sh
set -eu

# LaunchAgent는 macOS Documents 보호 범위에 접근하지 못할 수 있으므로, 사용자의
# 로그인 Terminal 세션에서만 host OAuth bridge를 실행한다. credential은 CLI 인수로
# 넘기지 않고 local-only 환경 파일에서 읽는다.
BRIDGE_ENV_FILE="${R2STUDIO_BRIDGE_ENV_FILE:-$HOME/.config/r2studio/planner-bridge.env}"

if [ ! -r "$BRIDGE_ENV_FILE" ]; then
  echo "R2Studio Codex bridge 환경 파일을 읽을 수 없습니다: $BRIDGE_ENV_FILE" >&2
  exit 1
fi

set -a
. "$BRIDGE_ENV_FILE"
set +a

exec npm run codex-bridge
