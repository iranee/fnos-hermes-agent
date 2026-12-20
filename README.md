# Hermes Agent for fnOS

[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](LICENSE)
[![Platform: fnOS](https://img.shields.io/badge/Platform-fnOS-green.svg)]()
[![Arch: x86_64 | arm64](https://img.shields.io/badge/Arch-x86__64%20%7C%20arm64-orange.svg)]()

Hermes Agent 是专为适配飞牛 NAS（fnOS）的 AI 助手应用，通过原生`fpk` 应用中心部署。采用基于 Node.js 的 Monitor 服务进行进程管理，提供基于 Web 的控制面板用于配置和对话交互。
## 新版亮点

新版的对话页换成了 Hermes 上游官方 WebApp，管理面板负责配置、服务、更新和数据备份。

- **备份与恢复**：在「备份」页热备份聊天记录、记忆、技能、设置和工作区等数据到 NAS 共享目录，不停止 Gateway。备份后校验完整性，恢复前再次校验并保留当前数据的保险备份。
- **外部访问与远程连接**：在「设置」里开启后，手机和电脑可直接登录 WebApp，不必先进入 fnOS 桌面。支持 Hermes 远程网关的客户端也能连接。可选择所有网卡或指定地址，适合局域网使用，也可配合已配置好的 Zerotier 或 Tailscale 等私有网络远程访问。
- **官方 WebApp**：「对话」页内嵌的就是上游官方 WebApp，源码固定到上游的版本标签和提交。界面和交互跟上游一致，本项目只补了手机触屏适配，并关掉了它自带的更新入口。
- **文件夹共享**：可手动给 Hermes 共享文件夹权限，也可对话里可以让Hermes打开文件夹选择器，授权新的文件夹。
- **访问保护**：从管理面板进入 WebApp 时，请求核对 fnOS 管理员身份；从外部入口直接进入时，使用单独设置的用户名和密码登录。Gateway 内部通信端口仍只在本机使用。
- **打开更快**：WebApp 在运行时，面板会在后台先加载对话页，点「对话」就能直接用。在同一个浏览器标签页里重开面板，会沿用上次的登录，新开标签页会自动重新登录一次。
- **手机适配**：模型选择里的搜索框、收藏星标和关闭按钮按触屏重新调整过，轻点就能操作。
- **连接更稳**：网络短暂切换或手机切到后台时，面板先保留上一次的服务状态。
- **更新跟进**：更新页可选稳定版，也可以开启「同步上游提交」跟随上游 main 分支，并显示本机落后多少个提交。注意 main 分支不是正式发布版。


## 功能特性

* 支持多通讯渠道接入（微信、QQ 机器人、飞书、WhatsApp、Telegram），网页内扫码绑定，渠道独立启停
* 支持网页端对话（内嵌官方 WebApp），支持完整的 Markdown 输出
* 支持对话传入图片、文件供AGENT分析
* 支持模型回退机制，主模型故障时自动切换备用模型，保障服务连续性
* 可以同时在多个窗口提问，回复超时会自动提醒，在新窗口打开的对话也会继续接收回复

### 环境要求

- 设备架构：支持 x86_64（Intel/AMD）和 ARM（aarch64）
- 可用存储空间：约 1GB（含 Python 依赖包和缓存）
- 依赖项：fnOS 官方 Node.js v26 或更新版本（安装时由应用中心自动处理）
- 网络：安装/升级时需联网下载 Python 运行时与依赖包

### 安装步骤

1. 在飞牛应用中心添加第三方源或直接上传 `.fpk` 安装包
2. 等待安装完成，桌面出现应用图标
3. 点击图标打开控制面板
4. 在「模型」页选择模型供应商并填入 API Key
5. 在「对话」页即可进行对话（WebApp 随应用自动启动）

应用启动后自动监听内部端口，无需手动配置网络，通过应用中心的快捷入口进入。

## 目录结构

下面列出应用的典型目录，实际路径以本机配置和备份页显示为准。

```
/var/apps/hermes-agent/home/data/   # TRIM_PKGHOME/data：用户数据与私有运行环境
├── config.yaml                    # 模型、通讯、WebApp 等配置
├── .env                           # API Key、账号等敏感配置
├── state.db                       # 对话等状态数据库
├── sessions/                      # 会话文件
├── memories/                      # 记忆文件
├── skills/                        # 用户技能与随包技能
├── cron/                          # 定时任务
├── profiles/                      # 多套配置及各自的业务文件，按需生成
├── workspace/                     # 工作区文件（报告、代码等）
├── logs/                          # Hermes 网关等服务日志
├── SOUL.md                        # 用户使用的系统提示词
├── AGENTS.md                      # 用户使用的执行规则
├── .backup-state/                 # 本机备份任务状态与操作锁，不纳入数据备份
│   └── backup-job.json            # 任务状态的权威记录
├── .state-db-backups/             # 恢复前的独立数据库副本，不纳入数据备份
│   └── YYYY/MM/
│       └── state-<日期时间>-<任务UUID>.db
├── packaged-kernels/              # 完整包解开的持久源码，不纳入数据备份
│   ├── active.json                # 当前随包源码选择
│   └── <提交号>/
│       ├── kernel.json            # 源码身份与校验描述
│       └── src/                   # Hermes 源码、WebApp 与 Dashboard
├── .hermes-src/                   # 构建更新环境后的 Git 源码，可选
│   ├── active.json                # 当前 Git 源码选择
│   └── <源码编号>/src/            # 独立源码与其运行工具
├── venv/                          # Python 虚拟环境，不纳入数据备份
│   └── bin/                       # python3、hermes 等入口
├── python/                        # 私有 CPython 3.14，不纳入数据备份
├── bin/uv                         # 私有 uv 包管理器，不纳入数据备份
├── node/                          # 私有 Node（需要时安装），不纳入数据备份
└── .uv-cache/                     # 下载缓存，不纳入数据备份
------------------------------------------------------------------------
/var/apps/hermes-agent/            # 应用运行目录
├── target/                        # TRIM_APPDEST：程序本体，升级整体替换
│   ├── server/                    # 引导进程、面板服务与备份等模块
│   │   ├── boot.js                # 面板 Unix socket 的入口
│   │   └── monitor.js             # 管理接口与服务调度
│   ├── ui/                        # 控制面板静态文件
│   ├── config/                    # 引导配置与默认规则模板
│   ├── hermes-kernel/             # 完整包内的源码归档；升级包不含
│   │   ├── hermes-src.tar.gz
│   │   └── archive.json           # 归档身份与校验信息
│   ├── tui/                       # 终端界面资源
│   ├── lib/                       # x64 / arm64 私有兼容库
│   └── hermes-agent.sock          # 面板 Unix socket（运行时生成）
├── home/                          # → /vol1/@apphome/hermes-agent（data/ 所在位置）
└── var/                           # → /vol1/@appdata/hermes-agent（运行时数据，升级保留）
    ├── app.pid                    # Monitor 进程 PID
    ├── gateway.pid                # Gateway 进程 PID
    ├── dashboard.pid              # Dashboard 进程 PID
    ├── monitor.token              # API 认证令牌
    ├── monitor.log                # Monitor 运行日志
    └── info.log                   # 安装/启停日志
------------------------------------------------------------------------
/var/apps/hermes-agent/shares/hermes-agent/                # fnOS 配置的 hermes-agent 应用共享目录
├── backups/                                               # 普通备份与恢复前的保险备份
│   └── YYYY/MM/
│       ├── hermes-backup-<时间戳>-<UUID>.zip
│       ├── hermes-backup-<时间戳>-<UUID>.zip.json          # 签名校验记录
│       └── hermes-backup-<时间戳>-<UUID>.zip.details.json  # 明细与脱敏日志
└── .backup-state/
    └── backup-job.json                                    # 共享任务状态副本，不替代本机记录
```

> `vol1` 为示例，实际卷号由安装时选择的存储空间决定。业务文件及备份目录按使用情况生成，并非每台设备都会具备全部项目；共享根以备份页显示为准。以上目录清单不代表备份会原样保存整个 `data`，源码、运行环境、缓存和内部保护文件等会被排除。

### 备份与恢复

- 在「备份」页保存聊天、记忆、技能、设置和工作区等数据，不包含源码、运行环境和缓存。当前仅支持官方 Hermes 0.23.5 及以上，旧内核请到「更新」页升级。
- 备份按年、月存入共享目录，旧备份不自动删除。另存时请一起保留 ZIP 及其两份 JSON 记录。
- 恢复前先保留当前数据库和保险备份，再替换同名业务文件；其他文件不删除，内核不回退。停服后恢复失败会保持暂停，不自动还原。
- 备份含密码和 API Key，未加密，请勿公开上传。

## 进程架构

```
应用启动脚本 → Monitor 
                │
                ├─► Unix socket: /var/apps/hermes-agent/target/hermes-agent.sock
                │                 └─► 控制面板前端 (app/ui/index.html) / 官方 WebApp
                │
                ├─► HTTP 代理 → Hermes Gateway (:8642)
                │                └─► 模型供应商 API / WS 消息通道
                │
                └─► Dashboard (:9119，按需手动启动)
```

### 服务启停

应用生命周期由 fnOS 统一管理。控制面板可见状态包括：运行中、已停止、启动中。支持在控制面板「概览」页查看进程状态，并提供停止/重启 Gateway、停止 WebApp、启动 Dashboard 等按钮。所有操作均由后台进程管理接口统一调度，避免端口冲突和资源泄漏。应用整体的启动与停止仍在应用中心操作。

### 端口说明
- 启动时会探测端口，如果默认端口**8642**被占用，Gateway 改用**28642**。Dashboard 固定使用**9119**
- **8642** — Hermes Gateway 通信端口（内部使用，不对外暴露）
- **9119** — Dashboard 仪表板端口（本地回环访问）

## 架构设计

控制面板通过基于 HTTP 的 Node.js 服务器（Monitor）通信，该服务器监听 Unix socket（`/var/apps/hermes-agent/target/hermes-agent.sock`）。消息被代理至端口 8642 上的 Hermes Gateway 进程。Python 虚拟环境使用 `uv` 作为包管理器，依赖项在安装时从 PyPI 镜像源拉取（阿里云镜像优先，失败时改用官方 PyPI，uv 与 Python 运行时也优先走国内镜像，GitHub 作为备用），所有下载均按固定 SHA256 校验。

监控令牌（Token）位于 `/vol1/@appdata/hermes-agent/monitor.token`，首次启动时生成随机字符串并持久保存，之后的启动复用同一令牌，前后端通过此令牌鉴权。所有面板请求都要求 fnOS 管理员身份，写操作（配置修改、进程重启）还必须携带有效令牌，只读查询（状态、日志）不需要令牌。

## 更新

检查最新版本：在控制面板「更新」页点击「检查更新」，从 GitHub Release 获取 Hermes 内核最新版本，对比当前版本号后发现新版本即可点击「更新 Hermes」升级（首次使用需先点「构建更新环境」，构建期间会短暂停用服务，用户数据保留）。

## 截图
![](/preview/monitor.webp)
![](/preview/chat.webp)
![](/preview/list-model.webp)
![](/preview/channels.webp)
![](/preview/setting.webp)
![](/preview/backup.webp)
![](/preview/update.webp)
![](/preview/dashboard-chat.webp)

### QQ 交流群
![](/preview/qq.webp)

## Starchart
![Star History Chart](https://api.star-history.com/svg?repos=iranee/fnos-hermes-agent&type=Date)
