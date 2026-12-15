# AGY Lab

简体中文 | [English](README.en.md)

AGY Lab 提供独立运行的 **Antigravity 桌面版** 与 **终端命令 `agy-lab`**，可在原生模型选择器和 Orchestrator 中接入第三方模型，并支持保存和切换多个 Google 与 ChatGPT 账号。

- **原生接入第三方模型**：支持 OpenAI 兼容 API 与 ChatGPT 订阅（实验性），可与官方模型同会话交替使用，支持推理档位、Fast / Ultra Fast 加速与单会话编排选择。
- **多账号与额度**：保存并手动切换多个 Google 和 ChatGPT 账号，在管理页及原生配额圆环查看额度。
- **隔离运行、按需同步**：桌面版拥有独立标识（`com.local.agy-lab`）、数据目录与 `agy-lab://` 回调，CLI 独立存放配置与会话；全局规则和 Skills 默认共享，对话、项目与全局 MCP 可按需开启同步。

> [!IMPORTANT]
> **云端会话不支持 Lab 添加的第三方模型。** Antigravity [Remote Agents](https://antigravity.google/docs/remote-agents/) 运行在 Google 服务器上，无法访问本机模型连接。

> [!WARNING]
> **非官方项目。** 与 Google、Antigravity、OpenAI 无官方关联。请基于自己合法取得的官方应用或 `agy` CLI 在本机构建副本，并自行确认相关许可、条款与账号风险。

---

## 下载

| 安装包 | 怎么选 |
| --- | --- |
| [桌面精简版 Lite](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-Installer-Lite.zip) | **纯本机开发首选**。含 Google 登录、ChatGPT 订阅与第三方 API；不含 SSH、WSL、RT 导入。 |
| [桌面标准版](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-Installer.zip) | 需要 **WSL 2** 或 **SSH 远程主机** 时选用（内嵌匹配版本的 Linux 语言服务）。 |
| [桌面 Google 导入版](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-Installer-Google-Import.zip) | 标准版 + 从 Refresh Token / JSON 备份导入 Google 账号。 |
| [独立 CLI 安装包](https://github.com/Fanch-hui/agy-lab/releases/latest/download/Antigravity-Lab-CLI-Installer.zip) | 终端命令 `agy-lab`，需官方 agy `1.5.25`–`1.5.31` 或 `1.5.16`，独立于桌面版。 |

---

## 快速开始

### 桌面版一键安装

先准备受支持版本的官方 Antigravity，将桌面 ZIP **完整解压**到可写目录后启动安装器：

| 系统 | 启动方式 | 默认安装位置 |
| --- | --- | --- |
| **macOS** | 双击 `Install.command`（需 Python 3.9+） | `~/Applications/Antigravity Lab.app` |
| **Windows x64 / ARM64** | 双击 `Install.cmd` | `%LOCALAPPDATA%\Programs\Antigravity Lab` |
| **Linux x64 / ARM64** | 在解压目录运行 `sh Install.command` | `~/.local/opt/Antigravity Lab` |

- 安装时可选界面模式：**原版英文（默认）**、**独立汉化（`antigravity-zh`）** 或 **Agy Powertools（带汉化）**。
- 常用入口：侧边栏 **AGY Lab → 账号与模型 / 环境与工具**（Powertools 模式为 **Powertools → 账号与模型 / 设置 → AGY Lab**）。
- 更新：点击菜单中的 **检查更新…**，自动保留当前界面模式。
- 切换 Google 账号请使用管理页的 **添加账号** / **切换**，**切勿使用主窗口自带的退出登录**。

### 独立 CLI `agy-lab`

准备 [官方 agy CLI](https://github.com/google-antigravity/antigravity-cli/releases)、Python 3.9+ 和 Node.js 22+，完整解压 CLI 安装包并在含 `INSTALL-CLI.txt` 的目录执行：

```sh
# macOS / Linux（Windows 请用 py -3 scripts/install_cli.py）
python3 scripts/install_cli.py

agy-lab init                      # 生成示例配置 ~/.agy-lab-cli/connections.json
agy-lab models                    # 查看模型
agy-lab --model MODEL_ID          # 启动对话（local 模式免登录 Google）
agy-lab mode google               # 切换 Google 登录模式（切回用 mode local）
```

更新运行 `agy-lab update --check` / `agy-lab update`。完整命令（ChatGPT 订阅、速度档位、便携版、远控、请求清单与错误导出）见 [CLI 文档](docs/cli.md)。

---

## 支持范围

| 平台 / 形态 | 支持的官方原版版本 | 状态 |
| --- | --- | --- |
| **macOS Apple Silicon** | `2.35.1`–`2.40.0`、`2.41.1` | 已实机验收 |
| **macOS Intel** | `2.36.0`–`2.40.0`、`2.41.1` | 已验构建与 Rosetta 启动，登录待实机验收 |
| **Windows x64** | `2.35.1`–`2.40.0`、`2.41.1` | 已验构建与未登录启动，登录后待验收 |
| **Windows ARM64** | `2.39.0`–`2.40.0`、`2.41.1` | 实验性（待真机验收） |
| **Windows WSL 2** | x64：`2.36.0`–`2.40.0`、`2.41.1`；ARM64：`2.39.0`–`2.40.0`、`2.41.1` | 实验性（标准版 / Google 导入版，ARM64 待真机验收） |
| **Linux x64** | `2.36.0`–`2.40.0`、`2.41.1` | 实验性（已验构建与无头启动） |
| **Linux ARM64** | `2.39.0`–`2.40.0`、`2.41.1` | 实验性（待真机验收） |
| **SSH 远程主机** | Linux x64：`2.36.0`–`2.40.0`、`2.41.1`；ARM64：`2.39.0`–`2.40.0`、`2.41.1` | 实验性（待真机验收） |
| **独立 CLI `agy-lab`** | `1.5.16`、`1.5.25`–`1.5.31` | `local` 全平台；`google` 模式支持 macOS ARM64 / Windows x64、ARM64 / Linux x64 (glibc)、ARM64 (glibc / musl) |

状态栏所述既有实机和启动验证来自 `2.39.0` 或更早版本。`2.40.0` 和 `2.41.1` 已完成六个平台的构建，真实账号、界面及各平台功能仍待用户验收。安装器暂不支持 `2.40.1` 和 `2.41.0`。

---

## 详细文档

| 文档 | 内容 |
| --- | --- |
| [桌面版使用与同步指南](docs/desktop.md) | 接入 API / ChatGPT 订阅、速度与推理档位、Orchestrator、多账号、代理、缓存与诊断、隔离与同步、Powertools 与插件 |
| [独立终端命令 `agy-lab`](docs/cli.md) | 便携安装、`connections.json`、ChatGPT 订阅与额度、Google 模式与远控、导出请求清单与错误 |
| [远程工作区（WSL / SSH）](docs/remote.md) | WSL 2 NAT 穿透、SSH 主机要求、开关选项、工作方式与已知限制 |
| [本地构建、打包与常见问题](docs/build.md) | macOS / Windows / Linux 构建命令、AppArmor 沙箱、维护者打包脚本、测试与 FAQ |
| [安全说明](SECURITY.md) | 凭据保护边界与漏洞反馈 |

---

## 社区与许可证

- **社区**：欢迎到 [LINUX DO](https://linux.do) 交流体验、反馈问题与分享配置。
- **许可证**：本项目自有源码采用 [MIT 许可证](LICENSE)。Antigravity、Electron、`antigravity-zh`、`agy-powertools` 与 `agy-context-speed` 仍各自遵循原有授权条款。
