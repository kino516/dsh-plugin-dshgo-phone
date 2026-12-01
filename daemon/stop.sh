#!/system/bin/sh
# 停掉常驻守护：按守护自己写的 pid 文件精确杀。
R=/data/data/io.github.ccch1mneyyy.dsh_app/files/runtime/rootfs
PIDFILE=$R/tmp/phone-daemon.pid

if [ -f "$PIDFILE" ]; then
  PID=$(cat "$PIDFILE")
  if [ -n "$PID" ]; then
    kill -9 "$PID" 2>/dev/null
  fi
  rm -f "$PIDFILE"
fi
echo "daemon stopped"
