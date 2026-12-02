# 开工吧（EnvSetup）

macOS、Windows 与 Linux 上的开发环境配置桌面应用。内置 Node.js、Java、Python、Git、MySQL、Redis、Maven 七套模板，负责版本选择、下载安装、环境变量持久化、环境检测与清理，并用内容寻址快照支撑失败回滚。

界面名称“开工吧”，包名与仓库名为 `EnvSetup`，当前版本 `0.3.0`。支持 macOS（x64 / arm64）、Windows（x64）与 Linux（x64）。Linux 首批构建与真实安装 CI 使用 Ubuntu 22.04；Linux arm64 会在预检阶段阻断。

## 能力概览

- 七套内置模板，每套提供“直接安装”和“包管理器”两类安装流
- 预检前置：平台/架构、路径可写性、运行时依赖、网络可达性、已有环境、提权需求
- 任务状态：`draft`、`ready`、`running`、`succeeded`、`failed`、`partially_succeeded`、`cancelled`、`paused`（`prechecking` 已在类型中预留）
- 前端、Java、Python 组合套装与自由搭配，支持保存、导入和导出自定义套装
- 安装前预览路径、环境配置和冲突，确认后才开始；空间与耗时明确标为估算
- 命令级实时进度与可展开日志，日志统一脱敏后落盘
- 下载阶段支持暂停与校验后的断点续传，安装期间退出前等待任务停止
- 完成工作台保存最近检测结果；重新验证、回滚和卸载后同步实际环境状态
- 环境管理列出本应用记录的版本，支持切换默认版本、配置升级、更新 Homebrew/Scoop 包及单项卸载（数据库数据默认保留）
- 安装后验证通过才持久化环境变量；macOS 写 shell profile 托管块，Windows 写用户环境变量
- 快照与回滚：SHA-256 内容寻址存储、引用计数 GC、按任务追踪路径的部分/全量回滚
- 清理：识别已有环境，调用官方卸载命令或删除受控路径，清理前自动备份
- MySQL / Redis：初始化数据目录、启动服务、连接验证、登录自启与停启控制
- 插件导入：从目录或 zip 导入本地插件，导入后立即参与预检、执行与回滚
- 中英文界面，默认中文；内置新手知识页，按当前平台优先展示命令示例

## 快速开始

需要 Node.js 20 或 22，以及可正常下载 Electron 二进制的网络环境。

```bash
npm install
npm run dev      # 开发模式，默认 dry-run
npm run build    # 构建 out/
npm run pack     # 构建并生成未打包目录（调试用）
npm run dist     # 构建并生成安装包
```

开发模式只生成安装计划，不执行真实命令。需要真实验证时显式覆盖：

```bash
ENVSETUP_REAL_RUN=1 npm run dev   # 强制 real-run
ENVSETUP_REAL_RUN=0 npm run dev   # 显式 dry-run
```

`npm run dist` 产出 DMG / ZIP（macOS）、NSIS / Portable（Windows）与 AppImage / DEB（Linux x64），版本号、平台和架构都会写进产物名。

Linux AppImage 添加可执行权限后运行；DEB 通过发行版的安装器或 `sudo apt install ./EnvSetup-<version>-linux-x64.deb` 安装。包格式安装的是桌面应用，工具安装方式和数据库数据目录在应用内分别选择。

### Linux 安装方式与依赖

| 工具    | Linux 直接安装                          | Linux 管理器安装                                         |
| ------- | --------------------------------------- | -------------------------------------------------------- |
| Node.js | nodejs.org Linux 归档，含 SHA-256 校验  | nvm                                                      |
| Java    | Temurin Linux JDK，按选定版本下载       | SDKMAN                                                   |
| Python  | python.org CPython 源码，编译到用户目录 | Miniconda Linux 安装器                                   |
| Git     | kernel.org 上游源码，编译到用户目录     | apt                                                      |
| MySQL   | MySQL Linux glibc 2.28 归档             | Ubuntu `mysql-server-core-8.0` / `mysql-client-core-8.0` |
| Redis   | 上游源码编译                            | apt `redis-server`                                       |
| Maven   | Apache 官方归档                         | apt `maven`                                              |

