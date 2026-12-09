# 尚搏 Agent

运行在本机的个人 Agent 桌面应用：多模型接入、工具调用、会话以树形存储（支持分支与重新生成）。

当前版本：**0.9.15**

- [功能说明](./docs/功能说明.md) —— 这个版本能做什么（面向使用者）
- [更新日志](./CHANGELOG.md) —— 每个版本改了什么（面向开发者）

## 智能模式与安全自治

默认工作模式是**智能模式**：你直接说人话，应用按本轮内容自动判断该问答、动手建造，还是进入许愿式自动交付。判定不额外调用模型，零延迟，并且同一结果会同时用于提示词、步数预算与工具放行，不会出现“提示词说动手、审批却按问答拦”的分裂。

为了减少执行过程中的打断，输入区左侧提供三档**执行自治等级**：

| 等级 | 行为 |
| --- | --- |
| 严格确认 | 所有写入与命令都先问你 |
| 智能自治（默认） | 工作区内读写与安全命令自动放行；工作区外、外部进程、键鼠控制仍需确认 |
| 完全信任 | 常规软风险操作自动放行；三条硬红线仍然必须人工确认 |

**三条硬红线不受任何等级影响**：

1. 磁盘格式化 / 分区 / 擦盘：永久拒绝，任何模式下都不会执行；
2. 删除 `.git` 仓库、强制推送、硬重置、强制清理：必须你本人逐次确认；
3. 删库 / 清表 / 无 `WHERE` 的 `DELETE` / 删除数据库文件：必须你本人逐次确认。

「始终允许」只对普通软风险操作生效，不能绕过硬红线。渲染层另有「自动同意常规审批」开关（默认关闭）：打开后普通审批不再打断你，但主进程标记为 critical 的硬红线仍然必须人工确认。

## 许愿式编程

尚搏 Agent 的第三种工作模式：**许愿模式（Wish Mode）**。

你只描述目标与验收标准，Agent 在工作区内自动规划、修改、运行测试、读取报错并修复。主进程会在 Agent 宣布完成后真实执行验收命令；失败时把真实错误送回下一轮自动修复，通过后才算完成。

- 工作区内读写与命令自动放行，不再逐次弹审批
- 工作区外路径、密钥库、会话数据库与不可逆系统操作仍然硬拦截
- 可通过「设置 → 许愿与自主运行」配置默认验收标准、验收命令、步数与自动修复次数
- 「自主运行」支持固定间隔、每日次数上限与全局暂停，关闭窗口后仍常驻执行
- 通过验收的任务会沉淀为项目经验，后续同类任务自动复用

**边界说明**：没有任何 Agent 能保证“完美完成”。许愿模式把完成标准落到可执行验收、真实测试结果与可回滚改动上，而不是依赖模型自称完成。

## 版本机制

版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)：`主版本.次版本.修订号`。

- **修订号**：修 bug，不改变功能
- **次版本**：新增功能，向后兼容
- **主版本**：不兼容的改动（如数据格式变更、配置项重命名）

版本号的唯一来源是 `package.json` 的 `version` 字段。应用内「设置 → 通用 → 系统信息」显示的版本、打包产物名（`尚搏 Agent-<版本>-setup.exe`）都从它派生，不需要手动同步。

变更记录维护在 [CHANGELOG.md](./CHANGELOG.md)，按能力分组、面向使用者描述（写「能做什么」，不写「改了哪个文件」）。

## 发布与自动更新

发版流程（一键，版本号以 package.json 为准）：

```bash
npm run release -- 0.9.0   # 校验→打包到Temp→验sha→拷回release→打tag→gh传三件套
```

产物名为 ASCII `shangbo-agent-setup-<版本>.exe`（与 latest.yml 的 path 一致，缺 latest.yml 自动更新 404）：

`latest.yml` 是自动更新的索引，**必须与安装包一起上传**，缺了它客户端检查更新会一直 404；`.blockmap` 决定能否走差分下载，也一并上传。

已装应用的更新链路：`electron-builder.yml` 的 `publish` 指向本仓库 Releases → 打包时生成 `resources/app-update.yml` → 应用内 electron-updater 读 `latest.yml` 比对版本 → 下载校验 SHA-512 → 用户确认后 `quitAndInstall`。签名校验目前跳过（无证书），见 CHANGELOG「安装包未做代码签名」。

