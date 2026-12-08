#!/usr/bin/env bash
# verify-mcp-clients.sh —— 多 CLI 接入自检（v1.4.4）。全程只读、幂等、可重复执行。
#
# 两步：
#   1) 协议自检（必做）：以临时 MEMO_HOME 直接驱动 src/mcp/server.js，送 initialize + tools/list，
#      断言核心 memory_* 工具在场；失败则整体 FAIL（exit 1）。
#   2) 逐客户端体检（信息性）：按 configs/clients.json 遍历各客户端，报告 安装/配置/核实等级
#      （verifiedLevel：registered=本机已注册并连通 / manual=手工命令在本机实测过 /
#        help-only=只核对过命令行帮助 / docs=按公开文档整理，未实测）。
#
# --strict 语义：只要出现「已安装但未确认配置」的客户端就以 exit 1 结束（协议自检失败永远非零），
# 包括三种形态：列表命令里看不到本 server（未配置）、列表命令本身出错（无法确认）、
# 已安装但没有 listCommand 可自动确认（如 cursor-agent）。
#
# 「已配置」的判定口径（listCommand 与 configGlobs 两个分支同一条）：memo / configNeedle 作
# 「独立名字」出现——前后都不是 [A-Za-z0-9_./-]；configGlobs 分支还要求出现在**去注释行**上：
# 先滤掉整行注释，再把行尾 ` #…`（含 # 起的余文）去掉后才匹配——`x: y # memo` 这类行尾注释
# 不应让体检误报「已配置」。
#
# 三点如实说明（本脚本自身的边界）：
#   - 防挂死包装依赖 timeout / coreutils 的 gtimeout；本机两者都没有时该包装不生效
#     （列表命令以 </dev/null 执行，误进交互界面时会立刻 EOF 退出而不是挂住）。
#   - `claude mcp list` 这类列表命令会做健康检查并拉起已注册的 server——这和平常启动
#     该客户端等价。本脚本不注册、不修改任何客户端配置。
#   - 协议自检默认用临时 MEMO_HOME；**预设了 MEMO_HOME** 时会以该库起一个真实 server
#     （server 启动即跑一轮 watcher tick，可能向该库 open 任务的账本捕获）——要完全无副作用
#     就不要预设 MEMO_HOME 来跑本脚本。
#
# 配置事实源是 configs/clients.json（本脚本不硬编码客户端清单）。
# 官方三步验证（写→召回→作答）继续由 configs/verify-three-clients.sh 承担，两脚本互补。
#
# 用法：
#   bash configs/verify-mcp-clients.sh            # 体检（信息性）
#   bash configs/verify-mcp-clients.sh --strict   # 「已安装但未确认配置」非零退出
#   bash configs/verify-mcp-clients.sh --help     # 本说明
#
# 需要：Node ≥ 22.15（与 package.json 的 engines 一致；NODE 环境变量可显式指定）。
set -uo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"   # versions/vX.Y
SERVER="$HERE/src/mcp/server.js"
CLIENTS_JSON="$(cd "$(dirname "$0")" && pwd)/clients.json"
NODE=${NODE:-$(command -v node || true)}
[ -x "${NODE:-}" ] || { echo "找不到 node（需 ≥22.15）；可用 NODE=/abs/path/to/node 显式指定" >&2; exit 1; }
[ -f "${SERVER}" ] || { echo "找不到 ${SERVER}（请在版本目录完整检出后运行）" >&2; exit 1; }
[ -f "${CLIENTS_JSON}" ] || { echo "找不到 ${CLIENTS_JSON}" >&2; exit 1; }
# HOME 必须设置（B13）：expand_tilde 要用它展开 configPath / configGlobs 里的 ~；未设置时
# bash 只在展开瞬间报 unbound variable、体检照常往下走并可能打出误导性的结论——明确报错退出 1。
[ -n "${HOME:-}" ] || { echo "HOME 未设置，无法展开配置路径里的 ~；拒绝继续" >&2; exit 1; }