apt 流使用发行版仓库版本，界面隐藏不生效的补丁版本字段。MySQL core 包提供二进制，由应用以当前用户、独立数据目录启动实例；已有包会记录基线，任务回滚保留安装前就存在的包。其他发行版可使用对应的官方归档或源码安装流；apt 流需要相应仓库提供所列包。

普通安装需要 `bash`、`sh`、`curl`、`tar`、`unzip`、`xz`。Git / Redis / Python 源码安装还需要编译器与开发库，Ubuntu 可准备：

```bash
sudo apt install build-essential pkg-config curl unzip xz-utils gettext \
  libssl-dev zlib1g-dev libbz2-dev libreadline-dev libsqlite3-dev \
  libffi-dev liblzma-dev libgdbm-dev libncurses-dev uuid-dev tk-dev \
  libcurl4-openssl-dev libexpat1-dev libaio1 libnuma1
```

Node、Java、Python 等直装目录位于 `~/.local/share` 的工具子目录，nvm / SDKMAN / Conda 分别使用 `~/.nvm`、`~/.sdkman`、`~/miniconda3`；数据库数据默认使用 `$XDG_DATA_HOME` 或 `~/.local/share` 下的 `MySQL` / `Redis`。环境变量写入 `~/.bashrc`、`~/.profile`、`~/.zshrc` 的插件托管块。提权通过桌面 `pkexec` 授权，数据库登录自启使用用户级 systemd。

### CI 与测试

- `Checks` 在 Ubuntu 22.04、macOS、Windows 执行单元/集成测试、类型检查、lint、桌面 E2E 和打包应用启动测试；Ubuntu 同时生成 AppImage / DEB 作为 Actions 产物。
- `E2E Real Install` 与标签发布流程增加 Ubuntu 的七工具双版本矩阵，验证真实安装、环境清理、重装与回滚；包管理器安装按发行版版本断言。
- 打包 E2E 强制使用打包后的可执行文件并检查 `app.isPackaged`，Linux 通过 Xvfb 提供显示器。新增测试覆盖 Linux 下载源、路径、shell 配置、平台/架构预检、apt 基线与 systemd 自启。
- 推送 `v*` 标签后，发布流程等待安装和打包 E2E 完成，再将三个平台的包上传到 GitHub Releases。

本次 Linux 适配的构建、真实安装和测试仅安排在 CI 执行；本机只做静态校验，运行结果以对应 Actions 记录为准。

## 使用流程

1. 选择开发套装或自由搭配工具，调整版本、安装方式和目录；可保存为个人套装
2. 点击检查并查看安装影响预览，处理阻断项；确认计划或警告后再安装
3. 主进程保存快照，按依赖顺序安装；下载可暂停，重试会复用缓存和有效的部分下载
4. 安装后逐项验证并应用环境变量，在完成工作台重新检测、复制命令、打开目录或终端
5. 失败时查看故障分类、处理建议与回滚点；需要清理已有环境时先清理再重装
6. 在环境管理中查看记录的版本、设置默认版本、配置其他版本、更新管理器包或卸载所选安装

## 架构

三层结构：模板声明可配置项，任务编排执行，插件实现具体安装逻辑。

```
fixtures/templates/*.json   模板：字段、默认值、约束、绑定插件
        ↓
src/main/core/task.ts       任务：状态机、顺序执行、进度与持久化
        ↓
src/main/plugins/*.ts       插件：check → prepare → install → verify
```

模板字段使用 `<prefix>.<field>` 形式，例如 `node.nodeVersion`；执行前按插件前缀裁剪参数，插件只会收到自己的字段。模板路径中的 `~` 与相对路径统一按用户主目录展开，不依赖进程工作目录。

