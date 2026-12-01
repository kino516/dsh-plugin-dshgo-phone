#!/system/bin/sh
# 调用 DSH Go 的手机桥（识屏引擎）。请求从 /sdcard/.dshgo/req.json 读。
# 需要 root：桥只接受 uid 等于 app 自己的连接。
set -e
PKG=io.github.ccch1mneyyy.dsh_app
D=/sdcard/.dshgo
REQ_FILE=$D/req.json
[ -f "$REQ_FILE" ] || echo '{"tool":"screen","args":{"detail":true}}' > "$REQ_FILE"

APPUID=$(stat -c %u /data/data/$PKG)
R=/data/data/$PKG/files/runtime/rootfs
APK=$(pm path $PKG | head -1 | sed 's/package://')
PROOT=$(dirname "$APK")/lib/arm64/libtawcroot.so

mkdir -p $R/tmp 2>/dev/null || true
cp $D/bridge-client.js $R/tmp/dshgo-bridge.js
chmod 644 $R/tmp/dshgo-bridge.js
cp "$REQ_FILE" $R/tmp/dshgo-req.json
chmod 644 $R/tmp/dshgo-req.json

exec su "$APPUID" -c "$PROOT -s -r $R -- /opt/node/bin/node /tmp/dshgo-bridge.js"
