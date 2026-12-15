# 本地构建、打包与常见问题

[← 返回 README](../README.md) | [English](en/build.md)

## 通用准备

需要 **Python 3.9+**、**Node.js 22.12+** 和 `@electron/asar`：

1. 在仓库根目录运行 `npm ci` 安装锁定版本的构建工具（或使用 `PATH` 中全局安装的 `asar`）。
2. 从 [Electron 44.9.1 官方发行页](https://github.com/electron/electron/releases/tag/v44.9.1) 下载对应平台的 Electron ZIP 与 `SHASUMS256.txt` 放入 `build/source/`，将校验清单重命名为 `electron-44.9.1-SHASUMS256.txt`。
3. 按下方平台命令构建。已有产物不会被覆盖；需并排构建时用 `--output` 指定 `dist/` 下其他路径。界面扩展参数（`--zh` / `--powertools`）见[界面模式与可选扩展](desktop.md#界面模式与可选扩展)。

---

## 官方 Linux 配套下载

以下 x64 原件用于 Windows WSL 2、SSH 远程主机或 Linux x64 桌面构建：

| 版本 | Linux x64 语言服务（WSL / SSH 用） | Linux x64 桌面原版包 |
| --- | --- | --- |
| `2.41.1` | [language_server-linux-x64](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.41.1-6030960702128128/unsigned/language_server-linux-x64) | [Antigravity.tar.gz](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.41.1-6030960702128128/linux-x64/Antigravity.tar.gz) |
| `2.40.0` | [language_server-linux-x64](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.0-5902526466359296/unsigned/language_server-linux-x64) | [Antigravity.tar.gz](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.0-5902526466359296/linux-x64/Antigravity.tar.gz) |
| `2.39.0` | [language_server-linux-x64](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.39.0-6460267027103744/unsigned/language_server-linux-x64) | [Antigravity.tar.gz](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.39.0-6460267027103744/linux-x64/Antigravity.tar.gz) |
| `2.38.0` | [language_server-linux-x64](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.38.0-4725664708952064/unsigned/language_server-linux-x64) | [Antigravity.tar.gz](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.38.0-4725664708952064/linux-x64/Antigravity.tar.gz) |
| `2.37.0` | [language_server-linux-x64](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.37.0-6712985268387840/unsigned/language_server-linux-x64) | [Antigravity.tar.gz](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.37.0-6712985268387840/linux-x64/Antigravity.tar.gz) |
| `2.36.0` | [language_server-linux-x64](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.36.0-5596661662220288/unsigned/language_server-linux-x64) | [Antigravity.tar.gz](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.36.0-5596661662220288/linux-x64/Antigravity.tar.gz) |

ARM64 `2.41.1`：[Linux ARM64 语言服务](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.41.1-6030960702128128/unsigned/language_server-linux-arm64) · [Linux ARM64 桌面原版包](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.41.1-6030960702128128/linux-arm/Antigravity.tar.gz)。

ARM64 `2.40.0`：[Linux ARM64 语言服务](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.0-5902526466359296/unsigned/language_server-linux-arm64) · [Linux ARM64 桌面原版包](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.0-5902526466359296/linux-arm/Antigravity.tar.gz)。

ARM64 `2.39.0`：[Linux ARM64 语言服务](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.39.0-6460267027103744/unsigned/language_server-linux-arm64) · [Linux ARM64 桌面原版包](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.39.0-6460267027103744/linux-arm/Antigravity.tar.gz)。

---

## 各平台构建

### macOS

需要带有效 Google 签名的官方 Antigravity（Apple Silicon 默认 `/Applications/Antigravity.app`）：

```sh
# 基础构建（输出至 dist/Antigravity Lab.app）
python3 scripts/build_app.py --source /Applications/Antigravity.app

# 附带 x64 与 ARM64 SSH 服务（需与原版版本匹配）
python3 scripts/build_app.py --source /Applications/Antigravity.app --linux-server /path/to/language_server-linux-x64 --linux-server-arm64 /path/to/language_server-linux-arm64
```

脚本自动校验原版签名与 Electron 压缩包，并对启动器与语言服务进行本地签名。构建 Intel 版时将 `--source` 指向官方 Intel dmg 中的 `Antigravity.app`，并在 `build/source/` 放入 `electron-v44.9.1-darwin-x64.zip`（脚本按源应用架构自动匹配，支持 Apple Silicon 与 Intel 互相交叉构建）。

### Windows x64 / ARM64

需要对应架构的原版 Windows Antigravity 安装目录；ARM64 支持 `2.39.0`、`2.40.0` 和 `2.41.1`。输出免安装目录 `dist\Antigravity Lab\`：

```powershell
# 基础构建
python scripts\build_app.py --source "$env:LOCALAPPDATA\Programs\antigravity"

# 附带 WSL / SSH 支持
python scripts\build_app.py --source "$env:LOCALAPPDATA\Programs\antigravity" --linux-server C:\path\to\language_server-linux-x64

# ARM64 WSL / SSH（也可同时附带 --linux-server 指定 x64 SSH 服务）
python scripts\build_app.py --source "$env:LOCALAPPDATA\Programs\antigravity" --linux-server-arm64 C:\path\to\language_server-linux-arm64

# 可选：额外校验官方 NSIS 安装包的 Google LLC 签名与版本一致
python scripts\build_app.py --source C:\path\to\antigravity --installer C:\path\to\Antigravity-x64.exe
```

- **校验机制**：已安装的 `Antigravity.exe` 和 `language_server.exe` 为 `NotSigned`（官方 NSIS 安装包本身具 Google LLC 签名），构建按版本登记哈希核验 `resources\app.asar`、`resources\bin\language_server.exe` 及 `resources\app.asar.unpacked` 的确定性树哈希，并校验 ASAR 版本与补丁锚点；`resources\bin\` 下出现未登记的 `.exe` / `.cmd` / `.bat` / `.ps1` / `.js` 时中止构建。`--installer` 仅显式传入时检查，不自动寻找。
- **证书与隔离**：若补丁后语言服务存在失效尾部 PE 证书块，构建会自动移除并清零 PE 校验和。成品含独立数据目录、Windows 凭据隔离、`agy-lab://` 回调、系统托盘入口与 `com.local.agy-lab` AppUserModelID。
- **跨平台构建**：仅依赖 Python 与 `asar`，也可在 macOS 上对原版 Windows 目录直接构建（不带 `--installer`），输入哈希计算结果一致。

### Linux x64 / ARM64（实验性）

无需安装或启动原版。将上方下载的 `Antigravity.tar.gz`、对应架构的 `electron-v44.9.1-linux-{x64,arm64}.zip` 与重命名后的校验清单放入 `build/source/` 后构建。桌面版自带本机架构服务；SSH 到另一架构时额外传入 `--linux-server`（x64）或 `--linux-server-arm64`。输出免安装目录 `dist/Antigravity Lab/`，不生成 deb / rpm / AppImage：

```sh
tar -xzf build/source/Antigravity.tar.gz -C build/source
python3 scripts/build_app.py --source build/source/Antigravity-x64
"dist/Antigravity Lab/Antigravity Lab"
```

ARM64 解压后将 `--source` 指向 `Antigravity-arm64`。在 macOS 上也可用同一入口交叉构建并指定输出路径：

```sh
python3 scripts/build_app.py --source build/source/Antigravity-arm64 --output "dist/linux-arm64/Antigravity Lab"
```

- **启动器、数据与卸载**：首次启动自动更新 `~/.local/share/applications/com.local.agy-lab.desktop`（或 `$XDG_DATA_HOME/applications/`）并通过 `xdg-mime` 注册 `agy-lab://`（不改原版启动器与 `antigravity://`；目前显示通用图标；移动目录后运行一次新路径的可执行文件即可更新）。右键启动器可打开 **账号与模型连接…**、**显示云端请求清单** 或 **导出错误信息…**。数据默认位于 `~/.config/AGY Lab/`（或 `$XDG_CONFIG_HOME/AGY Lab/`）。卸载时删除成品目录、`com.local.agy-lab.desktop` 及（可选）数据目录。
- **Ubuntu 24.04 等系统的 Chromium 沙箱（AppArmor）**：若启动报 `No usable sandbox` 或 `Operation not permitted`，请检查内核日志 AppArmor 拒绝记录及 `sysctl kernel.apparmor_restrict_unprivileged_userns`。构建保留官方 `chrome-sandbox` 的普通执行权限，不提权或设 SUID；**不要用 `--no-sandbox` 或全局关闭限制**。管理员可按 [Chromium 官方说明](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md) 为可信且普通用户不可写的绝对路径添加含 `userns,` 的 AppArmor 配置；或在完全由 root 管理、普通用户不可写的目录中，确认 `chrome-sandbox` 来自已核验 Electron ZIP 后设为 `root:root`、权限 `4755`（切勿在可写便携目录设置 SUID）。

---

## 打包一键安装包（维护者）

在仓库根目录运行：

```sh
python3 scripts/package_installer.py --output dist/installers/Antigravity-Lab-Installer.zip
python3 scripts/package_installer.py --google-import --output dist/installers/Antigravity-Lab-Installer-Google-Import.zip
python3 scripts/package_installer.py --no-ssh --output dist/installers/Antigravity-Lab-Installer-Lite.zip
python3 scripts/package_cli_installer.py --output dist/installers/Antigravity-Lab-CLI-Installer.zip
```

- **中文与 Powertools 资源**：默认内嵌仓库旁 `agy汉化补丁`（或 `AGY_LAB_ZH_PROJECT` / `--zh-project`）与 `build/source/agy-powertools`（或仓库旁 `agy-powertools`、`AGY_LAB_POWERTOOLS_PROJECT` / `--powertools-project`，可加 `--no-powertools` 省略）。发布包仅接受已登记摘要的 Powertools 源码，同次发布的三个桌面包须统一内嵌或省略；本地 `--powertools <目录>` 构建仍可使用自选检出。发布打包用 `--zh-compatible` 列出已验证独立汉化的原版版本（安装器与更新清单共用）。
- **SSH 语言服务**：标准版与 Google 导入版需要 `build/source/linux-server-2.41.1/language_server-linux-x64`（或 `AGY_LAB_LINUX_SERVER` / `--linux-server`）；如有同版本 `language_server-linux-arm64`，默认一并内嵌，也可通过 `AGY_LAB_LINUX_SERVER_ARM64` / `--linux-server-arm64` 指定。均按登记哈希核验；精简版传 `--no-ssh`。
- **Google RT / JSON 导入配置**：默认构建不启用（界面隐藏入口）。需要时将获准随桌面应用分发且与 RT 签发/原生续期一致的 Google **installed** 客户端 JSON 放入 `build/source/google-oauth-client.json`（或 `AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE`），打包时加 `--google-import`。

---

## 运行测试

```sh
npm test                                    # 自动化测试（需访问 127.0.0.1，无需原版或真实账号）
python -m unittest discover -s test -v      # Python 单元测试（PE/ELF 补丁与输入校验，无需安装包或 PowerShell）
```

真实登录、界面交互与 Orchestrator 交接需手动验收。

---

## 常见问题

- **升级官方 Antigravity 后构建失败**：本项目严格校验受支持版本、输入哈希与补丁锚点，不保证自动兼容新版。请使用受支持版本或等待适配，不要跳过校验。
- **macOS 提示「应用无法验证」**：Lab 是本机构建、临时（ad-hoc）签名的副本，不是 Google 签名或 Apple 公证版本。确认源文件与构建过程可信后按 macOS 提示处理，不要关闭系统全局安全检查。
- **切换 Google 账号后无法切回原账号**：请勿点击主窗口自带的「退出登录」，它会令 Google 直接作废凭据；始终通过 **账号与模型** 中的 **添加账号** / **切换** 操作。
