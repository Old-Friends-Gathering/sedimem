#!/usr/bin/env bash
# Claude Code 接入 memo MCP server（stdio，换行分隔 JSON-RPC）。
#
# 用法（注册都经仓库根入口脚本，server 命令为 /bin/sh <repo>/scripts/sedimem-run.sh mcp，
#       跟随 versions/CURRENT——写死版本目录的注册在发新版后仍跑冻结代码）：
#   bash configs/claude-mcp.sh            # 注册（user 域，所有项目可用）
#   bash configs/claude-mcp.sh --local    # 仅注册到当前项目
#   bash configs/claude-mcp.sh --remove   # 移除
#   bash configs/claude-mcp.sh --help     # 本说明
# 只认上面四个参数，且一次只给一个；参数多于一个或未知参数一律打印用法、退出 2、
# 不调用任何 claude mcp add / claude mcp remove（fail-closed，防止拼错或多带的参数
# 落到默认分支真的去注册 / 去移除）。
#
# 需要：claude CLI + Node ≥ 22.15（与 package.json 的 engines 一致）。Node 默认取 PATH 里的 node，
# 也可显式指定：MEMO_NODE=/abs/path/to/node bash configs/claude-mcp.sh
# 注册时会用 --env 把 MEMO_HOME 与 MEMO_NODE 一并交给 claude（宿主拉起 server 时
# 会重新找 node；PATH 里没有 node 的宿主靠 MEMO_NODE 起得来）。--remove 不依赖
# node 与入口脚本，直接 claude mcp remove memo。
#
# 核实状态：三种模式已带桩实跑通过（桩记录参数，未真注册）；注册后请跑
# `claude mcp list` 或 `bash configs/verify-mcp-clients.sh` 确认。
#
# 需要在本机开启 LLM 时，注册时追加环境变量（仓库默认 provider=none，默认不出站，
# 不要改仓库里的 config/policy.json）。等价手打示例（与脚本注册等价，多传三个 MEMO_LLM_*）：
#   claude mcp add --scope user memo \
#     -e MEMO_LLM_PROVIDER=openai-compatible -e MEMO_LLM_BASE_URL=… -e MEMO_LLM_MODEL=… \
#     -e MEMO_HOME="$HOME/.memo" -e MEMO_NODE="$(command -v node)" \
#     -- /bin/sh /ABS/PATH/sedimem/scripts/sedimem-run.sh mcp
set -euo pipefail

usage() {
  cat <<'EOF'
用法：bash configs/claude-mcp.sh [--local | --remove | --help]
  （无参数）  注册到 user 域（所有项目可用）
  --local    仅注册到当前项目
  --remove   移除（claude mcp remove memo）
  --help     本说明
只认这四个参数（一次只给一个）；参数多于一个或未知参数一律打印用法、退出 2、不注册。
EOF
}

# 参数个数 > 1 一律 fail-closed（B13）：`--local --remove`、`'' --remove` 这类多余参数
# 不允许落到下面 case 的第一个参数分支真的去注册 / 移除。
if [ "$#" -gt 1 ]; then
  usage
  exit 2
fi

case "${1:-}" in
  --help)
    usage
    exit 0 ;;
  --remove)
    # 移除不需要 node 与入口脚本在场——直接删注册项
    claude mcp remove memo
    echo
    echo "已移除；可用 claude mcp list 确认。"
    ;;
  --local|'')
    ROOT="$(cd "$(dirname "$0")/.." && pwd)"      # versions/vX.Y
    RUNNER="$ROOT/../../scripts/sedimem-run.sh"   # 仓库根 scripts/ 入口（跟随 versions/CURRENT）
    NODE="${MEMO_NODE:-$(command -v node || true)}"
    if [ -z "${NODE}" ] || [ ! -x "${NODE}" ]; then
      echo "找不到可执行的 node（需 ≥22.15）。可用 MEMO_NODE=/abs/path/to/node 显式指定。" >&2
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
    if [ "${1:-}" = "--local" ]; then
      claude mcp add --scope local memo --env "MEMO_HOME=$HOME/.memo" --env "MEMO_NODE=${NODE}" -- /bin/sh "${RUNNER}" mcp
    else
      claude mcp add --scope user memo --env "MEMO_HOME=$HOME/.memo" --env "MEMO_NODE=${NODE}" -- /bin/sh "${RUNNER}" mcp
    fi
    echo
    echo "验证：claude mcp list   （应看到 memo ... ✔ Connected）"
    ;;
  *)
    usage
    exit 2
    ;;
esac
