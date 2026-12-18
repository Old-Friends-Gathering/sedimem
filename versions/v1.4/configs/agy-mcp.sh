#!/usr/bin/env bash
# Antigravity CLI（agy / Gemini）接入 memo MCP server（stdio）。
#
# 用法：
#   bash configs/agy-mcp.sh            # 注册（经仓库根入口脚本，跟随 versions/CURRENT）
#   bash configs/agy-mcp.sh --remove   # 移除
#   bash configs/agy-mcp.sh --help     # 本说明
# 只认上面三个参数，且一次只给一个；参数多于一个或未知参数一律打印用法、退出 2、
# 不调用任何 agy mcp add / agy mcp remove（fail-closed，防止拼错或多带的参数
# 落到默认分支真的去注册 / 去移除）。
#
# 需要：agy CLI（`agy mcp add --help` 可用，命令形态取自 agy 1.5.23）+ Node ≥ 22.15
# （与 package.json 的 engines 一致）。
# agy 的两条参数规则：`mcp add` 的选项必须放在 <name> 之前；命令以 - 开头时用 `--` 分隔。
# Node 默认取 PATH 里的 node，也可显式指定：MEMO_NODE=/abs/path/to/node bash configs/agy-mcp.sh
# 注册时会用 --env 把 MEMO_HOME 与 MEMO_NODE 一并交给 agy（宿主拉起 server 时会重新找 node；
# PATH 里没有 node 的宿主靠 MEMO_NODE 起得来）。--remove 不依赖 node 与入口脚本，
# 直接 agy mcp remove memo。
#
# 核实状态：registered——命令形态经 `agy mcp add --help` 核对（agy 1.5.23）并带桩实跑，随后在
# agy 1.5.25（macOS，print 模式）真实注册并连通，工具调用 / 挂车捕获 / 收官捕获端到端实测
# （2026-12-14 起本机常驻注册，agy 1.5.30 → 1.6.0）。自动捕获要用 LLM 模式时，注册命令里再加
# --env MEMO_LLM_PROVIDER=… --env MEMO_LLM_BASE_URL=… --env MEMO_LLM_MODEL=…（v1.4.7）。注册后请先跑
# `bash configs/verify-mcp-clients.sh` 体检（或手工 `agy mcp list`）确认。
set -euo pipefail

usage() {
  cat <<'EOF'
用法：bash configs/agy-mcp.sh [--remove | --help]
  （无参数）  注册（agy mcp add --env MEMO_HOME=… --env MEMO_NODE=… memo -- /bin/sh <repo>/scripts/sedimem-run.sh mcp）
  --remove   移除（agy mcp remove memo）
  --help     本说明
只认这三个参数（一次只给一个）；参数多于一个或未知参数一律打印用法、退出 2、不注册。
EOF
}

# 参数个数 > 1 一律 fail-closed（B13）：`'' --remove` 这类多余参数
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
    agy mcp remove memo
    echo
    echo "已移除；可用 agy mcp list 确认。"
    ;;
  '')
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
    agy mcp add --env "MEMO_HOME=$HOME/.memo" --env "MEMO_NODE=${NODE}" memo -- /bin/sh "${RUNNER}" mcp
    echo
    echo "验证：agy mcp list   （应看到 memo）"
    ;;
  *)
    usage
    exit 2
    ;;
esac
