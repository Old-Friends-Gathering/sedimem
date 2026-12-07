#!/usr/bin/env bash
# Claude Code 接入 memo MCP server（stdio，换行分隔 JSON-RPC）。
#
# 用法（三种模式都经仓库根入口脚本注册，server 命令为 /bin/sh <repo>/scripts/sedimem-run.sh mcp，
#       跟随 versions/CURRENT——写死版本目录的注册在发新版后仍跑冻结代码）：
#   bash configs/claude-mcp.sh            # 注册（user 域，所有项目可用）
#   bash configs/claude-mcp.sh --local    # 仅注册到当前项目
#   bash configs/claude-mcp.sh --remove   # 移除
#
# 需要：claude CLI + Node ≥ 22。Node 默认取 PATH 里的 node，
# 也可显式指定：MEMO_NODE=/abs/path/to/node bash configs/claude-mcp.sh
# 注册时会用 --env 把 MEMO_HOME 与 MEMO_NODE 一并交给 claude（宿主拉起 server 时
# 会重新找 node；PATH 里没有 node 的宿主靠 MEMO_NODE 起得来）。
#
# 核实状态：三种模式已带桩实跑通过（桩记录参数，未真注册）；注册后请跑
# `claude mcp list` 或 `bash configs/verify-mcp-clients.sh` 确认。
#
# 需要在本机开启 LLM 时，注册时追加环境变量（仓库默认 provider=none，默认不出站，
# 不要改仓库里的 config/policy.json）：
#   claude mcp add --scope user memo \
#     -e MEMO_LLM_PROVIDER=openai-compatible -e MEMO_LLM_BASE_URL=… -e MEMO_LLM_MODEL=… \
#     -e MEMO_HOME="$HOME/.memo" -- /bin/sh /ABS/PATH/sedimem/scripts/sedimem-run.sh mcp
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"      # versions/vX.Y
RUNNER="$ROOT/../../scripts/sedimem-run.sh"   # 仓库根 scripts/ 入口（跟随 versions/CURRENT）
NODE="${MEMO_NODE:-$(command -v node || true)}"

if [ -z "${NODE}" ] || [ ! -x "${NODE}" ]; then
  echo "找不到可执行的 node（需 ≥22）。可用 MEMO_NODE=/abs/path/to/node 显式指定。" >&2
  exit 1
fi
if [ ! -f "${RUNNER}" ]; then
  echo "找不到入口脚本 ${RUNNER}（应随仓库根 scripts/ 一起检出）。" >&2
  exit 1
fi
# 规范化成干净绝对路径（注册出来的配置里不出现 /../）
RUNNER="$(cd "$(dirname "${RUNNER}")" && pwd)/$(basename "${RUNNER}")"

echo "node   = ${NODE}"
echo "server = /bin/sh ${RUNNER} mcp   # 按 versions/CURRENT 解析当前版本"

case "${1:-}" in
  --remove)
    claude mcp remove memo
    echo
    echo "已移除；可用 claude mcp list 确认。"
    ;;
  --local)
    claude mcp add --scope local memo --env "MEMO_HOME=$HOME/.memo" --env "MEMO_NODE=${NODE}" -- /bin/sh "${RUNNER}" mcp
    echo
    echo "验证：claude mcp list   （应看到 memo ... ✔ Connected）"
    ;;
  *)
    claude mcp add --scope user memo --env "MEMO_HOME=$HOME/.memo" --env "MEMO_NODE=${NODE}" -- /bin/sh "${RUNNER}" mcp
    echo
    echo "验证：claude mcp list   （应看到 memo ... ✔ Connected）"
    ;;
esac
