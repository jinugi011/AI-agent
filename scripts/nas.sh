#!/usr/bin/env bash
# NAS 를 에이전트 전용 저장소로 사용: ① 매일 자동 백업 ② docs 폴더 문서 → RAG 자동 색인
#
#   nas.sh connect smb://<계정>@<NAS IP>/<공유폴더>   연결 + ai-agent 폴더 만들기 + 자동 실행 등록
#                                                       (비밀번호는 맥 키체인에서 읽음 — Finder 로 한 번 연결하며 '키체인에 저장')
#   nas.sh status        연결 · 마지막 백업 · 문서 색인 상태
#   nas.sh backup        지금 백업 (매일 04시 이후 첫 실행 때 자동)
#   nas.sh sync-docs     문서 폴더 지금 색인 (평소엔 백엔드가 30분마다)
#   nas.sh disconnect    자동 실행 해제 (NAS 파일은 그대로)
#
# NAS 의 폴더 구조 (<공유폴더>/ai-agent/)
#   docs/공통/       모든 프로젝트 검색에 쓰는 문서 (코딩 규칙 · 법령 등)
#   docs/gehs/       gEHS 프로젝트 문서          docs/gehs_mobile/  모바일 문서
#   backups/YYYY-MM-DD/   qdrant.snapshot · agent_state.tar.gz · attachments.tar.gz  (14일 보관)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="$ROOT/backend/data/agent_state"
ENV_FILE="$STATE/agent.env"
LABEL="com.localagent.nas"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$STATE/nas.log"
KEEP_DAYS=14
QDRANT="http://127.0.0.1:6333"
BACKEND="http://127.0.0.1:8010"

envget() { [ -n "${!1:-}" ] && { echo "${!1}"; return; }; [ -f "$ENV_FILE" ] && sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}$/\1/p" "$ENV_FILE" | tail -1; }
envset() {  # agent.env 의 KEY="값" 을 넣거나 바꾼다
  touch "$ENV_FILE"
  grep -v "^$1=" "$ENV_FILE" > "$ENV_FILE.tmp" || true
  echo "$1=\"$2\"" >> "$ENV_FILE.tmp"
  mv "$ENV_FILE.tmp" "$ENV_FILE"
}
log() { echo "[$(date '+%F %T')] $*" | tee -a "$LOG"; }

mounted_path() {  # smb://user@host/share → 마운트된 경로 (없으면 빈 값)
  local url="$1" host share
  host="$(echo "$url" | sed -E 's#smb://([^@/]*@)?([^/]+)/.*#\2#')"
  share="$(echo "$url" | sed -E 's#.*/##')"
  mount | grep -i "@$host/$share on \|//$host/$share on " | sed -E 's#.* on (.*) \(smbfs.*#\1#' | head -1
}

ensure_mount() {
  local url mp
  url="$(envget NAS_SMB_URL)"
  [ -n "$url" ] || { echo "NAS 가 연결 설정되지 않았습니다: nas.sh connect smb://계정@IP/공유폴더" >&2; return 1; }
  mp="$(mounted_path "$url")"
  if [ -z "$mp" ]; then
    osascript -e "mount volume \"$url\"" >/dev/null 2>&1 || true
    mp="$(mounted_path "$url")"
  fi
  [ -n "$mp" ] || { log "NAS 마운트 실패 ($url) — 키체인에 비밀번호가 저장돼 있는지, NAS 가 켜져 있는지 확인"; return 1; }
  echo "$mp"
}

backup() {
  local base dest snap today
  base="$(envget NAS_ROOT)"
  [ -d "$base" ] || base="$(ensure_mount)/ai-agent"
  today="$(date +%F)"
  dest="$base/backups/$today"
  mkdir -p "$dest"
  log "백업 시작 → $dest"
  # ① 벡터 DB 전체 스냅샷 (Qdrant 가 만들고 → 내려받고 → Qdrant 쪽 사본은 지움)
  snap="$(curl -sf -m 600 -X POST "$QDRANT/snapshots" | python3 -c 'import sys,json;print(json.load(sys.stdin)["result"]["name"])' || true)"
  if [ -n "$snap" ]; then
    curl -sf -m 1800 "$QDRANT/snapshots/$snap" -o "$dest/qdrant.snapshot.part" && mv "$dest/qdrant.snapshot.part" "$dest/qdrant.snapshot"
    curl -sf -m 60 -X DELETE "$QDRANT/snapshots/$snap" >/dev/null || true
  else
    log "Qdrant 스냅샷 실패 (Qdrant 꺼짐?) — 나머지만 백업"
  fi
  # ② 설정 · 토큰 · 선호/교훈 기록 · 작업 기록 (로그 · 인증서 캐시 제외)
  tar -czf "$dest/agent_state.tar.gz.part" -C "$STATE/.." --exclude='*.log' --exclude='*.log.*' --exclude='caddy' agent_state \
    && mv "$dest/agent_state.tar.gz.part" "$dest/agent_state.tar.gz"
  # ③ 첨부 문서 분석 결과 · 스타일 샘플
  tar -czf "$dest/attachments.tar.gz.part" -C "$ROOT/backend/data" attachments style_samples 2>/dev/null \
    && mv "$dest/attachments.tar.gz.part" "$dest/attachments.tar.gz"
  # 오래된 백업 정리
  ls -1d "$base/backups"/20??-??-?? 2>/dev/null | sort | awk -v k="$KEEP_DAYS" '{a[NR]=$0} END{for(i=1;i<=NR-k;i++)print a[i]}' | while read -r d; do rm -rf "$d"; log "오래된 백업 삭제: $(basename "$d")"; done
  echo "$today" > "$STATE/nas_last_backup"
  log "백업 완료: $(du -sh "$dest" | cut -f1)"
}