插件可选实现 `check`、`prepare`、`install`、`verify` 四个阶段。`install` 返回 `installed_unverified`，只有 `verify` 通过才会把状态推进到 `verified_success` 并应用环境变量；失败任务可以只重试单个插件。

### 执行模式

由 `src/main/core/executionMode.ts` 统一解析，环境变量优先级最高：

| 条件                  | 模式     |
| --------------------- | -------- |
| `ENVSETUP_REAL_RUN=1` | real-run |
| `ENVSETUP_REAL_RUN=0` | dry-run  |
| 未设置，`npm run dev` | dry-run  |
| 未设置，打包产物      | real-run |

### 预检

`buildRuntimePrecheckInput` 收集机器事实，`runPrecheck` 只做纯映射，不产生副作用，因此结果可缓存、可重放。

| 级别  | 检查项                                                                       |
| ----- | ---------------------------------------------------------------------------- |
| block | 平台不支持、架构不支持、目标路径不可写、插件依赖缺失、版本不兼容、网络不可达 |
| warn  | 检测到已有环境、需要提权、Windows SDKMAN 缺少 Git Bash                       |

预检会实际访问文件系统、运行 `java -version` 等轻量命令，并对模板依赖的下载目标做 HEAD 探测（失败回退 GET 并立即取消响应体）。设置 `ENVSETUP_SKIP_NETWORK_CHECKS=1` 可跳过网络探测。

### 快照与回滚

- 任务开始前对插件独占路径创建自动快照；清理前另建 `cleanup-backup` 快照
- 文件内容按 SHA-256 存入 `objects/<前两位>/<其余>`，相同内容只存一份，删除快照时按引用计数回收
- 快照同时记录普通文件、目录、符号链接、shell 配置和进程环境变量
- 失败任务按快照类型与置信度推荐最多三个回滚点，绝不自动回滚；任务结束时接入 `failureAnalysis.ts` 的 `network / permission / conflict / dependency` 分类，安装页展示对应处理建议
- 回滚顺序：停数据库并撤销自启 → 执行官方卸载命令 → 恢复原生安装登记 → 恢复文件、环境变量与 shell 配置 → 协调目录差异 → 恢复数据库运行状态
- 只追踪本次安装独占的目录；Homebrew、Scoop、npm 全局前缀等共享根不会整体纳入回滚

### 套装分享与版本管理

- 套装分享仅包含已知模板的可配置值，省略本机目录与敏感字段。导入后按所选管理器恢复本机默认路径，仍需预检确认。
- 环境管理面向本应用记录的真实安装；dry-run 结果不会被列为已安装。历史安装结果与最近一次健康检查分开保存，验证失败不会继续显示环境可用。
- 切换默认版本前备份环境及管理器链接；卸载前停止相关数据库并保存快照，默认保留数据目录。Homebrew/Scoop 使用官方包操作，不删除管理器根。
- 暂停只在统一下载器下载阶段可用；包管理器内部下载和安装命令执行期间需等待或取消任务。macOS/Windows 的真实切换、升级和卸载仍须在目标系统验证。

### 环境变量持久化

- macOS：在 `~/.zshrc`、`~/.bash_profile` 写入带插件命名空间的托管块，重复应用只更新本插件的块；`PATH` 只追加，不覆盖
- Windows：写当前用户环境变量注册表并广播 `WM_SETTINGCHANGE`，不使用会截断长 `PATH` 的 `setx`
- 删除旧配置时按 shell 语法结构处理引号、续行、heredoc 和控制结构，避免破坏用户配置
- 提权仅在权限错误时按“同一条命令再执行一次”处理：macOS 用 `osascript`，Windows 用 `Start-Process -Verb RunAs`

### 下载安全

