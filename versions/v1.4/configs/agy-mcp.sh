#!/usr/bin/env bash
# Antigravity CLI（agy / Gemini）接入 memo MCP server（stdio）。
#
# 用法：
#   bash configs/agy-mcp.sh            # 注册
#   bash configs/agy-mcp.sh --remove   # 移除
#
# 需要：agy CLI（`agy mcp add --help` 可用，命令形态取自 agy 1.5.23）+ Node ≥ 22。
# agy 的两条参数规则：`mcp add` 的选项必须放在 <name> 之前；命令以 - 开头时用 `--` 分隔。
# Node 默认取 PATH 里的 node，也可显式指定：MEMO_NODE=/abs/path/to/node bash configs/agy-mcp.sh
#
# 命令形态经 `agy mcp add --help` 核对，但本机尚未实际注册过——注册后请先跑
# `bash configs/verify-mcp-clients.sh` 体检（或手工 `agy mcp list`）确认。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"      # versions/vX.Y
NODE="${MEMO_NODE:-$(command -v node || true)}"
SERVER="$ROOT/src/mcp/server.js"

if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  echo "找不到可执行的 node（需 ≥22）。可用 MEMO_NODE=/abs/path/to/node 显式指定。" >&2
  exit 1
fi

echo "node   = $NODE"
echo "server = $SERVER"

case "${1:-}" in
  --remove) agy mcp remove memo ;;
  *)        agy mcp add --env "MEMO_HOME=$HOME/.memo" memo -- "$NODE" "$SERVER" ;;
esac

echo
echo "验证：agy mcp list   （应看到 memo）"