cmd="${1:-status}"
case "$cmd" in
  connect)
    URL="${2:?예: nas.sh connect smb://agent@192.168.0.29/공유폴더}"
    envset NAS_SMB_URL "$URL"
    MP="$(ensure_mount)"
    BASE="$MP/ai-agent"
    mkdir -p "$BASE/docs/공통" "$BASE/docs/gehs" "$BASE/docs/gehs_mobile" "$BASE/backups"
    [ -f "$BASE/README.txt" ] || cat > "$BASE/README.txt" <<'EOF'
AI 에이전트(Yang Coding) 전용 폴더입니다.

docs/공통/        모든 프로젝트에서 참고할 문서 (코딩 규칙, 법령, 사내 규정 …)
docs/gehs/        gEHS 프로젝트 문서 (화면 설계서, 요구사항 …)
docs/gehs_mobile/ gEHS 모바일 문서
  → PDF · Word(docx) · Excel(xlsx) · PowerPoint(pptx) · 텍스트/MD · 이미지를 넣으면 30분 안에 자동으로 색인됩니다.
    새 프로젝트는 docs/ 아래에 프로젝트 이름으로 폴더를 만들면 됩니다. 지우면 색인에서도 빠집니다.

backups/          매일 자동 백업 (벡터 DB · 설정 · 선호/교훈 · 첨부) — 14일 보관. 직접 지우지 마세요.
EOF
    envset NAS_ROOT "$BASE"
    envset NAS_DOCS_DIR "$BASE/docs"
    cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$ROOT/scripts/nas.sh</string><string>tick</string></array>
  <key>StartInterval</key><integer>1800</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict></plist>
EOF
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
    launchctl kickstart -k "gui/$(id -u)/com.localagent.backend" 2>/dev/null || true  # NAS_DOCS_DIR 적용
    echo "연결됨: $BASE"
    echo "  문서: $BASE/docs  ·  백업: $BASE/backups (매일 04시 이후, ${KEEP_DAYS}일 보관)"
    ;;
  tick)  # 30분마다: 마운트 유지 + 하루 한 번 백업
    ensure_mount >/dev/null || exit 0
    if [ "$(date +%H)" -ge 4 ] && [ "$(cat "$STATE/nas_last_backup" 2>/dev/null)" != "$(date +%F)" ]; then
      backup || log "백업 실패"
    fi
    ;;
  backup)
    [ -d "$(envget NAS_ROOT)" ] || ensure_mount >/dev/null
    backup
    ;;
  sync-docs)
    ensure_mount >/dev/null
    curl -s -m 3600 -X POST "$BACKEND/api/nas/docs/sync"; echo
    ;;
  status)
    URL="$(envget NAS_SMB_URL)"
    [ -n "$URL" ] || { echo "NAS: 연결 설정 안 됨 (nas.sh connect smb://계정@IP/공유폴더)"; exit 0; }
    MP="$(mounted_path "$URL")"
    echo "NAS: $URL · $([ -n "$MP" ] && echo "마운트됨 ($MP)" || echo "마운트 안 됨")"
    echo "자동 실행: $(launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 && echo 켜짐 || echo 꺼짐)"
    echo "마지막 백업: $(cat "$STATE/nas_last_backup" 2>/dev/null || echo 없음)"
    BASE="$(envget NAS_ROOT)"
    [ -d "$BASE/backups" ] && ls -1 "$BASE/backups" | tail -3 | sed 's/^/  /'
    echo "문서 색인: $(curl -s -m 5 "$BACKEND/api/nas/docs" || echo '백엔드 응답 없음')"
    ;;
  disconnect)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "자동 실행 해제 (NAS 의 ai-agent 폴더와 백업은 그대로)"
    ;;
  *) sed -n 2,15p "$0"; exit 1 ;;
esac