- 每个工件按工具维护官方主机白名单，正文与 checksum 地址都要命中
- 配置了 checksum 时强制校验 SHA-256，缓存命中也会重新验证，脏缓存自动删除重下
- 分块写入 `.part` 文件；有有效 ETag/Last-Modified 时使用 Range/If-Range 续传，服务器忽略范围或文件变化时重下；完成校验后才提升为可用缓存
- 同一工件的并发下载共享同一个 Promise，避免写坏缓存
- 网络抖动有限重试，错误保留稳定 `ErrorCode` 供预检和故障分析复用

## 支持的工具

| 工具    | 直接安装                                      | 包管理器                      |
| ------- | --------------------------------------------- | ----------------------------- |
| Node.js | nodejs.org 官方归档（`.tar.gz` / `.zip`）     | nvm（macOS）/ nvm-windows     |
| Java    | Adoptium Temurin JDK                          | SDKMAN（Windows 经 Git Bash） |
| Python  | python.org 官方安装器                         | Miniconda                     |
| Git     | macOS 官方 DMG 解包；Windows 便携归档         | Homebrew / Scoop              |
| MySQL   | MySQL Community Server 官方归档               | Homebrew / Scoop              |
| Redis   | macOS 官方源码编译；Windows Memurai Developer | Homebrew / Scoop              |
| Maven   | Apache 官方二进制归档                         | Homebrew / Scoop              |

固定版本或来源说明：

- nvm `v0.40.4`，nvm-windows `1.2.2`
- SDKMAN CLI `5.22.3`；Windows 缺少 `bash.exe` 时先静默安装 Git for Windows `2.47.1`
- Miniconda 使用 `latest` 安装器，具体版本由安装器决定
- Homebrew 与 Scoop 的公式决定实际补丁版本；这些安装流会隐藏不生效的补丁版本字段
- Windows 直装 Redis 使用 Memurai Developer，版本映射随其发布页维护

安装验证不只看版本号：Node 会检查 npm 缓存与全局前缀，Python 会检查 pip、开发头文件、`venv`、离线 wheel 安装以及 `ssl` / `sqlite3` / `ctypes` 导入，数据库会执行真实查询或 `PING`。

### 默认安装目录

| 工具         | macOS                                                         | Windows                                               |
| ------------ | ------------------------------------------------------------- | ----------------------------------------------------- |
| Node.js 直装 | `~/.local/share/node-v<version>`                              | `%LOCALAPPDATA%\Programs\node-v<version>`             |
| nvm          | `~/.nvm`                                                      | `%APPDATA%\nvm`                                       |
| Java 直装    | `~/Library/Java/JavaVirtualMachines/java-<version>.jdk`       | `%LOCALAPPDATA%\Programs\Java\java-<version>`         |
| SDKMAN       | `~/.sdkman`                                                   | `~/.sdkman`                                           |
| Python 直装  | `/Library/Frameworks/Python.framework/Versions/<major.minor>` | `%LOCALAPPDATA%\Programs\Python\Python<major><minor>` |
| Miniconda    | `~/miniconda3`                                                | `%USERPROFILE%\miniconda3`                            |
| Git 直装     | `~/.local/share/git`                                          | `%LOCALAPPDATA%\Programs\git`                         |
| MySQL 直装   | `~/.local/share/mysql`                                        | `%LOCALAPPDATA%\Programs\mysql`                       |
| Redis 直装   | `~/.local/share/redis`                                        | `%LOCALAPPDATA%\Programs\redis`                       |
| Maven 直装   | `~/.local/share/maven-<version>`                              | `%LOCALAPPDATA%\Programs\maven-<version>`             |
| 数据库数据   | `~/Library/Application Support/MySQL`、`Redis`                | `%LOCALAPPDATA%\MySQL`、`Redis`                       |

包管理器流使用管理器自身目录，界面会隐藏不生效的自定义安装目录。旧任务中的路径不会自动迁移，继续执行前应重新选择模板并核对目录。

