#!/usr/bin/env bash
# 兼容旧插件入口。实现及相对依赖统一来自 sync-from-current.sh 同步的内嵌源码。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LIB="$ROOT/plugin/dsh-sedimem/lib"
echo "export * from './src/render/inject.js';" > "$LIB/inject-core.js"
echo "export * from './src/config/paths.js';" > "$LIB/paths-core.js"
