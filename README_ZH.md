# DLNA-Bridge

[中文](README_ZH.md) | [English](README.md)

**DLNA-Bridge** 是一款单文件、零第三方依赖的 DLNA / UPnP 双网卡隔离桥接工具，仅使用 Node.js / Bun 内置模块实现。用于在控制点（用户侧）与上游 DLNA 服务器（媒体服务器或渲染器）位于不同网络或网卡时——例如跨 VLAN、访客或 IoT 隔离网段、多网卡 NAS 宿主机——在无需二层桥接且不泄露双方地址的前提下安全中继。仓库同时配套提供面向通用 Python Docker 镜像的自动引导脚本 [`init.py`](init.py)、[`docker-compose.yml`](docker-compose.yml) 与 SSDP 发现工具 [`tools/dlna-discover.js`](tools/dlna-discover.js)。

## 核心特性

- **双网卡网络隔离**：
  - **上游 DLNA 服务器视角**：SSDP `M-SEARCH` 发现、设备描述拉取、SOAP 控制、媒体文件拉取以及 GENA 事件订阅/回调均严格通过客户端网卡（`--client-nic`）出网与收包；服务端网卡 IP 与用户 IP 不会出现在任何发往上游 DLNA 服务器的数据中。
  - **控制点（用户）视角**：SSDP 应答与通告、`LOCATION`、`URLBase`、`controlURL`、`eventSubURL`、`SCPDURL`、`<icon><url>`、`DIDL-Lite` `<res>` / `<upnp:albumArtURI>` 媒体链接、GENA `SID` 及推送事件全部指向服务端网卡（`--server-nic`），不会泄露上游 DLNA 服务器地址或客户端网卡地址。
- **应用层协议中继与防绕过**：
  - 将目标主机上的 HTTP URL 映射为 `http://<server-nic>:<server-port>/u/<base64url(上游URL)>`，并在请求上游时跨路径、查询串与嵌套 XML 负载反向还原。
  - 支持多层 XML 实体转义场景的 URL 改写（直出 XML、SOAP 内嵌 `DIDL-Lite` 与 GENA `LastChange`），同时保留标准 XML 命名空间与 `encodingStyle` 域名 URI。
  - 媒体传输支持 `GET` / `HEAD` 及 `Range` / `206` 流式透传（不重定向）；上游未返回 `Content-Type` 时仅嗅探首段字节以区分 XML 与二进制流，避免大体积媒体文件全量缓存在内存中。
  - 仅允许代理 `http:` 协议且主机名严格逐字匹配 `--target`（或 `--rewrite-hosts`）的 URL，拒绝尾点等价写法（如 `127.0.0.1.`）与第三方/内网地址注入（非目标主机服务地址会被替换为 `/blocked` 或 `http://<server-nic>:<server-port>/blocked`）。
  - 对文本/XML 中的裸 IP 与 HTTP 请求/响应头做定向替换（面向用户：`目标主机 / 原配置目标 / 解析IP / 客户端网卡 -> 服务端网卡`；面向上游：`用户IP / 服务端网卡 -> 客户端网卡`），其它无关 IP 原样保留，并过滤逐跳头（含 `Connection` 动态声明的头部）。
- **访问控制与设备伪装**：
  - 支持 `--allow-ips` IPv4 白名单，启用后仅允许名单内来源访问 HTTP 与 SSDP 服务（名单外 HTTP 返回 `403`，SSDP 静默不响应）。
  - 支持 `--device-name` 完全覆盖或 `--name` 前缀修饰设备 `friendlyName`，以及 `--uuid` 覆盖设备 UUID（SSDP 通告与设备描述 `<UDN>`）。
- **就绪门控与断链自愈**：
  - 上游未发现或未拉取到设备描述前，不开启用户侧 HTTP 与 SSDP 监听（过渡期 HTTP 请求返回 `503 not ready`）。
  - 探测/激活失败时按指数退避重试（`5s`、`10s`、`20s` ... 上限 `3600s`），就绪后重置为 `5s`。
  - 就绪后每 `120s` 发送周期性 `ssdp:alive` 通告（`max-age=1800`）。支持定时健康检查（默认 `600s`）及业务失败防抖检查（`60s`）；检测到上游断链时立即发送 `ssdp:byebye` 并关闭用户侧端口，回到自动探测恢复流程。
  - 收到 `SIGINT` / `SIGTERM` 优雅退出时发送 `ssdp:byebye` 并静默向上游退订活跃 GENA 事件。