# 参数：只认 --strict 与 --help；未知参数报错退出 2（拼错的门禁等于没跑，fail-loud）
STRICT=0
for arg in "$@"; do
  case "$arg" in
    --strict) STRICT=1 ;;
    --help)
      echo "用法：bash configs/verify-mcp-clients.sh [--strict]"
      echo "  1) 协议自检（必做）：临时 MEMO_HOME 驱动 src/mcp/server.js，断言核心 memory_* 工具在场。"
      echo "  2) 逐客户端体检（信息性）：按 configs/clients.json 报告安装/配置/核实等级。"
      echo "  --strict：「已安装但未确认配置」（未配置 / 列表命令出错 / 无 listCommand）非零退出。"
      echo "  只读、幂等；不注册、不修改任何客户端配置。详见脚本文件头注释。"
      exit 0 ;;
    *) echo "未知参数：${arg}（只认 --strict 与 --help）" >&2; exit 2 ;;
  esac
done

# 默认用临时 MEMO_HOME：与 verify-three-clients.sh 同理——自检不得往真实记忆库写「验证用」数据。
# mktemp 失败必须硬失败：MEMO_HOME 为空会让 server 回落到真实的 ~/.memo，自检数据会写进真库。
if [ -z "${MEMO_HOME:-}" ]; then
  MEMO_HOME="$(mktemp -d "${TMPDIR:-/tmp}/memo-verify-clients-XXXXXX")" || MEMO_HOME=""
  CLEANUP_HOME=1
fi
[ -n "${MEMO_HOME:-}" ] && [ -d "${MEMO_HOME}" ] || {
  echo "无法创建临时 MEMO_HOME，拒绝继续（否则会回落到真实的 ~/.memo）" >&2
  exit 1
}
export MEMO_HOME
ERRF="$(mktemp "${TMPDIR:-/tmp}/memo-verify-stderr-XXXXXX")" || ERRF=""
[ -n "${ERRF:-}" ] || {
  # 预设了 MEMO_HOME 且 TMPDIR 坏时，上面的 mktemp 会失败——不硬失败就会在列表命令
  # 出错时把 stderr 丢成一行「No such file or directory」还照样 PASS（fail-closed）
  echo "无法创建临时 stderr 文件（TMPDIR=${TMPDIR:-/tmp} 不可用？），拒绝继续" >&2
  exit 1
}
cleanup() {
  [ "${CLEANUP_HOME:-0}" = "1" ] && rm -rf "$MEMO_HOME"
  [ -n "${ERRF:-}" ] && rm -f "$ERRF"
}
trap cleanup EXIT

# 逐客户端体检要跑各端的列表命令；有 timeout（或 coreutils 的 gtimeout）就包一层防挂死，
# 没有就直接跑（见文件头「两点如实说明」）。
TIMEOUT_SECS=20
RUN=()
if command -v timeout >/dev/null 2>&1; then RUN=(timeout "$TIMEOUT_SECS");
elif command -v gtimeout >/dev/null 2>&1; then RUN=(gtimeout "$TIMEOUT_SECS"); fi

FAIL=0
unconfigured=0   # 已安装但列表命令确认未配置
unconfirmed=0    # --strict 才计失败：列表命令出错 / 已安装但无 listCommand

# clients.json 由 node 内联解析（零依赖，不用 jq）。解析失败或没有任何客户端 → 硬失败，
# 绝不静默当作「零客户端」打印 PASS。字段用 US(\x1f) 分隔：id/label/bins/listCommand/
# configPath/note/verifiedLevel/detect.dirs/detect.macApp/configGlobs/configNeedle；
# listCommand 与 configGlobs 的多值用 RS(\x1e)，与字段分隔符不同，避免参数把字段挤歪。
rc=0
CLIENT_LINES="$("$NODE" -e 'const fs=require("fs");let data;try{data=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));}catch(e){process.stderr.write("clients.json 不是合法 JSON："+e.message+"\n");process.exit(1);}if(!data||!Array.isArray(data.clients)||data.clients.length===0){process.stderr.write("clients.json 缺少 clients 数组或为空\n");process.exit(1);}const US=String.fromCharCode(31),RS=String.fromCharCode(30);for(const c of data.clients){const row=[c.id,c.label||c.id,(c.binary||[]).join(","),Array.isArray(c.listCommand)?c.listCommand.join(RS):"",c.configPath||"",c.note||"",c.verifiedLevel||"",c.detect&&Array.isArray(c.detect.dirs)?c.detect.dirs.join(","):"",c.detect&&c.detect.macApp?c.detect.macApp:"",Array.isArray(c.configGlobs)?c.configGlobs.join(RS):"",c.configNeedle||""];process.stdout.write(row.join(US)+"\n");}' "$CLIENTS_JSON")" || rc=$?
if [ "$rc" -ne 0 ] || [ -z "${CLIENT_LINES:-}" ]; then
  echo "  [FAIL] configs/clients.json 解析失败或没有任何客户端条目（exit ${rc}）"
  echo "FAIL"
  exit 1
