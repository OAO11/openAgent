# openAgent

![openAgent](resources/branding/openagent-logo.png)

openAgent 仅支持 Windows x64。桌面界面使用 Tauri、React 和 Rust，后端在本机工作区运行 K-brain。

源码仓库：[OAO11/openAgent](https://github.com/OAO11/openAgent)。

## 子代理重试与验收

一个子代理卡片对应一份原始委派。可安全恢复的断流、空报告和漏项会在同一卡片上重试，保留角色、权限、工作目录和已有工具结果；不会重新启动已完成的兄弟任务。重试遵守供应商并发限制和退避，手动停止后不再重试。

子代理交付时，其配置的模型还会执行一次不带工具的报告核对，对照完整委派和验收项检查是否漏项。它核对的是报告，不是独立运行代码或测试的证明。未能建立隔离工作区、工具执行状态不明确或子代理被停止时，该委派不计为成功。父会话只有在本轮所有原始委派均交付后才能正常完成。客户端或后端进程重启不会让旧的失败卡片自动执行。

## 源码结构

- `crates/agent-gui`：桌面入口、Tauri 原生宿主、K-brain 适配、浏览器扩展和测试。
- `crates/agent-ui`、`crates/virtual-core`：界面组件、主题和虚拟列表源码。
- `patches/kbrain`：K-brain 产品补丁；固定上游版本和补丁 SHA-256 见 `scripts/release/kbrain.lock.json`。
- `resources`：品牌、内置提示词和许可证；`src-tauri/prompt/skills` 中的 Markdown 是随应用加载的技能资源。
- `scripts`、`.github/workflows`：开发检查、资源生成、构建和发布。

Git 仅保留源码、运行资源、必要测试、依赖锁、构建配置、许可证和本说明。`docs`、工作记录、安装包、依赖目录、构建缓存、用户数据及私钥不提交；`pnpm check:source-scope` 检查提交文件范围。

## 开发与检查

需要 Windows x64、Rust/MSVC、C++ Build Tools、WebView2、libclang，以及 `mise.toml` 中固定的 Node.js、pnpm、Go、protoc 等工具。`LIBCLANG_PATH` 指向包含 `libclang.dll` 的目录。

```powershell
npx.cmd --yes pnpm@10.32.1 install --frozen-lockfile --filter openagent-workspace --filter liveagent...
npx.cmd --yes pnpm@10.32.1 dev
# 更新唯一的本地预览，不生成安装包
npx.cmd --yes pnpm@10.32.1 preview:build
..\tmp\target\debug\openAgent.exe
```

首次构建会下载锁定的 K-brain 源码、应用产品补丁并编译；不依赖相邻参考仓库的本地改动。JavaScript 依赖安装在 `node_modules`，后端构建产物和缓存保存在 `../tmp/kbrain`；两者都不提交到 Git。调整补丁时必须同步更新锁文件的摘要并重建后端。

```powershell
pnpm check:source-scope
pnpm typecheck:ui
pnpm typecheck:gui
pnpm check:ui-boundaries
pnpm check:script-tests
pnpm test:gui
cargo check --workspace --tests --locked
node scripts/generate-builtin-skills.mjs --check
```

## 构建临时目录

在 Windows 上，所有项目构建共用**源码仓库同级的 `tmp/`**（相对于仓库是 `../tmp/`），不用设置环境变量，也不随当前工作目录改变。不要把这个目录链接到系统临时目录或应用安装目录。兼容变量 `OPENAGENT_BUILD_WORKSPACE` 如已设置，必须是仓库直接上级的绝对路径。

前端产物在 `tmp/result/gui/`，签名安装包和更新清单在 `tmp/result/releases/<tag>/`。Go 编译和模块缓存位于 `tmp/go/`，Cargo 依赖和编译输出分别位于 `tmp/cargo/` 和 `tmp/target/`，后端组件位于 `tmp/kbrain/`。`node_modules` 是项目安装的依赖，不是发布制品。

从仓库根目录用 PowerShell 在同一临时环境下运行底层工具，例如 `./scripts/release/new-windows-build-temp.ps1 -WithEnvironment { cargo check --workspace --tests --locked }`。脚本结束后恢复原环境；Go 测试另用隔离的应用数据目录。

桌面端启动的 K-brain 使用应用数据目录下的 `tmp/` 存放命令日志和运行时临时文件。更新并重启后生效；不会修改 Windows 系统环境变量，也不会迁移或删除旧日志。

## 图片输入兼容

发送请求时，当前附件、历史附件和工具返回的图片统一处理，切换供应商或只发送文字的后续请求也会检查历史图片。SVG 在本机离线渲染为 PNG，BMP 转为 PNG；超限图片先尝试无损压缩，再按需调整编码质量或尺寸。每张内联图片控制在 750 KiB 以内，留出 Base64 编码空间，兼容按原始图片或编码内容统计的 1 MiB 网关限制。原始图片和会话记录不被改写，符合限制的图片保留原始字节。

透明图片压缩后保留透明通道；超限动画会提示改用静态图，避免静默丢失动画帧。远程 SVG/BMP 应先保存到本地再使用 Image 读取；包含外部资源或 HTML 的 SVG 应先导出为自包含 PNG。远程图片 URL 仍由供应商获取，客户端不保证其大小。

## 文件撤销快照的资源限制

删除大目录时，后端为文件保存撤销前像。单文件最多保留 8 MiB，单轮累计最多 32 MiB、8192 条记录；超限部分标记为不完整，无法通过文件撤销恢复。删除本身仍遵循原有权限和路径检查。该限制避免清理 `target` 等构建目录时将大量产物全部读入内存，耗尽系统虚拟内存并影响桌面界面。

读取历史快照、预览哈希和撤销备份也受资源限制。列表流式读取摘要，单轮撤销优先按索引定位；超过支持大小的旧快照仅将该记录标为不可用，不阻断其他记录，也不改写或清理历史数据。后台子代理结束后释放本轮捕获上下文，保留报告和后续追问能力。

本地 Markdown 图片仅在接近可见区域时加载，共享最多 2 个读取任务、单图 25 MiB 和 64 MiB Blob/URL 保留预算；离屏和关闭时释放资源。此预算不包含浏览器解码像素或整个进程内存。远程图片代理在读取过程中执行 25 MiB 限额，并限制并发下载。

## 回复完整性

工作台的停止按钮取消当前任务，不自动发送队列中的下一条；需要继续时可手动执行队列项。停止单个子代理不会停止父会话。普通对话不会自动请求模型压缩历史；如遇上下文超限，请运行 `/compact`。手动压缩最多运行两分钟，失败或取消时保留原历史，可继续使用同一会话。

同一主会话内可启动多个独立子代理，由各自使用的供应商控制模型请求并发。有依赖的任务需要等前置任务完成，也可以单独取消子代理。

在「添加／编辑供应商」填写最大并发请求数，留空表示不限。同一 openAgent 后端内，使用同一个供应商配置项的对话和子代理共享额度。超出额度的模型请求按顺序等待，等待期间可以取消。请求结束后释放名额，重试重新排队。每个供应商配置项和每个后端进程独立计数。

子代理每轮的首个模型请求在正常重试后仍遇到临时错误，如果尚无已输出的内容、工具调用或用量记录，最多按退避策略额外尝试一次。原子代理在当前对话内继续执行，补试范围仅限模型请求。故障转移链、供应商原生搜索和手动关闭重试的请求沿用既有行为。主动取消和永久性错误会直接结束当前轮次。

openAgent 新建子代理时必须提供已启用的 role ID；旧对话记录仍可读取。 角色的推理档位选择“继承默认档位”时，子代理使用主会话本轮的思考强度，创建时模型传入的 `effort` 和子模型默认档位都不能覆盖它。角色明确设置的推理档位（包括关闭 Thinking）优先生效；下一轮主会话切换档位后，新建的继承角色随之切换。

工作台的“极高”对应 `xhigh`，“最高”对应 `max`。支持这两个档位的模型通过 Chat Completions 或 Responses 发出请求时保留所选值，继承角色也遵循该值。后端仅对已知不支持 `max` 的旧 GPT-5 至 GPT-5.5、o1/o3/o4 系列保留原有兼容转换，不把所有模型的 `max` 统一改成 `xhigh`。

聊天正文按模型回复和工具调用的顺序保留；最终快照补齐对应回复，不覆盖前面的工具记录。历史读取暂未包含结论时，当前应用会话保留只用于显示的恢复内容，不把它重新写入模型上下文；历史到达后不重复显示。未落盘正文的恢复缓存不会跨应用重启保存。

工具执行后若模型只返回空白或思考内容，后端记录失败，界面显示错误及重试入口，而不是显示为正常完成；不会自动重放已经执行的工具。输出长度到达上限会明确提示继续生成，主动停止仍显示为停止。成功交付图片或提交计划等无需额外正文的情况单独处理。

## 安装包与在线更新

从本仓库 Releases 下载安装包。正式版数据位于 `<安装目录>\data`，开发预览默认使用 `%USERPROFILE%\.openagent`。安装目录应允许当前用户写入；升级及默认卸载保留数据，卸载时明确选择删除数据才清理。

对已提交的版本创建并推送 `v<semver>` 标签后，可运行 GitHub Actions 的 **openAgent Windows Release**，或使用本地脚本：

```powershell
.\scripts\release\build-windows.ps1 -Tag v0.1.1 `
  -SigningKeyPath '<仓库外的私钥路径>' `
  -SigningPasswordPath '<仓库外的密码文件路径>'
```

将 `../tmp/result/releases/<tag>` 中的 Setup、`.sig`、`latest.json` 和 `SHA256SUMS.txt` 发布到对应 Release。CI 通过仓库 Secrets 提供 `TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；不覆盖已有 Release。发布说明由 GitHub 根据提交生成，不依赖仓库文档。

应用从 `OAO11/openAgent` Releases 检查更新，使用项目公钥验证安装包。Git 提交不会直接更新客户端，需发布更高版本的签名安装包。Setup 使用 NSIS 和系统 WebView2，缺少 WebView2 时联网安装运行时；更新签名不等同于 Windows 发布者证书。

`Follow stable K-brain releases` 工作流每小时检查上游稳定版；只有补丁应用、测试、构建和签名校验通过才发布新版 openAgent。补丁冲突或验证失败时停止，不覆盖已有安装。K-brain 随 openAgent 升级，需要用户安装新版并重启，不会在对话运行中独立替换后端。

## 来源与许可证

- LiveAgent：MIT，原始版权声明保留在根目录 `LICENSE`。
- K-brain：Apache-2.0，完整文本位于 `resources/licenses/K-brain-LICENSE`，随安装包分发。
- resvg：MIT，负责离线 SVG 渲染，许可证位于 `resources/licenses/resvg-LICENSE-MIT`，随安装包分发。
- 提示词：`msitarzewski/agency-agents`；原文、固定版本及摘要见 `resources/prompts`，MIT 许可见 `LICENSE.agency-agents`。
- 内置 Skills：来源、固定版本和文件摘要见 `crates/agent-gui/src-tauri/prompt/skills/catalog.json`，原始内容与许可证保留在各技能目录；Hooks 的来源和许可随脚本嵌入。
- 主题：Catppuccin palette 1.8.0（`07d02aa110ef9eb7e7427afca5c73ba9cf7f8ebd`）和 `panxiaoan/falcon-jetbrains-themes`（`c3ddba2d8c71137e5191033df8e882b2936f8f7d`）。来源记录保存在主题源码中，完整 MIT 许可证位于 `crates/agent-gui/public/third-party`。
- 应用图标：源图位于 `resources/branding`，使用 `python scripts/generate-app-icons.py` 及 Pillow 生成平台图标。