打包时若报 `EBUSY` / `EPERM`（`release/win-unpacked` 里的 asar 被索引器占用），把产物输出到工作区外再打，然后把三个文件拷回 `release/`：

```bash
npx electron-builder --win --config.directories.output=C:/Users/<你>/AppData/Local/Temp/shangbo-rel
```

若打包停在 `unpacking default Electron distribution` 长时间不动（部分 Windows 环境解压官方 zip 会卡住），可先手动解压 Electron 缓存，再用 `ELECTRON_DIST` 指向该目录：

```bash
ELECTRON_DIST=C:/Users/<你>/AppData/Local/Temp/electron-dist-44 npm run release -- 0.9.0
```

`scripts/release.mjs` 会自动把 `ELECTRON_DIST` 转成 `--config.electronDist`。

0.2.1 及更早版本没有 `app-update.yml`，不会自动更新，需要手动装一次新安装包。

## 环境要求

- Node.js 20 以上（开发时使用 24）
- Python 3.10 以上（可选，仅用于预留的 Python 边车通道，不装也能正常跑）

## 运行

```bash
npm install
npm run dev
```

打包 Windows 安装包：

```bash
npm run dist
```

其他脚本：`npm run build`（构建）、`npm run typecheck`（主进程与渲染进程类型检查）。

## 配置模型 Key

应用不内置任何密钥，首次启动必须自己配一个供应商才能对话。

1. 启动后点左下角「设置」，切到「模型供应商」
2. 列表里预置了 DeepSeek / 通义千问 / 智谱 GLM / Claude / Ollama 五个模板，默认都是停用状态
3. 选一个点「编辑」，填入 **API Key**，再点「拉取模型列表」（也可以手动逐行填模型名）
4. 勾上「启用该供应商」并保存
5. 回到对话页，输入框左下角会出现可用的供应商与模型下拉

几个约定：

- **Base URL**：OpenAI 兼容协议（DeepSeek、通义、GLM、Ollama、vLLM 等）要带版本前缀，例如 `https://api.deepseek.com/v1`；Anthropic 填 `https://api.anthropic.com`，不要带 `/v1`。
- **降级行为**：把多个供应商都启用并设置不同的优先级（数值越小越先使用），它们会互为备份。但只有网络错误、首字节超时（连接后 30 秒未返回任何数据）、408、429、5xx 才会自动降级；401 / 400 这类配置错误会直接报错，不会静默切到下一个供应商——否则真正的问题会被掩盖。
- **本地 Ollama**：Base URL 用 `http://localhost:11434/v1`，API Key 随便填一个非空值即可。

### 免密钥：把本机 CLI 当模型后端

列表里预置了一个默认停用的「本地 CLI Agent」（协议 `local-cli`）。它不起 HTTP 请求，而是直接 spawn 本机**已登录**的 CLI 子进程，把它的流式输出接成对话：

1. 确认本机装了且登录过下列任一 CLI（`claude --version` 能出版本号即可）
2. 在「模型供应商」里启用「本地 CLI Agent」，或新建一个协议选「本地 CLI Agent」
3. 模型名填 **CLI 名**，可带子模型：`claude`、`claude:sonnet`、`codex`、`opencode:gpt-5`、`qoder`
4. 点「重新获取模型」会探测本机实际装了哪几个 CLI（不需要填 API Key）

约定：

- 支持的 CLI：`claude` / `codex` / `opencode` / `qoder`，不认识的标识会直接报错并列出可选值。
- 端点与密钥留空即可：该协议不走网络、不读第三方认证文件，密钥环里也不会为它存东西。
- 参数全部以 argv 数组传递（`spawn` 且不经 shell），提示词不会被 shell 解释，因此没有命令拼接注入面。
- 工作目录可用高级设置里的自定义请求头 `x-working-dir` 指定。
- 首次调用可能较慢（CLI 冷启动），且**消耗的是该 CLI 自己的订阅额度**，不走本应用的供应商密钥。
- 真实链路冒烟（会真的 spawn 本机 CLI，默认跳过）：`set SHANGBO_LIVE_CLI=1 && npx vitest run src/main/providers/localCli.live.test.ts`。

## 数据与密钥存放位置

| 内容 | 位置 |
| --- | --- |
| API Key | `<用户数据目录>/secrets.json`，经系统密钥环加密（Windows 为 DPAPI），不落明文 |
| 会话与消息 | `<用户数据目录>/shangbo-agent.db`（SQLite） |
| 运行日志 | `<用户数据目录>/logs/main.log` |