## 工作架构

```text
控制点 (用户) ⇄ [服务端网卡: --server-nic] dlna-bridge.js [客户端网卡: --client-nic] ⇄ 上游 DLNA 服务器
                    │                                          │
          - SSDP UDP (默认 1900)                    - SSDP M-SEARCH 单播/组播
          - HTTP /device.xml (/rootDesc.xml, /)     - HTTP 上游探测与请求
          - /u/<base64url> SOAP/媒体/订阅           - GENA 回调监听 /cb/<sid>
                                                    - 用户媒体反代 /p/<token>（relay 模式，8300）
```

## 项目结构

| 文件 | 说明 |
| --- | --- |
| [`dlna-bridge.js`](dlna-bridge.js) | DLNA-Bridge 主程序（单文件、零依赖，支持 Node.js 与 Bun） |
| [`docker-compose.yml`](docker-compose.yml) | 面向通用 Python 容器镜像（通过 `init.py` 启动）的 Docker Compose 配置文件 |
| [`init.py`](init.py) | 通用 Python Docker 镜像入口脚本（读取环境变量、自动准备 Bun 并启动 DLNA-Bridge） |
| [`tools/dlna-discover.js`](tools/dlna-discover.js) | 局域网 SSDP M-SEARCH 发现工具，用于排查或获取上游 DLNA 服务器信息 |
| [`dlna-bridge.test.js`](dlna-bridge.test.js) | 端到端、双网卡隔离、断链自愈与安全回归测试套件（基于 `node:test`） |

## 快速开始

### 拉取项目并一键使用 Compose 启动（配合 `init.py`）

```bash
git clone <repo-url> dlna-bridge
cd dlna-bridge
# 修改 docker-compose.yml 中的 TARGET / SERVER_NIC / CLIENT_NIC
docker compose up -d && docker compose logs -f
```