## 数据库服务

MySQL 与 Redis 模板除安装文件外，还会：

- 在指定数据目录初始化实例，端口限制在 `1024-65535`，默认 `3306` / `6379`
- 只监听 `127.0.0.1`；端口被占用或数据目录非空且未识别时直接报错
- MySQL 生成随机凭据并保存到数据目录下受保护的 `credentials/client.cnf`；Redis 开启 AOF
- 启动后验证连接：MySQL 执行 `SELECT 1`，Redis 执行 `PING`
- 按模板选项注册登录自启：macOS 用 LaunchAgent，Windows 用当前用户计划任务
- 服务面板支持查看状态、启动、停止、重启和开关自启，并给出可直接复制的客户端连接命令
- 清理、快照和回滚会先停止相关实例，再操作文件，最后按需恢复运行状态

应用数据与工具安装目录严格分离，默认位于 Electron `userData` 下；测试或隔离环境可用 `ENVSETUP_DATA_DIR` 覆盖。

## 插件开发

内置插件位于 `src/main/plugins/`，模板位于 `fixtures/templates/`。新增一套内置模板至少涉及以下位置：

1. `src/main/plugins/<tool>EnvPlugin.ts`：实现 `PluginLifecycle`
2. `fixtures/templates/<tool>-template.json`：声明字段、默认值与约束
3. `src/main/core/installDefaults.ts`：补全各安装方式对应的平台默认路径
4. `src/main/core/platform.ts`：计算安装路径与环境变量变更
5. `src/main/ipc/index.ts`：在 `BUILTIN_PLUGINS` 中注册插件实现

内置模板的 `defaults`、`overrides` 与插件参数必须保持一致；`overrides` 引用不存在的 `defaults` 会在加载时直接报错。

外部插件包的最小结构：

```
acme-env/
├── manifest.json
└── index.mjs
```

```json
{
  "id": "acme-env",
  "name": { "zh-CN": "Acme 工具环境", "en": "Acme Environment" },
  "version": "0.1.0",
  "mainAppVersion": "^0.3.0",
  "platforms": ["darwin", "win32"],
  "permissions": ["download", "write_path", "modify_env"],
  "parameters": {
    "acmeVersion": { "type": "version", "required": true },
    "installRootDir": { "type": "path", "required": true }
  },
  "dependencies": [],
  "entry": "index.mjs"
}
```

约束与行为：

- 入口必须是 `.js`、`.mjs` 或 `.cjs`，TypeScript 源码不能直接导入
- manifest 会校验结构、应用版本范围、平台和入口存在性；参数会提升为可编辑模板字段
- zip 导入只接受“根目录有 `manifest.json`”或“唯一子目录有 `manifest.json`”两种结构
- 导入后复制到 `<userData>/plugins/<id>/<version>`，原路径移动或删除不影响重试
- 插件字段前缀由 `id` 推导：以 `-env` 结尾时去掉该后缀，否则使用完整 `id`
- 自定义插件 id 不对应内置工具时，不参与“已有环境冲突”检测

若新增动态版本源，需要在 `src/main/core/` 增加对应模块，并在 IPC bootstrap 中暴露给渲染层。

## 目录结构

```
src/
├── main/
│   ├── core/                    # 任务、预检、快照、回滚、下载、环境持久化等
│   ├── ipc/                     # 主进程 IPC 注册，渲染层唯一入口
│   └── plugins/                 # 七个内置插件
├── preload/                     # 白名单桥接
├── renderer/                    # React 界面、新手知识页、文案
└── shared/                      # 主进程与渲染层共享的字段校验、语言
fixtures/templates/              # 内置模板，随应用打包
tests/{unit,renderer,integration,e2e}
scripts/build-icons.sh           # 由 icon/icon.png 生成 build/ 图标
build/                           # 打包图标资源
```

## 测试

