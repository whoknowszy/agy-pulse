#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGINS_DIR="${HOME}/.gemini/config/plugins"
TARGET_DIR="${PLUGINS_DIR}/agy-pulse"

mkdir -p "${PLUGINS_DIR}"

if [ -L "${TARGET_DIR}" ]; then
  CURRENT_TARGET="$(readlink "${TARGET_DIR}")"
  if [ "${CURRENT_TARGET}" = "${SCRIPT_DIR}" ]; then
    echo "✅ AGY Pulse symlink already points to ${SCRIPT_DIR}"
  else
    ln -sfn "${SCRIPT_DIR}" "${TARGET_DIR}"
    echo "🔄 Updated AGY Pulse symlink: ${TARGET_DIR} -> ${SCRIPT_DIR}"
  fi
elif [ -e "${TARGET_DIR}" ]; then
  echo "❌ Error: ${TARGET_DIR} already exists and is not a symlink." >&2
  echo "   To avoid destroying existing data, please back up or remove it manually before re-running install.sh." >&2
  exit 1
else
  ln -s "${SCRIPT_DIR}" "${TARGET_DIR}"
  echo "✅ Linked AGY Pulse plugin: ${TARGET_DIR} -> ${SCRIPT_DIR}"
fi

if [ -f "${SCRIPT_DIR}/bin/agy-pulse.mjs" ]; then
  chmod +x "${SCRIPT_DIR}/bin/agy-pulse.mjs"
fi

echo ""
echo "📦 AGY Pulse installed at: ${TARGET_DIR}"
echo "   • Aux Pane: 打开 Antigravity 侧栏查看 AGY Pulse 实时监控面板"
echo "   • Plugin 管理: 在 Antigravity Customizations 中查看 agy-pulse (customization://agy-pulse)"
echo "   • 终端 CLI: node \"${TARGET_DIR}/bin/agy-pulse.mjs\" [--json|--today|--blocks|--session <id>]"
echo "   • 诊断技能: 在对话中直接要求「诊断当前会话上下文」或使用 context-doctor 技能"

if [ -n "${ANTIGRAVITY_LS_ADDRESS:-}" ] && command -v curl >/dev/null 2>&1 && command -v jq >/dev/null 2>&1; then
  echo ""
  echo "🔍 Verifying plugin discovery via Antigravity Language Server (${ANTIGRAVITY_LS_ADDRESS})..."
  TMP_OUT="$(curl -sS --max-time 3 -X POST \
    "http://${ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/GetAllPlugins" \
    -H "Content-Type: application/json" \
    -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN:-}" \
    -d '{}' 2>/dev/null || true)"

  if [ -n "${TMP_OUT}" ]; then
    MATCH="$(printf '%s' "${TMP_OUT}" | jq -r '[.plugins[]? | select(.name == "agy-pulse" or ((.path // "") | split("/") | last) == "agy-pulse") | {
      name,
      dir: ((.path // "") | split("/") | last),
      disabled: (.disabled // false),
      skills: [.skills[]?.name],
      hooks: (((.hooksJson // "") | length) > 0),
      sidecars: [.sidecars[]? | (.sidecarId // .name // empty)]
    }]' 2>/dev/null || true)"

    if [ -n "${MATCH}" ] && [ "${MATCH}" != "[]" ]; then
      echo "✅ Discovered by LanguageServer:"
      echo "${MATCH}"
    else
      echo "ℹ️  LanguageServer responded, but agy-pulse was not yet listed (Antigravity may reload it on the next turn)."
    fi
  else
    echo "ℹ️  Could not reach LanguageServer at ${ANTIGRAVITY_LS_ADDRESS} (skipped live verification)."
  fi
fi
