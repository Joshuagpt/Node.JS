#!/bin/bash
set -e

cd "$(dirname "$0")"

chmod +x ./index.js 2>/dev/null || true

if [ -f "package.json" ]; then
    if ! node -e "require.resolve('adm-zip')" >/dev/null 2>&1; then
        echo "[INFO] 正在安装 Node.js 运行依赖..."
        npm install --omit=dev --no-audit --no-fund
    fi
fi

export FILE_PATH="${FILE_PATH:-.tmp}"
export URL_FILE_PATH="${URL_FILE_PATH:-sub.txt}"

mkdir -p "$FILE_PATH"
URL_DIR="$(dirname "$URL_FILE_PATH")"
mkdir -p "$URL_DIR"

export MALLOC_ARENA_MAX=2
export UV_THREADPOOL_SIZE=2
export NODE_NO_WARNINGS=1

MEM_BYTES=0
if [ -f "/sys/fs/cgroup/memory.max" ]; then
    MEM_BYTES=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo 0)
elif [ -f "/sys/fs/cgroup/memory/memory.limit_in_bytes" ]; then
    MEM_BYTES=$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || echo 0)
fi

if [ -z "$MEM_BYTES" ] || [ "$MEM_BYTES" = "max" ] || [ "$MEM_BYTES" -gt 9223372036854771712 ] 2>/dev/null; then
    TOTAL_RAM_MB=$(free -m 2>/dev/null | awk '/^Mem:/{print $2}')
else
    TOTAL_RAM_MB=$((MEM_BYTES / 1024 / 1024))
fi

if [ -z "$TOTAL_RAM_MB" ] || [ "$TOTAL_RAM_MB" -eq 0 ]; then
    TOTAL_RAM_MB=128
fi

if [ "$TOTAL_RAM_MB" -lt 160 ]; then
    NODE_MEM=18
    NODE_FLAGS="--optimize-for-size"
elif [ "$TOTAL_RAM_MB" -lt 256 ]; then
    NODE_MEM=40
    NODE_FLAGS="--optimize-for-size"
elif [ "$TOTAL_RAM_MB" -lt 352 ]; then
    NODE_MEM=64
    NODE_FLAGS="--optimize-for-size"
elif [ "$TOTAL_RAM_MB" -lt 448 ]; then
    NODE_MEM=80
    NODE_FLAGS=""
elif [ "$TOTAL_RAM_MB" -lt 576 ]; then
    NODE_MEM=80
    NODE_FLAGS=""
else
    NODE_MEM=256
    NODE_FLAGS=""
fi

echo "[INFO] 检测到容器内存: ${TOTAL_RAM_MB}MB | Node.js 堆上限: ${NODE_MEM}MB"
echo "[INFO] 启动 Hostless HTTP 健康检查 + Argo/Xray 主程序..."

# 使用 exec 让 Node.js 成为容器主进程，确保 SIGTERM 能直接交给清理逻辑。
exec node --max-old-space-size="${NODE_MEM}" ${NODE_FLAGS} index.js