```bash
npm test                        # 单元 + 渲染 + 集成（默认 mock，安全）
npm run test:integration:real   # 真实安装与回滚矩阵（会改动系统环境）
npm run test:e2e                # 构建后运行 Playwright E2E
npm run test:e2e:real           # 构建后运行真实安装 E2E
npm run test:e2e:packaged       # 针对已打包应用运行真实安装 E2E
```

| 层级                | 覆盖范围                                                 |
| ------------------- | -------------------------------------------------------- |
| `tests/unit`        | 任务、预检、插件、快照、路径、环境持久化、下载、IPC 等   |
| `tests/renderer`    | 模板、参数、预检、任务、快照、回滚、数据库面板等组件交互 |
| `tests/integration` | 任务全流程、快照回滚、环境恢复、数据库服务、真实安装矩阵 |
| `tests/e2e`         | Electron 界面流程与打包应用的真实安装 + 回滚冒烟         |

真实矩阵按工具 × 平台 × 场景组织：无环境安装后回滚、已有环境处理、清理后重装、清理后安装再回滚恢复。真实安装、系统提权和登录自启必须在对应原生系统上验证，Linux 主机只能运行 mock 流程。

常用环境变量：

| 变量                                       | 作用                             |
| ------------------------------------------ | -------------------------------- |
| `ENVSETUP_REAL_RUN`                        | `1` 真实执行，`0` 强制 dry-run   |
| `ENVSETUP_DATA_DIR`                        | 覆盖应用数据根目录，隔离测试状态 |
| `ENVSETUP_DOWNLOAD_CACHE_DIR`              | 覆盖下载缓存目录                 |
| `ENVSETUP_EXTRACTED_CACHE_DIR`             | 覆盖解包缓存目录                 |
| `ENVSETUP_SKIP_NETWORK_CHECKS`             | `1` 跳过预检网络探测             |
| `ENVSETUP_PACKAGED_RUN`                    | E2E 标记：针对打包应用执行       |
| `ENVSETUP_CI_TOOL` / `ENVSETUP_CI_VERSION` | 真实矩阵中限定单个工具与版本     |

## 代码质量

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # ESLint
npm run lint:fix    # 自动修复
npm run format      # Prettier 格式化
npm run format:check
```

图标由 `icon/icon.png` 生成，需要 macOS 的 `sips` / `iconutil` 与 ImageMagick 7：

```bash
npm run build:icons
```

## CI 与发布

| 工作流                 | 触发                       | 内容                                                 |
| ---------------------- | -------------------------- | ---------------------------------------------------- |
| `checks.yml`           | PR、push 到 `master`、手动 | Ubuntu 上 typecheck、lint、Vitest、构建              |
| `e2e-real-install.yml` | push 到 `master`、手动     | macOS/Windows 单元与集成、真实安装矩阵、打包应用 E2E |
| `release.yml`          | 推送 `v*` 标签             | 真实矩阵 → 打包并验证 → 创建 GitHub Release          |

真实矩阵使用 `ENVSETUP_REAL_RUN=1` 与工具/版本矩阵变量，下载与解包缓存在工作流之间复用；失败时上传测试日志与 Playwright 产物。

## 提交约定

- 提交信息使用中文，提交前检查完整 message
- 禁止保留 AI 协作者尾注，如 `Co-Authored-By: Claude ...`
- 仓库提供 `.githooks/commit-msg` 自动清理这类尾注，启用方式：`git config core.hooksPath .githooks`
- 历史重写只能改 message，不能改代码树；详见 `CONTRIBUTING.md`

## 已知边界

- 仅支持 macOS 与 Windows，Linux 无法通过预检
- 原生安装、提权与登录自启需在对应系统上验收，CI 不能完全替代真机验证
- 包管理器安装的版本由公式或仓库决定，界面选择不保证精确补丁版本
- 已有包管理器软件的回滚归属与安装中途失败的恢复仍有覆盖缺口
