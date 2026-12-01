# dsh-plugin-dshgo-phone

让 DeepSeek Harness（DSH）通过 **DSH Go 的手机桥** 操作 Android 手机：读屏拿到的是「文字 + 元素编号 + 坐标」，不是截图。

## 为什么

| | 截图（`adb screencap`） | 本插件 |
|---|---|---|
| 单次读屏 | 1.9 MB PNG / 1.5k–4k tokens / ~1s | ~500 字符 / 300–500 tokens / **22–55ms** |
| 定位方式 | 从像素猜坐标 | 元素编号直接给精确坐标 |
| 多步任务 | 每步都要重新看图 | 只取变化的元素 |

## 原理

```
DSH 插件 ──TCP──▶ adb forward :18765 ──▶ 手机上的常驻守护 ──▶ abstract socket ──▶ DSH Go 手机桥(MCP)
                                                                                      │
                                                                              无障碍服务 / 手势注入
```

DSH Go 自带一个无障碍「手机桥」（abstract unix socket + MCP 行协议，工具面是 `screen` / `tap` / `type` / `scroll` / `key` / `open` / `apps` …）。本插件把这条桥接到桌面：

1. 手机上跑一个 **常驻守护** `phone-daemon.js`（一次启动，转发到手机桥，引擎重启后自动重连）；
2. 主机侧 `adb forward tcp:18765` + 一条长连接，每次调用只是一次 TCP 往返；
3. 手机侧脚本随插件分发，首次调用自动推到设备，不用手工 `adb push`。

## 工具

| 工具 | 作用 |
|---|---|
| `phone_screen` | 读当前屏幕：每行一个元素 `[编号] 类型 文字 @x,y` |
| `phone_tap` | 按编号或坐标点击，返回新屏幕 |
| `phone_type` | 在指定输入框写文字，`submit` 时自动处理"回车不发送"的 App |
| `phone_key` | back / home / recents / notifications |
| `phone_scroll` | up / down |
| `phone_open` | 打开应用或链接（应用名先精确解析成包名，歧义时报错列候选） |
| `phone_apps` | 列出可打开的应用 |
| `phone_stop` | 收尾，结束「DSH 正在操作手机」的悬浮条和常驻通知 |
| `phone_shutdown` | 彻底收尾：停掉常驻守护、撤掉 adb 转发；`remove: true` 连手机侧脚本一起删 |

## 手机上会留什么

正常使用后，手机上只有这几样：

| 残留 | 位置 | 大小/占用 |
|---|---|---|
| 常驻守护进程 | 一个 `node`（proot 内） | 约 43 MB RSS |
| 脚本 | `/sdcard/.dshgo/`（5 个文件） | 约 5 KB |
| 守护 pid | `<rootfs>/tmp/phone-daemon.pid` | 几十字节 |

**不会改任何系统设置**（不改息屏时间、不改无障碍开关、不装 App）。

一批操作做完调 `phone_stop` 会清掉悬浮条和常驻通知；想彻底回到原样就调 `phone_shutdown {remove: true}` —— 实测卸载后：守护进程 0、adb 转发 0、脚本目录不存在、rootfs 临时文件 0。下次再用会自动重新部署。

## 前置条件

- 设备 **已 root**（验证环境：Redmi 25102RKBEC / HyperOS / Android 17 / KernelSU）
- 手机上装 **DSH Go**，并在「设置 › 手机操控」里打开总开关
- 主机能用 `adb` 连上设备（USB 或 `adb connect <ip:port>`）

## 安装

```bash
dsh plugin --profile <profile> add <本仓库路径或包名>
```

或在 DSH 的 **插件** 面板里添加本地目录。

配置项（`cordis.patch.yml`）：

| 键 | 默认 | 说明 |
|---|---|---|
| `serial` | 空 | 设备序列号；留空时自动取唯一在线设备 |
| `adb` | 空 | adb 可执行文件路径；留空依次尝试 `ADB` 环境变量、PATH、常见安装位置 |
| `deviceDir` | `/sdcard/.dshgo` | 手机侧脚本目录 |
| `timeoutMs` | 90000 | 慢路径超时 |
| `autoStart` | true | 守护/引擎没起来时自动拉起 |
| `port` | 18765 | 常驻连接端口 |

## 实测性能

| 操作 | 耗时 |
|---|---|
| `phone_screen`（热） | 22–55 ms |
| `phone_apps` | 7–38 ms |
| 冷启动（守护未起） | ~4.6 s，一次性 |
| `phone_stop` | ~2.5 s |

## 已知限制

- **只读无障碍节点**。视频、游戏、Canvas 自绘界面（如支付宝蚂蚁森林）读不到内容，此时要退回 `adb screencap` 截图看。
- **绕过 DSH Go 引擎层**。桥直连不会触发 DSH Go 的「确认方式」弹窗，只适合自己可控的设备。
- **`phone_stop` 依赖通知栏**。协议级的结束信号 `dsh-go/phone-run-end` 需要 caller 上下文，外部客户端拿不到（见 [issue #556](https://github.com/ccch1mneyyy/dsh-Go/issues/556)）。
- **依赖 DSH Go 内部协议**（握手帧 `{"dshPhone":1,"token":…}` + MCP 行协议）。上游改动需同步。

## License

MIT