fi

# ── 1) 协议自检 ─────────────────────────────────────────────────────
echo "== 1) 协议自检：initialize + tools/list（server = src/mcp/server.js） =="
prc=0
if [ "${#RUN[@]}" -gt 0 ]; then
  resp="$(printf '%s\n' \
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"verify-mcp-clients","version":"1"}}}' \
    '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
    | "${RUN[@]}" "$NODE" "$SERVER" 2>/dev/null | tail -n 1)" || prc=$?
else
  resp="$(printf '%s\n' \
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"verify-mcp-clients","version":"1"}}}' \
    '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
    | "$NODE" "$SERVER" 2>/dev/null | tail -n 1)" || prc=$?
fi
missing=""
for tool in memory_write memory_search memory_brief memory_session_checkpoint; do
  printf '%s' "$resp" | grep -q "$tool" || missing="$missing $tool"
done
if [ -n "$missing" ]; then
  echo "  [FAIL] tools/list 响应缺少:${missing}$( [ "$prc" -ne 0 ] && printf '（server 退出码 %s）' "$prc" )"
  printf '%s\n' "$resp" | head -c 400; echo
  FAIL=1
else
  echo "  [PASS] memory_write / memory_search / memory_brief / memory_session_checkpoint 都在 tools/list"
fi

# ── 2) 逐客户端体检（信息性；数据全部来自 configs/clients.json） ──────
echo
echo "== 2) 逐客户端体检（按 configs/clients.json） =="

# 帮手：展开行首 ~ 为 ${HOME}（bash 不展开变量替换结果里的 ~；pattern 里的 ~ 要转义，
# 否则 bash 会先把它展开成真实 ${HOME}，前缀匹配落空）
expand_tilde() {
  case "$1" in
    "~"*) printf '%s' "$HOME${1#\~}" ;;
    *) printf '%s' "$1" ;;
  esac
}

