# DSH Go 手机操控

把手机端的 DSH Go 当成 DSH 的"眼睛和手"。读屏返回的是文字、元素编号和坐标，不是截图。

## 工具

| 工具 | 作用 |
| --- | --- |
| `phone_screen` | 读当前屏幕，每行一个元素：`[编号] 类型 文字 @x,y` |
| `phone_tap` | 按编号或坐标点击，返回新屏幕 |
| `phone_type` | 在指定输入框写文字 |
| `phone_key` | back / home / recents / notifications |
| `phone_scroll` | up / down |
| `phone_open` | 打开应用或链接 |
| `phone_apps` | 列出可打开的应用 |
| `phone_stop` | 收尾，结束「DSH 正在操作手机」状态 |

## 前置条件

1. 设备已 root（本机验证环境为 KernelSU）。
2. 手机上装有 DSH Go，且「设置 › 手机操控」的总开关已打开——无障碍服务要在启用列表里。
3. 手机上有这两个文件，由本插件以外的步骤部署：

```
/sdcard/.dshgo/bridge-client.js
/sdcard/.dshgo/run.sh
```

4. 主机能用 `adb` 连上设备（USB 或 `adb connect <ip:port>`）。

插件配置项：

- `serial`：设备序列号，留空时自动取唯一在线设备，多台设备时必须填。
- `adb`：adb 可执行文件路径，留空时依次尝试环境变量 `ADB`、`PATH`、常见安装位置。
- `deviceDir`：手机上的脚本目录，默认 `/sdcard/.dshgo`。
- `timeoutMs`：单次桥调用超时，默认 90000。

## 用法

```
phone_screen                  → 看屏，拿编号
phone_tap { id: 12 }          → 点第 12 项
phone_screen                  → 复核
phone_stop                    → 收尾
```

`phone_tap` 省略 `screen` 时会自动沿用最近一次读屏得到的屏幕号，所以正常流程里不用手动记 `s21` 这类编号。

## 已知限制

- **只读屏幕不截图**：视频、游戏、自绘 Canvas 这类没有无障碍节点的界面拿不到文字，此时要退回截图。
- **确认策略不生效**：这条通道绕过了 DSH Go 引擎那一层，`确认方式` 里的"每次都询问"不会拦这里发出的点击。请只在自己可控的设备上使用。
- **收尾要手动**：外部客户端没有"回合结束"这个动作，所以每批操作后要调 `phone_stop`，否则手机上会留着悬浮条和一条划不掉的常驻通知。
- **状态会过期**：两次读屏之间界面变了，点击会得到"屏幕已过期"并附一张新屏幕，按新编号重选即可。
- **依赖 DSH Go 的内部协议**：握手是 `{"dshPhone":1,"token":...}`，之后是 MCP 行协议；`token` 和 socket 名每次引擎启动都会变，脚本每次重新读取，因此应用若改动协议需要同步更新。

## 性能

默认走常驻连接：手机上跑一个 `phone-daemon.js`（一次启动，转发到手机桥），主机侧 `adb forward tcp:18765` 后用一条长连接做 MCP 调用。实测读屏 23–44ms、只读调用 7–38ms。

守护没起来时，插件会先起它（约 4.5s 冷启动）；再不行才回落到老的 `adb push + su + proot + node` 路径（约 0.5–0.9s/次）。

守护脚本和守护本身在 `/sdcard/.dshgo/`（`start-daemon.sh`、`phone-daemon.js`）。
