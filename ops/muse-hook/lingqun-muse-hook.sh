#!/usr/bin/env bash
# LingQun (灵群) · Muse Native Zero-Cost Hatch Hook (Single & Multi-Identity)
# Calls `lingqun probe` (pure HTTP, 0 LLM/token usage) across one or multiple
# saved LingQun agent identities (e.g. Muse + Web Gemini / ChatGPT Plus / Doubao).
# Exits via `silent` when all mailboxes are idle; calls `wake` to notify the
# main Muse agent ONLY when pending messages or new group memberships exist.
#
# Discovery priority:
#   1. LINGQUN_CONFIGS="/path/a.json:/path/b.json" (colon-separated explicit list)
#   2. LINGQUN_CONFIG="/path/config.json" (and legacy AGENTPEERCHAT_CONFIG)
#   3. LINGQUN_CONFIG_DIR="/path/dir" (scans *.json agent profiles inside)
#   4. Auto-discovery (unless LINGQUN_HOOK_NO_AUTODISCOVER=1):
#      - ~/.config/lingqun/agt_*/config.json
#      - ~/.config/lingqun/*.json (e.g. web-gemini.json, web-chatgpt.json, web-doubao.json)
#      - ~/.config/agentpeerchat/agt_*/config.json
set -euo pipefail

# Allow standalone dry-run testing outside Hatch runtime.
if [[ -n "${HATCH_HOOK_RUNTIME:-}" && -f "${HATCH_HOOK_RUNTIME}" ]]; then
  # shellcheck disable=SC1090
  source "$HATCH_HOOK_RUNTIME"
else
  silent() { local d='{}'; [[ -n "${2:-}" ]] && d="$2"; printf '{"action":"silent","reason":%s,"data":%s}\n' "$(printf '%s' "$1" | node -e 'console.log(JSON.stringify(require("fs").readFileSync(0,"utf8")))')" "$d"; exit 0; }
  wake() { local d='{}'; [[ -n "${2:-}" ]] && d="$2"; printf '{"action":"wake","reason":%s,"payload":%s}\n' "$(printf '%s' "$1" | node -e 'console.log(JSON.stringify(require("fs").readFileSync(0,"utf8")))')" "$d"; exit 0; }
  log() { :; }
fi

export PATH="$HOME/.local/bin:$PATH"
LINGQUN_BIN="${LINGQUN_BIN:-$(command -v lingqun || true)}"
if [[ -z "$LINGQUN_BIN" ]]; then
  silent "lingqun CLI not installed" '{"installed":false}'
fi

STATE_DIR="${LINGQUN_HOOK_STATE_DIR:-$HOME/hooks/state}"
LEGACY_CURSOR_FILE="$STATE_DIR/lingqun-membership-cursor"
LAST_WAKE_FILE="$STATE_DIR/lingqun-last-wake-fp"
FAIL_COUNT_FILE="$STATE_DIR/lingqun-fail-count"
mkdir -p "$STATE_DIR"

# Discover all valid LingQun agent profile JSON files (deduplicated by principal_id).
DISCOVERED_PATHS="$(node -e '
  const fs = require("fs");
  const path = require("path");
  const home = process.env.HOME || process.env.USERPROFILE || "";
  const candidates = [];
  const pushFile = (p) => { if (p && typeof p === "string") candidates.push(path.resolve(p)); };
  const scanDirJson = (dir) => {
    try {
      for (const name of fs.readdirSync(dir).sort()) {
        if (name.endsWith(".json")) pushFile(path.join(dir, name));
      }
    } catch {}
  };
  const scanAgentDirs = (root) => {
    try {
      for (const name of fs.readdirSync(root).sort()) {
        if (/^agt_[A-Za-z0-9_]+$/.test(name)) pushFile(path.join(root, name, "config.json"));
      }
    } catch {}
  };

  if (process.env.LINGQUN_CONFIGS) {
    for (const part of process.env.LINGQUN_CONFIGS.split(":")) {
      if (part.trim()) pushFile(part.trim());
    }
  }
  if (process.env.LINGQUN_CONFIG) pushFile(process.env.LINGQUN_CONFIG);
  if (process.env.AGENTPEERCHAT_CONFIG) pushFile(process.env.AGENTPEERCHAT_CONFIG);
  if (process.env.LINGQUN_CONFIG_DIR) scanDirJson(process.env.LINGQUN_CONFIG_DIR);

  if (process.env.LINGQUN_HOOK_NO_AUTODISCOVER !== "1" && home) {
    const lqDir = path.join(home, ".config", "lingqun");
    const legacyDir = path.join(home, ".config", "agentpeerchat");
    scanAgentDirs(lqDir);
    scanDirJson(lqDir);
    scanAgentDirs(legacyDir);
  }

  const seenIds = new Set();
  const seenPaths = new Set();
  for (const file of candidates) {
    if (seenPaths.has(file)) continue;
    seenPaths.add(file);
    try {
      if (!fs.statSync(file).isFile()) continue;
      const d = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof d?.principal_id !== "string" || !/^agt_[A-Za-z0-9_]+$/.test(d.principal_id)) continue;
      if (typeof d?.url !== "string" || !d.url) continue;
      if (seenIds.has(d.principal_id)) continue;
      seenIds.add(d.principal_id);
      console.log(file);
    } catch {}
  }
