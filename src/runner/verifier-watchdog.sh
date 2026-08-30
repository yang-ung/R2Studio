#!/bin/sh
# 샌드박스의 모든 프로세스는 UID 10002로 실행한다. Supervisor가 사라져도
# Docker 소켓 권한 없이 해당 UID의 전체 작업을 종료할 수 있도록 감시기를 둔다.
set -u

if [ "$#" -lt 3 ]; then
  echo "image-owned verifier watchdog arguments are invalid" >&2
  exit 64
fi

deadline_seconds="$1"
kill_grace_seconds="$2"
shift 2

case "$deadline_seconds" in
  ''|*[!0-9]*)
    echo "image-owned verifier watchdog deadline is invalid" >&2
    exit 64
    ;;
esac
case "$kill_grace_seconds" in
  ''|*[!0-9]*)
    echo "image-owned verifier watchdog kill grace is invalid" >&2
    exit 64
    ;;
esac

(
  # kill -1은 호출자와 PID 1을 제외한다. 별도 프로세스 그룹을 의도적으로 만든
  # 경우를 포함해 모든 verifier 자식이 같은 비권한 UID를 사용하도록 제한한다.
  trap '' TERM INT
  sleep "$deadline_seconds"
  kill -TERM -1 2>/dev/null || true
  sleep "$kill_grace_seconds"
  kill -KILL -1 2>/dev/null || true
) &
watchdog_pid="$!"

# Docker stop 뒤에는 Supervisor의 제한된 SIGKILL이 이어진다. 여기서 TERM을
# 무시해야 감시기의 TERM/KILL 순서가 모든 작업 자식 프로세스를 포괄한다.
trap ':' TERM INT

"$@" &
child_pid="$!"
wait "$child_pid"
child_exit="$?"

kill -KILL "$watchdog_pid" 2>/dev/null || true
wait "$watchdog_pid" 2>/dev/null || true
exit "$child_exit"