Windows 下用户数据目录通常为 `%APPDATA%\shangbo-agent`。确切路径可以在「设置 → 通用 → 系统信息」里看到。

## 安全设计

本应用把模型输出视为不可信内容，安全设计围绕一个威胁模型展开：**页面能渲染的任何文本（包括工具结果里夹带的提示注入）都不应能触达密钥或本机敏感数据**。以下是已落地的各层防护：

### 进程隔离

- **沙箱**：渲染进程开启 `sandbox: true`，配合 `contextIsolation: true` 与 `nodeIntegration: false`，渲染层没有 Node 能力，与系统的全部交互都收敛到 preload 暴露的窄接口。即使 Markdown 渲染被绕过，攻击面也被进程级隔离兜住。
- **IPC 白名单**：preload 只暴露显式声明的通道（`src/shared/ipc.ts`），主进程对渲染进程传入的所有数据做 zod 校验，内部代码不再重复防御。

### 内容安全策略（CSP）

- `script-src 'self' 'wasm-unsafe-eval'`：只允许本源脚本；`'wasm-unsafe-eval'` 是专用窄指令，仅为代码高亮（Shiki/oniguruma）放行 WebAssembly 编译，不放开 JS `eval`。
- `connect-src` 限制为本源与本地 WebSocket（开发态 HMR），页面无法向任意远端发起请求——模型即便被诱导生成外联代码也无法生效。
- 生产态由 `index.html` 的 meta 标签下发，开发态由主进程在响应头层面再下发一份，双保险。
- 导航防护：渲染层任何导航尝试只允许当前加载源，其余一律拦截并转交系统浏览器，防止注入内容诱导页面跳转。
- Markdown 渲染先过 DOMPurify 消毒再插入 DOM，模型输出里的 HTML/脚本一律视为数据。

### 密钥保护

- **加密存储**：API Key 经系统密钥环加密（Windows 为 DPAPI）后写入 `secrets.json`，数据库中只记录「是否已配置」，不落明文。个别不支持加密的 Linux 环境降级为带 `plain:` 标记的明文并在日志明确告警。
- **原子写入**：密钥文件先写临时文件再原子替换，避免进程在写入中途崩溃留下半个损坏的 JSON（那会导致密钥被容错逻辑静默清空）。非 Windows 平台权限收紧为 `0600`。
- **私有目录防护**：`read_file` / `write_file` / `list_directory` 工具硬编码拒绝访问 userData 下的 `secrets.json` 与 `shangbo-agent.db`（含 `-wal` / `-shm` 伴生文件）。这条防线针对的是提示注入：工具结果里的恶意指令可能诱导模型去「读」密钥文件——审批能拦住「写」，拦不住「读」，所以读取路径直接封死，密钥不会进入对话上下文发往任何供应商。

### 工具审批

- 工具调用先经安全分级：只读与工作区内安全操作可按自治等级自动放行；工作区外写入、外部 MCP/CLI、键鼠控制需要确认。
- 删除 `.git`、删库/清表/无 `WHERE` 删除、强推/硬重置属于**硬红线**：即使工具在「始终允许」名单里、即使开启许愿模式或「完全信任」，也必须人工逐次确认。
- 磁盘格式化 / 分区 / 擦盘由工具层与命令审计双重拦截，**永久拒绝执行**，不存在“批准后放行”的路径。
- 确认弹窗展示工具名、风险说明与完整参数；硬红线使用独立红色样式并隐藏「始终允许」；确认有 5 分钟超时，超时按拒绝处理；中断生成会连带取消待确认的请求。
- 命令执行有超时上限（5 分钟）与输出截断，防止单个工具调用撑爆上下文或永久挂起。

### 数据边界

- 外部链接一律交给系统浏览器打开，应用内不承载第三方页面。
- 会话数据存于本地 SQLite，除你配置的模型供应商外不向任何远端发送数据；发送的内容就是对话上下文本体，没有额外的遥测。

## 镜像源

仓库里的 `.npmrc` 指向 `registry.npmmirror.com`，用于加速中国大陆的 npm 包安装。

海外环境请直接删除 `.npmrc`，或改回官方源：

```ini
registry=https://registry.npmjs.org/
```

如果 Electron 二进制下载较慢，用环境变量指定镜像（npm 12 已不再读取 `.npmrc` 里的 `electron_mirror`）：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
npm install
```

## 许可

MIT，见 [LICENSE](./LICENSE)。