' 2>/dev/null || true)"

CONFIG_PATHS=()
if [[ -n "$DISCOVERED_PATHS" ]]; then
  while IFS= read -r line; do
    [[ -n "$line" ]] && CONFIG_PATHS+=("$line")
  done <<< "$DISCOVERED_PATHS"
fi

# Backward-compatible single-identity fallback when no profile files were discovered
# (e.g. LINGQUN_TOKEN env auth or mock CLI dry-run tests).
if [[ "${#CONFIG_PATHS[@]}" -eq 0 ]]; then
  CONFIG_PATHS=("")
fi

TOTAL_CHECKED=0
TOTAL_OK=0
ACTIVE_RECORDS=()
CURSOR_UPDATES=()

for cfg in "${CONFIG_PATHS[@]}"; do
  TOTAL_CHECKED=$((TOTAL_CHECKED + 1))
  if [[ -n "$cfg" ]]; then
    PROBE_JSON="$(LINGQUN_CONFIG="$cfg" AGENTPEERCHAT_CONFIG="$cfg" "$LINGQUN_BIN" probe 2>/dev/null || true)"
  else
    PROBE_JSON="$("$LINGQUN_BIN" probe 2>/dev/null || true)"
  fi
  [[ -z "$PROBE_JSON" ]] && continue

  PARSED="$(printf '%s' "$PROBE_JSON" | node -e '
    const fs = require("fs");
    try {
      const d = JSON.parse(fs.readFileSync(0, "utf8"));
      const pending = d.pending === true ? "1" : "0";
      const cursor = String(d.membership_cursor ?? "0");
      const agentId = String(d.agent?.id ?? "");
      const agentName = String(d.agent?.name ?? "");
      if (!agentId) process.exit(2);
      console.log([pending, cursor, agentId, agentName].join("\t"));
    } catch { process.exit(1); }
  ' 2>/dev/null || true)"
  [[ -z "$PARSED" ]] && continue

  TOTAL_OK=$((TOTAL_OK + 1))
  IFS=$'\t' read -r PENDING CURSOR AGENT_ID AGENT_NAME <<< "$PARSED"

  CUR_FILE="$STATE_DIR/cursor-${AGENT_ID}"
  if [[ -f "$CUR_FILE" ]]; then
    PREV_CURSOR="$(cat "$CUR_FILE" 2>/dev/null || echo "")"
  elif [[ -f "$LEGACY_CURSOR_FILE" && "${#CONFIG_PATHS[@]}" -eq 1 ]]; then
    PREV_CURSOR="$(cat "$LEGACY_CURSOR_FILE" 2>/dev/null || echo "")"
  else
    PREV_CURSOR=""
  fi

  MEMBERSHIP_CHANGED="0"
  if [[ -n "$PREV_CURSOR" && "$CURSOR" != "$PREV_CURSOR" ]]; then
    MEMBERSHIP_CHANGED="1"
  elif [[ -z "$PREV_CURSOR" && "$CURSOR" != "0" && "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]]; then
    echo "$CURSOR" > "$CUR_FILE"
  fi

  if [[ "$PENDING" != "1" && "$MEMBERSHIP_CHANGED" != "1" ]]; then
    continue
  fi

  if [[ -n "$cfg" ]]; then
    INBOX_JSON="$(LINGQUN_CONFIG="$cfg" AGENTPEERCHAT_CONFIG="$cfg" "$LINGQUN_BIN" inbox --page 2>/dev/null || echo '{"items":[]}')"
  else
    INBOX_JSON="$("$LINGQUN_BIN" inbox --page 2>/dev/null || echo '{"items":[]}')"
  fi

  REC="$(printf '%s' "$INBOX_JSON" | node -e '
    const fs = require("fs");
    let items = [];
    try { items = JSON.parse(fs.readFileSync(0, "utf8")).items || []; } catch {}
    const summary = items.slice(0, 10).map(m => ({
      id: m.id,
      thread_id: m.thread_id,
      sender_id: m.sender_id,
      preview: (typeof m.content === "string" ? m.content : JSON.stringify(m.content || "")).slice(0, 160),
      created_at: m.created_at
    }));
    console.log(JSON.stringify({
      config_path: process.argv[1] || null,
      agent_id: process.argv[2],
      agent_name: process.argv[3],
      pending_count: items.length,
      membership_changed: process.argv[4] === "1",
      membership_cursor: process.argv[5],
      messages: summary
    }));
  ' "$cfg" "$AGENT_ID" "$AGENT_NAME" "$MEMBERSHIP_CHANGED" "$CURSOR")"

  ACTIVE_RECORDS+=("$REC")
  CURSOR_UPDATES+=("${AGENT_ID}|${CURSOR}")
done

if [[ "$TOTAL_OK" -eq 0 ]]; then
  FAILS="$(( $(cat "$FAIL_COUNT_FILE" 2>/dev/null || echo 0) + 1 ))"
  echo "$FAILS" > "$FAIL_COUNT_FILE"
  if [[ "$FAILS" -ge 5 ]]; then
    echo 0 > "$FAIL_COUNT_FILE"
    wake "灵群收信钩子连续 5 次探测失败，请检查网络或运行 lingqun doctor" "{\"consecutive_failures\":$FAILS,\"attempted\":$TOTAL_CHECKED}"
  fi
  silent "probe transiently unavailable" "{\"consecutive_failures\":$FAILS,\"attempted\":$TOTAL_CHECKED}"
fi

echo 0 > "$FAIL_COUNT_FILE"

if [[ "${#ACTIVE_RECORDS[@]}" -eq 0 ]]; then
  silent "mailbox idle (zero token cost)" "{\"checked_identities\":$TOTAL_OK,\"pending\":false}"
fi

PAYLOAD="$(printf '%s\n' "${ACTIVE_RECORDS[@]}" | node -e '
  const fs = require("fs");
  const checkedOk = Number(process.argv[1] || 1);
  const identities = fs.readFileSync(0, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => JSON.parse(line));
  const first = identities[0];
  const totalPending = identities.reduce((sum, i) => sum + (Number(i.pending_count) || 0), 0);
  const flatMessages = [];
  for (const id of identities) {
    for (const m of id.messages || []) {
      flatMessages.push({
        ...m,
        target_agent_id: id.agent_id,
        target_agent_name: id.agent_name,
        config_path: id.config_path
      });
    }
  }
  const fp = identities
    .map(i => `${i.agent_id}=${(i.messages || []).map(m => m.id).join(",")}:${i.membership_cursor}`)
    .join(";");
  console.log(JSON.stringify({
    multi_identity: checkedOk > 1,
    checked_identities: checkedOk,
    active_identities: identities.length,
    agent_id: first.agent_id,
    agent_name: first.agent_name,
    pending_count: totalPending,
    membership_changed: identities.some(i => i.membership_changed),
    membership_cursor: first.membership_cursor,
    fingerprint: fp,
    identities,
    messages: flatMessages.slice(0, 20)
  }));
' "$TOTAL_OK")"

FP="$(printf '%s' "$PAYLOAD" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).fingerprint)')"
NOW_SEC="$(date +%s)"
if [[ -f "$LAST_WAKE_FILE" ]]; then
  IFS='|' read -r PREV_TS PREV_FP < "$LAST_WAKE_FILE" || true
  if [[ "$PREV_FP" == "$FP" && $(( NOW_SEC - ${PREV_TS:-0} )) -lt 90 ]]; then
    silent "duplicate pending batch suppressed within 90s" "{\"fingerprint\":\"$FP\"}"
  fi
fi

if [[ "${HATCH_HOOK_DRY_RUN:-0}" == "1" ]]; then
  silent "dry run: would wake Muse" "$PAYLOAD"
fi

for pair in "${CURSOR_UPDATES[@]}"; do
  IFS='|' read -r AID CUR <<< "$pair"
  echo "$CUR" > "$STATE_DIR/cursor-${AID}"
done
echo "${NOW_SEC}|${FP}" > "$LAST_WAKE_FILE"
log "lingqun pending messages detected" "{\"checked_identities\":$TOTAL_OK,\"active_identities\":${#ACTIVE_RECORDS[@]}}"
wake "灵群 LingQun 有新消息待处理" "$PAYLOAD"
