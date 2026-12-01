#!/system/bin/sh
# 启动常驻手机桥守护。只跑一次，App 重启后重跑。
PKG=io.github.ccch1mneyyy.dsh_app
D=/sdcard/.dshgo
R=/data/data/$PKG/files/runtime/rootfs
APK=$(pm path $PKG | head -1 | sed 's/package://')
PROOT=$(dirname "$APK")/lib/arm64/libtawcroot.so
APPUID=$(stat -c %u /data/data/$PKG)

# 已经有人在监听就直接返回，避免叠出多个实例（18765 = 0x494D）
if su -c "cat /proc/net/tcp" 2>/dev/null | grep -qi ":494D"; then
  echo "daemon already running"
  exit 0
fi

mkdir -p $R/tmp 2>/dev/null
cp $D/phone-daemon.js $R/tmp/phone-daemon.js
chmod 644 $R/tmp/phone-daemon.js

# 清掉残留实例（按 pid 文件精确杀，避免误伤执行命令的 su）
PIDFILE=$R/tmp/phone-daemon.pid
for pid in $(cat "$PIDFILE" 2>/dev/null); do kill -9 "$pid" 2>/dev/null; done
rm -f "$PIDFILE"
sleep 0.3

# 必须完全脱离：stdin 断开、输出丢弃，否则 adb shell 会等这个子进程退出才返回
( setsid su "$APPUID" -c "$PROOT -s -r $R -- /opt/node/bin/node /tmp/phone-daemon.js" </dev/null >/dev/null 2>&1 & )

# 等端口起来（最多 5 秒）
i=0
while [ $i -lt 25 ]; do
  if su -c "cat /proc/net/tcp" 2>/dev/null | grep -qi ":494D"; then break; fi
  i=$((i+1))
  sleep 0.2
done
echo "daemon start attempted"