while IFS=$'\x1f' read -r id label bins listcmd configpath note vlevel detectdirs macapp configglobs needle; do
  [ -n "$id" ] || continue
  # generic：只打印通用配方，不探测
  if [ "$id" = "generic" ]; then
    echo "- ${label}：${configpath}"
    continue
  fi
  # 安装探测：带 detect 字段的客户端（桌面 App 等，二进制不在 PATH，如 dsh）按目录/App 探测，
  # 任一存在即「已安装」；其余按 binary 在 PATH 里找。对没有 detect 字段的客户端保持原行为。
  found=""
  if [ -n "$detectdirs" ] || [ -n "$macapp" ]; then
    IFS=',' read -ra ddirs <<< "$detectdirs"
    for d in ${ddirs[@]+"${ddirs[@]}"}; do
      p="$(expand_tilde "$d")"
      if [ -e "$p" ]; then found="$p"; break; fi
    done
    if [ -z "$found" ] && [ -n "$macapp" ]; then
      p="$(expand_tilde "$macapp")"
      [ -e "$p" ] && found="$p"
    fi
  else
    IFS=',' read -ra binlist <<< "$bins"
    for b in ${binlist[@]+"${binlist[@]}"}; do
      if command -v "$b" >/dev/null 2>&1; then found="$b"; break; fi
    done
  fi
  if [ -z "$found" ]; then
    echo "- ${label}（${bins}）  – 未安装 [${vlevel:-unknown}]"
    continue
  fi
  # 配置判定：带 configGlobs/configNeedle 的客户端逐文件检查——needle 作「独立名字」出现在
  # **非注释行**才算已配置（与 listCommand 同一口径：`serverName: memories`、`memo-mcp`、
  # `mcp__memo__`、注释行里的 memo 都不算；模板文件自带的说明注释不应让体检误报「已配置」）；
  # 其余跑 listCommand，按「独立名字 memo」匹配输出（memories、/srv/memoized/ 不算）。
  if [ -n "$configglobs" ]; then
    needle="${needle:-memo}"
    configured=""
    # needle 进 ERE 前先转义元字符（needle 按字面量对待）
    nre="(^|[^A-Za-z0-9_./-])$(printf '%s' "$needle" | sed 's/[][\/.|$(){}?+*^]/\\&/g')([^A-Za-z0-9_./-]|$)"
    IFS=$'\x1e' read -ra globs <<< "$configglobs"
    for g in ${globs[@]+"${globs[@]}"}; do
      p="$(expand_tilde "$g")"
      # shellcheck disable=SC2086  # 故意不带引号：让 glob 展开（无匹配时保持字面量，-f 兜底跳过）
      for f in $p; do
        [ -f "$f" ] || continue
        # 先滤掉整行注释，再去掉行尾注释（x: y # memo 的 # 起余文不算已配置），再按独立名字匹配
        if grep -v '^[[:space:]]*#' "$f" 2>/dev/null | sed 's/#.*//' | grep -Eq "$nre"; then configured="yes"; break 2; fi
      done
    done
    if [ "$configured" = "yes" ]; then
      echo "- ${label}（${found}）  ✅ 已配置 [${vlevel:-unknown}]"
    else
      echo "- ${label}（${found}）  ⚠️ 已安装但未确认配置（${configpath}） [${vlevel:-unknown}]"
      unconfigured=$((unconfigured + 1))
    fi
  elif [ -n "$listcmd" ]; then
    # listCommand 的参数间用 RS(\x1e)，与字段分隔符 US(\x1f) 不同，避免参数把字段挤歪
    IFS=$'\x1e' read -ra cmd <<< "$listcmd"
    lrc=0
    if [ "${#RUN[@]}" -gt 0 ]; then
      out="$("${RUN[@]}" "${cmd[@]}" </dev/null 2>"$ERRF")" || lrc=$?
    else
      out="$("${cmd[@]}" </dev/null 2>"$ERRF")" || lrc=$?
    fi
    if [ "$lrc" -ne 0 ]; then
      # 列表命令出错：单列一条并把 stderr 透出来；--strict 下计入失败
      echo "- ${label}（${found}）  ⚠️ 列表命令出错（exit ${lrc}） [${vlevel:-unknown}]"
      sed 's/^/      stderr: /' "$ERRF"
      if [ "$STRICT" -eq 1 ]; then unconfirmed=$((unconfirmed + 1)); fi
    elif printf '%s' "$out" | grep -Eq '(^|[^A-Za-z0-9_./-])memo([^A-Za-z0-9_./-]|$)'; then
      echo "- ${label}（${found}）  ✅ 已配置 [${vlevel:-unknown}]"
    else
      echo "- ${label}（${found}）  ⚠️ 已安装但未配置 → ${configpath} [${vlevel:-unknown}]"
      unconfigured=$((unconfigured + 1))
    fi
  else
    echo "- ${label}（${found}）  ⚠️ 已安装，无 listCommand，无法自动确认配置 → ${configpath} [${vlevel:-unknown}]"
    if [ "$STRICT" -eq 1 ]; then unconfirmed=$((unconfirmed + 1)); fi
  fi
  [ -n "$note" ] && echo "    （${note}）"
done <<< "$CLIENT_LINES"

if [ "$STRICT" -eq 1 ]; then
  if [ "$unconfigured" -gt 0 ] || [ "$unconfirmed" -gt 0 ]; then
    echo "  [--strict] 有 $((unconfigured + unconfirmed)) 个已安装但未确认配置的客户端（未配置 ${unconfigured} / 无法自动确认 ${unconfirmed}）"
    FAIL=1
  fi
fi

echo
if [ "$FAIL" -eq 0 ]; then
  echo "PASS"
else
  echo "FAIL"
  exit 1
fi
