#!/usr/bin/env bash
# verify-mcp-clients.sh —— 多 CLI 接入自检（v1.4.4）。全程只读、幂等、可重复执行。
#
# 两步：
#   1) 协议自检（必做）：以临时 MEMO_HOME 直接驱动 src/mcp/server.js，送 initialize + tools/list，
#      断言核心 memory_* 工具在场；失败则整体 FAIL（exit 1）。
#   2) 逐客户端体检（信息性）：按 configs/clients.json 遍历各客户端，报告 安装/配置 状态；
#      --strict 时只要出现「已安装但未配置」就以 exit 1 结束（协议自检失败永远非零）。
#
# 配置事实源是 configs/clients.json（本脚本不硬编码客户端清单）。
# 官方三步验证（写→召回→作答）继续由 configs/verify-three-clients.sh 承担，两脚本互补。
#
# 用法：
#   bash configs/verify-mcp-clients.sh
#   bash configs/verify-mcp-clients.sh --strict
#
# 需要：Node ≥ 22（NODE 环境变量可显式指定）。客户端体检只执行各端自己的只读列表命令
# （如 `claude mcp list`），不注册、不修改任何客户端配置。
set -uo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"   # versions/vX.Y
SERVER="$HERE/src/mcp/server.js"
CLIENTS_JSON="$(cd "$(dirname "$0")" && pwd)/clients.json"
NODE=${NODE:-$(command -v node || true)}
[ -x "${NODE:-}" ] || { echo "找不到 node（需 ≥22）；可用 NODE=/abs/path/to/node 显式指定" >&2; exit 1; }
[ -f "$SERVER" ] || { echo "找不到 $SERVER（请在版本目录完整检出后运行）" >&2; exit 1; }
[ -f "$CLIENTS_JSON" ] || { echo "找不到 $CLIENTS_JSON" >&2; exit 1; }

# 默认用临时 MEMO_HOME：与 verify-three-clients.sh 同理——自检不得往真实记忆库写「验证用」数据。
if [ -z "${MEMO_HOME:-}" ]; then
  MEMO_HOME="$(mktemp -d "${TMPDIR:-/tmp}/memo-verify-clients-XXXXXX")"
  CLEANUP_HOME=1
fi
export MEMO_HOME
cleanup() { [ "${CLEANUP_HOME:-0}" = "1" ] && rm -rf "$MEMO_HOME"; }
trap cleanup EXIT

STRICT=0
[ "${1:-}" = "--strict" ] && STRICT=1

# 逐客户端体检要跑各端的列表命令；有 timeout（或 coreutils 的 gtimeout）就包一层防挂死，
# 没有就直接跑（列表命令都以 </dev/null 执行，误进交互界面时会立刻 EOF 退出而不是挂住）。
TIMEOUT_SECS=20
RUN=()
if command -v timeout >/dev/null 2>&1; then RUN=(timeout "$TIMEOUT_SECS");
elif command -v gtimeout >/dev/null 2>&1; then RUN=(gtimeout "$TIMEOUT_SECS"); fi

FAIL=0

# ── 1) 协议自检 ─────────────────────────────────────────────────────
echo "== 1) 协议自检：initialize + tools/list（server = src/mcp/server.js） =="
resp="$(printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"verify-mcp-clients","version":"1"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | "$NODE" "$SERVER" | tail -n 1)"
missing=""
for tool in memory_write memory_search memory_brief memory_session_checkpoint; do
  printf '%s' "$resp" | grep -q "$tool" || missing="$missing $tool"
done
if [ -n "$missing" ]; then
  echo "  [FAIL] tools/list 响应缺少:$missing"
  printf '%s\n' "$resp" | head -c 400; echo
  FAIL=1
else
  echo "  [PASS] memory_write / memory_search / memory_brief / memory_session_checkpoint 都在 tools/list"
fi

# ── 2) 逐客户端体检（信息性；数据全部来自 configs/clients.json） ──────
echo
echo "== 2) 逐客户端体检（按 configs/clients.json） =="

unconfigured=0
# node -e 内联解析（零依赖，不用 jq）；字段用 US(\x1f) 分隔，listCommand 的参数间用 RS(\x1e)。
while IFS=$'\x1f' read -r id label bins listcmd configpath note; do
  [ -n "$id" ] || continue
  # generic：只打印通用配方，不探测
  if [ "$id" = "generic" ]; then
    echo "- ${label}：${configpath}"
    continue
  fi
  found=""
  IFS=',' read -ra binlist <<< "$bins"
  for b in ${binlist[@]+"${binlist[@]}"}; do
    if command -v "$b" >/dev/null 2>&1; then found="$b"; break; fi
  done
  if [ -z "$found" ]; then
    echo "- ${label}（${bins}）  – 未安装"
    continue
  fi
  if [ -n "$listcmd" ]; then
    # listCommand 的参数间用 RS(\x1e)，与字段分隔符 US(\x1f) 不同，避免参数把字段挤歪
    IFS=$'\x1e' read -ra cmd <<< "$listcmd"
    if [ "${#RUN[@]}" -gt 0 ]; then
      out="$("${RUN[@]}" "${cmd[@]}" </dev/null 2>/dev/null || true)"
    else
      out="$("${cmd[@]}" </dev/null 2>/dev/null || true)"
    fi
    if printf '%s' "$out" | grep -q "memo"; then
      echo "- ${label}（${found}）  ✅ 已配置"
    else
      echo "- ${label}（${found}）  ⚠️ 已安装但未配置 → ${configpath}"
      unconfigured=$((unconfigured + 1))
    fi
  else
    echo "- ${label}（${found}）  ⚠️ 已安装，请手工核对配置 → ${configpath}"
  fi
  [ -n "$note" ] && echo "    （${note}）"
done < <("$NODE" -e 'const fs=require("fs");const data=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const US=String.fromCharCode(31),RS=String.fromCharCode(30);for(const c of data.clients){const bins=(c.binary||[]).join(",");const cmd=Array.isArray(c.listCommand)?c.listCommand.join(RS):"";process.stdout.write([c.id,c.label||c.id,bins,cmd,c.configPath||"",c.note||""].join(US)+"\n");}' "$CLIENTS_JSON")

if [ "$STRICT" -eq 1 ] && [ "$unconfigured" -gt 0 ]; then
  echo "  [--strict] 有 ${unconfigured} 个已安装但未配置的客户端"
  FAIL=1
fi

echo
if [ "$FAIL" -eq 0 ]; then
  echo "PASS"
else
  echo "FAIL"
  exit 1
fi