> 环境变量说明及离线 Bun 压缩包准备方式请见下方 [Docker 部署（配合 `init.py`）](#docker-部署配合-initpy)。

### 直接运行（Node.js / Bun）

环境要求：Node.js（建议 18+，支持 `node:test`）或 Bun。

```bash
git clone <repo-url> dlna-bridge
cd dlna-bridge

node dlna-bridge.js \
  --target 192.168.10.50:1400 \
  --server-nic 192.168.1.10 \
  --client-nic 192.168.10.10
```

或使用 Bun 运行：

```bash
bun dlna-bridge.js \
  --target 192.168.10.50:1400 \
  --server-nic 192.168.1.10 \
  --client-nic 192.168.10.10
```

### 命令行参数

**必填参数：**

| 参数 | 说明 |
| --- | --- |
| `--target <主机[:端口]>` | 上游 DLNA 服务器地址（IPv4 或主机名，可带端口与可选 `http://` 前缀，如 `192.168.10.50:1400`） |
| `--server-nic <IPv4>` | 服务端网卡具体 IPv4 地址（面向控制点所在网络，不能为 `0.0.0.0`） |
| `--client-nic <IPv4>` | 客户端网卡具体 IPv4 地址（面向上游 DLNA 服务器所在网络，不能为 `0.0.0.0`） |

**可选参数：**

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--target-port <0-65535>` | `0` | 上游 HTTP 回退探测端口（当 SSDP 未发现设备且 `--target` 未带端口时用于尝试 `/rootDesc.xml`、`/description.xml`、`/`） |
| `--server-port <0-65535>` | `8200` | 服务端 HTTP 监听端口（`0` 表示随机分配） |
| `--client-port <0-65535>` | `0` | 客户端网卡上的 GENA 事件回调监听端口（`0` 表示随机分配；启用 `--ip-port-mode relay` 时不可为 `8300`） |
| `--ssdp-port <1-65535>` | `1900` | 服务端侧 SSDP UDP 监听端口 |
| `--target-ssdp-port <1-65535>` | `1900` | 发往上游进行 SSDP 发现的目标端口 |
| `--allow-ips <IP1,IP2,...>` | 不限制 | 控制点 IPv4 白名单，逗号分隔；传入后仅名单内来源可访问 HTTP 与 SSDP |
| `--device-url <URL>` | 自动发现 | 直接指定上游 `http://` 设备描述 XML 地址（跳过 SSDP 发现，不支持 IPv6 字面量） |
| `--device-name <名称>` | 沿用上游 | 完全覆盖设备描述中的 `<friendlyName>`（优先级高于 `--name`，不可为空白） |
| `--name <前缀>` | 无 | 为 `<friendlyName>` 添加前缀，便于在控制点中区分 |
| `--uuid <UUID>` | 沿用上游 | 覆盖在 SSDP 应答/通告及设备描述 `<UDN>` 中使用的设备 UUID |
| `--rewrite-hosts <主机列表>` | 无 | 额外允许代理改写的主机名，逗号分隔（用于上游 `DIDL-Lite` 中引用同服务其他主机名时） |
| `--health-interval <1-86400>` | `600` | 上游健康检查间隔（秒），有效范围 `1` ~ `86400` |
| `--ip-port-mode <direct 或 relay>` | 不传则正常替换 | 用户媒体地址策略：`direct` 直连放行（保留 `IPv4:端口`）；`relay` 改写为客户端网卡 `8300` 反代回源 |
| `--debug` | 关闭 | 输出详细调试日志 |
| `--help` / `-h` | - | 显示帮助信息并退出 |

> **参数校验提示**：所有端口、数值、`--allow-ips`、`--rewrite-hosts`、`--device-name`、`--uuid`、`--ip-port-mode` 均采用严格解析，传入非法取值时会直接报错退出，不会静默回退默认值。

### 用户媒体地址处理（`--ip-port-mode`）

控制点把用户侧媒体地址写进 `SetAVTransportURI` 时，默认会把 `IPv4:端口` 中的地址替换为客户端网卡地址。若上游 DLNA 服务器需要访问用户媒体源，可用该参数改变行为：

| 取值 | 行为 |
| --- | --- |
| 不传 | 保持默认，`IPv4:端口` 与裸 IPv4 都替换为客户端网卡地址 |
| `direct` | 直连放行：`IPv4:端口` 原样保留，仅替换裸 IPv4；需自行打通“上游 DLNA 服务器 → 用户媒体端口”的路由与防火墙 |
| `relay` | 反代回源：把 `http://用户IP:端口/路径` 改写为 `http://<client-nic>:8300/p/<密文>/路径`，由 DLNA-Bridge 回源到用户媒体服务 |

`relay` 模式：

- 反代固定监听客户端网卡 `8300` 端口（因此 `--client-port` 不可设为 `8300`）；端口被占用或绑定失败时进程直接退出（退出码 `1`）。
- 只接受来源 IP 与上游 DLNA 服务器（`--target`，若设备描述主机不同则以描述主机为准）解析出的 IPv4 一致的请求，仅允许不带请求体的 `GET`/`HEAD`；无效或篡改的 token 返回 `403`，过期返回 `410`，未就绪返回 `503`。
- 剥离 `/p/<密文>` 前缀后按原路径与查询串回源，透传 `Range`/`206`；逐跳头（含 `Connection` 声明头部）与 `Host` 不转发，并对响应头做 IP 脱敏；回源连接绑定 `--server-nic`，用户侧只会看到服务端网卡地址。
- 指回同一用户媒体 `IPv4:端口` 的相对路径与 `http://` 绝对 `Location` / `Content-Location` 跳转均会改写回反代地址（查询串同步脱敏）；`https://` 跳转或指向其他主机/端口的跳转不会被改写。
- 与 GENA 事件一样，上游 DLNA 服务器必须能够路由访问 `--client-nic:8300`。

> `direct` 与 `relay` 都只处理带显式端口的 IPv4 地址；裸 IPv4 始终按默认规则替换。

### 端点、端口矩阵与内置限制

| 类别 | 说明 |
| --- | --- |
| **用户侧端点（`--server-nic:<server-port>`）** | `GET`/`HEAD` `/device.xml`、`/rootDesc.xml`、`/`（改写后的设备描述）；`/u/<base64url>`（SOAP 控制、媒体流、GENA `SUBSCRIBE`/`UNSUBSCRIBE`） |
| **上游侧端点（`--client-nic`）** | `--client-port` 上的 `NOTIFY /cb/<sid>`（GENA 回调）；`8300` 端口上的 `GET`/`HEAD /p/<token>/...`（仅 `--ip-port-mode relay` 时开启） |
| **防火墙：控制点 ↔ `--server-nic`** | UDP `1900`（或 `--ssdp-port`，含组播 `239.255.255.250`）；TCP `--server-port`（默认 `8200`）；出向 TCP 至控制点 GENA 回调端口；出向 TCP 至用户媒体端口（`relay` 模式） |
| **防火墙：`--client-nic` ↔ 上游 DLNA 服务器** | 出向 UDP 至 `--target-ssdp-port`（默认 `1900`）；出向 TCP 至上游 DLNA 服务器设备/媒体端口；入向 TCP 至 `--client-port`（GENA `NOTIFY`）；入向 TCP 至 `8300`（`relay` 模式） |
| **协议与资源上限** | 请求体上限 `4 MiB`（超限返回 `413`）；XML/文本响应与 GENA 回调上限 `8 MiB`；同时最多 `256` 个 GENA 订阅（超时上限 `Second-86400`，`CALLBACK` 必须匹配订阅者自身 IPv4）；监听 `< 1024` 特权端口需 root 或 `CAP_NET_BIND_SERVICE` 权限 |

## Docker 部署（配合 `init.py`）

`init.py` 是为通用 Python Docker 镜像编写的容器启动入口脚本：**该镜像在启动时默认会读取 `/app/init.py` 并自动执行**，仓库根目录同时提供了对应的 [`docker-compose.yml`](docker-compose.yml)。

### `init.py` 执行流程

1. 确定项目目录 `PROJECT_DIR`（默认为 `init.py` 所在目录，即 `/app`），检查目录下是否存在 `dlna-bridge.js`。
2. 读取必填环境变量 `TARGET`、`SERVER_NIC`、`CLIENT_NIC`，以及可选参数环境变量 `IP_PORT_MODE`、`ALLOW_IPS`、`DEVICE_NAME`、`DEBUG`、`EXTRA_ARGS`（兼容小写/中划线别名，如 `target`、`server-nic`、`client-nic`、`ip-port-mode`、`allow-ips`、`device-name`、`debug`、`extra-args`）。
3. 查找并准备 Bun 运行时：
   - 优先使用 `BUN_BIN` 或 `PATH` 中已有的 `bun` 可执行文件。
   - 若未安装且 `BUN_INSTALL` 允许（默认 `if-missing`），在 Linux 容器内自动准备 Bun（支持 `x86_64/amd64` -> `x64`、`aarch64/arm64` -> `arm64`，并自动识别 Alpine `/etc/alpine-release` 的 `musl` 构建）：
     - 若项目目录（如 `/app`）下存在预置的离线压缩包 `bun-linux-<arch>[-musl]*.zip`，优先校验压缩包内路径安全性后直接解压（无需 `SHASUMS256.txt`）；
     - 否则从 `BUN_BASE_URL` 下载指定版本压缩包与 `SHASUMS256.txt`，校验 SHA-256 后解压至 `BUN_DIR`（默认 `/tmp/bun`）。
4. 打印 Bun 版本后，将工作目录切换到 `PROJECT_DIR`，通过 `os.execvpe`（Windows 下为子进程）拉起：
   ```text
   bun <PROJECT_DIR>/dlna-bridge.js --target <TARGET> --server-nic <SERVER_NIC> --client-nic <CLIENT_NIC> [可选参数...]
   ```

### 环境变量说明

| 环境变量 | 是否必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `TARGET`（或 `target`） | 是 | - | 映射为 `--target` |
| `SERVER_NIC`（或 `server-nic`） | 是 | - | 映射为 `--server-nic` |
| `CLIENT_NIC`（或 `client-nic`） | 是 | - | 映射为 `--client-nic` |
| `IP_PORT_MODE`（或 `ip-port-mode`） | 否 | - | 映射为 `--ip-port-mode <取值>`（`direct` 或 `relay`） |
| `ALLOW_IPS`（或 `allow-ips`） | 否 | - | 映射为 `--allow-ips <IP列表>` |
| `DEVICE_NAME`（或 `device-name`） | 否 | - | 映射为 `--device-name <名称>` |
| `DEBUG`（或 `debug`） | 否 | `false` | 设为 `true`/`1`/`yes`/`on` 时追加 `--debug`（`false`/`0`/`no`/`off` 关闭） |
| `EXTRA_ARGS`（或 `extra-args`） | 否 | - | 额外透传给 `dlna-bridge.js` 的命令行参数（按 `shlex.split` 解析，如 `--server-port 8200 --name "[Bridge] "`） |
| `PROJECT_DIR` | 否 | `init.py` 所在目录（`/app`） | 项目文件目录，需包含 `dlna-bridge.js` |
| `BUN_BIN` | 否 | `bun` | 指定自定义 Bun 可执行文件路径或名称 |
| `BUN_INSTALL` | 否 | `if-missing` | 找不到 Bun 时的安装策略：`if-missing` / `true` / `false`（支持 `1` / `0`） |
| `BUN_VERSION` | 否 | `1.4.5` | 自动安装时使用的 Bun 版本号（格式如 `1.4.5`） |
| `BUN_DIR` | 否 | `/tmp/bun` | Bun 下载与解压缓存目录 |
| `BUN_BASE_URL` | 否 | `https://github.com/oven-sh/bun/releases/download` | Bun 发行版下载基地址（可替换为国内镜像源） |

> **提示**：专用环境变量已直接支持 `--ip-port-mode`、`--allow-ips`、`--device-name` 与 `--debug`；其余可选参数（如 `--server-port`、`--client-port`、`--ssdp-port`、`--rewrite-hosts`、`--name`、`--uuid` 等）均可通过 `EXTRA_ARGS` 透传给 `dlna-bridge.js`。

## 辅助工具：`tools/dlna-discover.js`

用于在指定网卡上发送 SSDP `M-SEARCH`（`ST: ssdp:all`）广播，快速探测局域网中可见的 DLNA 服务器及其 `LOCATION`、`ST`、`USN`、`SERVER` 信息：

```bash
# 默认网卡扫描，等待 3000ms
node tools/dlna-discover.js

# 指定出口网卡 IPv4 并延长超时至 5000ms
node tools/dlna-discover.js --interface 192.168.10.10 --timeout 5000
```

## 运行测试

项目内置了完整的端到端与安全测试套件 [`dlna-bridge.test.js`](dlna-bridge.test.js)（通过本地回环地址 `127.0.0.1` ~ `127.0.0.4` 模拟双网卡拓扑），涵盖：

- 启动参数与严格解析校验
- 探测失败指数退避重试策略
- 客户端与上游 DLNA 服务器握手、服务端与用户握手（含单播与组播 SSDP）
- SOAP `Browse` / `SetAVTransportURI`、媒体 `Range/206`、`/u/` 反向还原、GENA `SUBSCRIBE`/`NOTIFY`/`UNSUBSCRIBE`
- 全链路包源 IP 与文本隔离审计
- 上游 DLNA 服务器晚启动、断链下线与恢复重连
- 主机名尾点绕过防护、SSRF 防护、`--allow-ips` 白名单及 `--device-name` 覆盖

运行测试：

```bash
node --test dlna-bridge.test.js
# 或
node dlna-bridge.test.js
```

> **注意**：测试使用 `127.0.0.2`、`127.0.0.3`、`127.0.0.4` 绑定回环接口，在 Windows 与大多数 Linux 环境下可直接运行；在 macOS 上需先为 `lo0` 添加这些回环别名地址。

## 已知限制

- 仅代理 `http` 协议明文媒体与控制流，不处理 HTTPS、DTCP 或加密内容。
- 当前仅支持 IPv4 地址作为绑定网卡与目标主机。
- 上游 GENA 事件回调要求上游 DLNA 服务器能够路由访问到 `--client-nic` 所在 IP。
- 若上游 DLNA 服务器在 `DIDL-Lite` 中返回指向其他主机名的媒体链接，需通过 `--rewrite-hosts` 显式放行，否则会被屏蔽为 `/blocked`。
- `--ip-port-mode relay` 固定占用客户端网卡 `8300` 端口（与 `--client-port 8300` 互斥），且要求上游 DLNA 服务器能路由访问该地址；进程重启后既有播放链接立即失效。
- 用户媒体服务器若重定向到 `https://` 或其他主机/端口，反代不会改写该跳转，播放可能失败或暴露该跳转地址。
- Docker 的 `network_mode: host` 需在 Linux 宿主机上运行；Windows / macOS 上的 Docker Desktop 运行于虚拟机内，通常无法直接绑定宿主机物理双网卡 IP 与局域网 SSDP 组播，建议在这两类系统上直接用 Node.js 或 Bun 运行。

## 许可证

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](https://www.gnu.org/licenses/gpl-3.0.html)

本项目基于 **GNU 通用公共许可证第三版（GPL-3.0）** 发布。完整条款见 [GNU GPL v3 许可证文本](https://www.gnu.org/licenses/gpl-3.0.html)。
