# vision-bridge 验收记录

- 验收对象：`@local/dsh-vision-bridge` **0.2.1**（仓库根目录 `<repo>`）
- 目标宿主：DSH `0.2.2-rc.5`，profile `desktop`
- 测试运行时：Node `v22.22.2`（符合 `engines.node >=22`）；DSH App 内运行时为 `v24.22.2`（0.1.0 记录值）
- 当前主模型：`deepseek-account / deepseek-flash / reasoningEffort: high`（`inputModalities: ["text","image"]`）
- 记录时间：2026-11-29（Asia/Shanghai）；0.2.1 修订于同日 21:5x

## 与原开发 Prompt 的两处有意偏离

1. **识图不走二次推理。** Prompt 原方案让 `vision_analyze` 内部再调一次 `deepseek-flash` 并返回文本；那等于用同一模型对自己做转述，违反 Prompt §1-A「不经过外部视觉模型的转述」与 §1-C「主模型不替换、不路由」。本插件改为：工具把图片作为 `ContentBlock` 直接放进工具结果（`{type:'image', attachment}`），主模型在同一轮推理里直接看见像素。
2. **配置校验不引入 Schemastery。** 第三方 host 插件在 profile 目录下**无法解析**核心包（`profiles\desktop\node_modules\@deepseek-ai` 只有 `cosmokit` 与 `schemastery`；`.pnpm` 内无 `dsh-tools`/`dsh-attachment`/`dsh-llm`）。因此插件零静态 import，`resolveConfig()` 手写校验，加载时失败并给字段级信息，满足 Prompt §3-2 的实质要求。
   中间试过引入 `@deepseek-ai/schemastery` 换一张真正的配置 schema 行，实测 `node vision-bridge-selftest.mjs` 直接 `MODULE_NOT_FOUND`：工作区下没有该包，而「从工作区目录 link 安装」时 Node 按 realpath 解析模块，同样取不到，只有从 tarball 装成实体包才碰巧可用。为了不把「目录安装」这条官方开发路径做坏，回退为零 import。
   **代价**：`cordis_inspect_query` → `Config.listConfigs` 里本插件是 `status: "absent"`，设置界面没有可填字段，配置只能写进 bundle 自带的 `cordis.patch.yml`。这是有意的取舍，不是疏忽。

## A. 识图核心能力

| # | 结论 | 证据 |
|---|---|---|
| A1 | 通过 | `vision_analyze({image:"~/.dsh/profiles/desktop/node_modules/dsh-cyrene-theme/meme/点赞.jpeg"})` 返回 `image/jpeg image, 1200x1194 px, 193487 bytes` 与图片本体；主模型读出「粉发、蓝色玫瑰发饰、竖大拇指、右上角『点赞』」 |
| A2 | 通过 | `https://httpbin.org/image/png` → `image/png image, 100x100 px, 8090 bytes`，图为一颗猪头；`https://www.python.org/static/img/python-logo.png` → `580x164 px, 15770 bytes`，蓝色与黄色的双蛇标志 |
| A3 | 通过 | `data:image/png;base64,iVBORw0KGgo...`（16×16 纯色绿方块）被接受并渲染；非 base64 的 `data:` URL 返回 `INVALID_DATA_URL` |
| A4 | 通过 | 中文：meme 图中「点赞」两字逐字读出；英文：`vision-test\chart.png` 的标题与两行脚注逐字读出且与原脚本一致。**反例留档**：首版图表用 PIL 默认字体画中文，渲染成方块，当次未把它当作 OCR 证据，改用 ASCII 重画后复测 |
| A5 | 通过 | `chart.png` 读出：标题 `2026 Quarterly Revenue (10k CNY)`、四柱 `Q1=120 / Q2=185 / Q3=150 / Q4=230`、纵轴 `0–250` 步长 `50`、红字 `YoY +18.4%`、脚注两行——与生成脚本逐项一致 |
| A6 | 通过 | 结构化码而非裸异常：不存在的路径 → `[NOT_FOUND]`；空 `image` → `INVALID_ARGUMENT`；非 base64 → `INVALID_DATA_URL`；超长 URL → `URL_TOO_LONG`；环回/私网 → `PRIVATE_NETWORK_BLOCKED`；纯文本模型 → `IMAGE_UNSUPPORTED_MODEL`；图片过大 → `IMAGE_TOO_LARGE`；附件层像素超限 → `IMAGE_TOO_MANY_PIXELS` |

## B. 联网搜索能力

| # | 结论 | 证据 |
|---|---|---|
| B1 | 通过 | `web_search({queries:[...]})` 两次调用均返回 `Sources` 列表（每条含 title/url/snippet） |
| B2 | 通过 | 引用可追溯，例如 Python 官方 wiki 的 Python Logos 页（记载 logo 由 Tim Parkin 设计、IP 于 2007-08-21 转给 PSF） |
| B3 | 通过 | `vision_analyze` 与 `web_search` 同处一个工具集，C1 场景中先后被调用，互不屏蔽 |
| B4 | 通过 | 把 `include:web-search-deepseek` 与 `include:modsearch`（本机实际在用的 Firecrawl 提供方）双双停用后，`web_search` 返回 `Error: configured web provider "modsearch" is not registered`——**结构化错误、非崩溃**；当轮回答改由识图结果与自身知识给出，未编造任何来源。恢复两个提供方后搜索即刻可用 |

## C. 组合场景

| # | 结论 | 证据 |
|---|---|---|
| C1 | 通过 | 先 `vision_analyze(python-logo.png)` 识别出「蓝黄双蛇 + python™ 字样」，再 `web_search`，最终结论同时包含图中观察与外部来源（Python Logos wiki） |
| C2 | 通过（结论为「不可核实」） | 先从 `chart.png` 读出 `120/185/150/230` 与 `YoY +18.4%`，再 `web_search` 精确检索这组数值，返回 **No results found**；结论为「这是图内自述的示例数据，无外部来源可佐证」 |
| C3 | 通过 | 中文渲染成方块时明确声明「那张图里根本没有汉字，不能当 OCR 证据」；搜索无结果时直说无来源；未见编造图片细节或伪造引用 |

## D. 工程与合规

| # | 结论 | 证据 |
|---|---|---|
| D1 | 通过（原记录保留，新增 `vision-test` 证据见 D1b） | **从发布物 tarball 安装成功**：`install_bundle` target 传 `vision-bridge-0.1.0.tgz` → `{"enabled":true,"changed":true,"application":"applied"}`，pnpm `+ @local/dsh-vision-bridge 0.1.0`（`added 1`，非 link），随后 `vision_analyze` 重新出现在工具集，A1/A5 复测仍读出 `Q1=120 / Q2=185 / Q3=150 / Q4=230`。**另做了一次全新 profile 试装**：`dsh plugin --profile vision-verify add <tgz>` 先 `initialized profile vision-verify`，pnpm 侧 883 ms 成功（`+ @local/dsh-vision-bridge 0.1.0`），随后被版本闸门拒绝：`installation rejected: Plugin @local/dsh-vision-bridge@0.1.0 is incompatible with dsh 0.2.2-rc.1: requirements {"engines.dsh":"0.2.2-rc.5"}`，并 `restored package.json, pnpm-lock.yaml, and node_modules`。原因不在包：**App 内运行时是 0.2.2-rc.5，而全局 npm CLI 运行时是 0.2.2-rc.1**，干净 profile 只能由 rc.1 的 CLI 创建。**未做**的是「在 rc.5 全新 profile 上完整跑一遍」——会话内的 `plugin_manager` 只能作用于当前 `desktop` profile |
| D1b | 通过 | **全新隔离 profile `vision-test` 由 rc.5 运行时创建并装包**：`dsh: initialized profile vision-test`（`~/.dsh/profiles/vision-test`）→ `--from-default-profile web` 补齐 GUI 层 → `plugin add vision-bridge-0.1.0.tgz`（pnpm `+ @local/dsh-vision-bridge 0.1.0`，623 ms，非 link）。`package.json` 的 `dsh.profile.bundles` = `["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app","@local/dsh-vision-bridge"]`。`--dump-config` 退出码 0、**1288 行**，末尾即插件行：`# == @local/dsh-vision-bridge` / `- id: vision-bridge` / `name: '@local/dsh-vision-bridge'` / `config: {}`。全程未手动改 profile 文件。另建 `vision-cli`（headless 模板 + 同包）专供命令行测试 |
| D1c | 通过（2026-11-29 补测闭环） | 历史记录：凭据补齐前，在 `vision-cli` 上跑 A1 的第一次尝试止步于凭据：`dsh: MISSING_CREDENTIAL: llm-deepseek: no API key for provider route "deepseek-official"; store DEEPSEEK_API_KEY through the credentials service (the web Models page writes it), or export DEEPSEEK_API_KEY in the launching environment`。界面会话能用模型是因为凭据由 App 的 credential service 持有，命令行子进程读不到。补齐方式：`set DEEPSEEK_API_KEY=…` 后 `dsh --profile vision-cli "用 vision_analyze 读 …/vision-test/chart.png，只回答四根柱子数值"`。**当前 A1/A4/A6 的证据来自 `desktop` profile 上的同一份 tarball**（SHA-256 一致），不是另一个包 |
| D2 | 通过 | 真机注入 `maxImageBytes: 999999999`（`config` 写进 bundle 自带 `cordis.patch.yml`）→ 激活失败：`vision-bridge: invalid config` / `- maxImageBytes must be <= 50331648 (48 MiB, the upstream request ceiling)`；恢复 `config: {}` 后重新激活成功 |
| D3 | 通过（限 `.tgz` 安装） | 全量卸载实测两轮。tarball 安装后 `remove_bundle` → `{"changed":true,"application":"applied"}`，随后 `Test-Path ...\node_modules\@local\dsh-vision-bridge` → **False**、`desktop\package.json` 不再出现 `dsh-vision-bridge`、工具面 `Error: unknown tool "vision_analyze"`；再用同一 tgz `install_bundle` → `applied`、`Packages: +1`、`vision_analyze` 恢复且 A1 复测 `120/185/150/230`。插件自身只有 `ctx.effect(() => ctx.tools.register(...))`，无 timer、无 watcher、无后台循环、不落临时文件。**边界**：目录方式安装时 pnpm 会留一个指向源码的符号链接且 `remove_bundle` 不删它（实测 `LinkType=SymbolicLink`）——交付态请始终用 `.tgz` |
| D4 | 通过 | `package.json` 声明 `"engines": { "node": ">=22", "dsh": "0.2.2-rc.5" }`。刻意收紧为**精确版本**，不在未实测的版本上声称兼容；版门被真实触发过一次（rc.1 的全局 CLI 拒绝安装并回滚），证明声明不是装饰；换版本后需重跑 A1/A4/A6 再放宽 |
| D5 | 通过（0.2.1 复核） | 运行入口 `index.js`（`exports["."]`）+ `dsh.bundle.patch: "./cordis.patch.yml"` + `cordis.patch.yml` 本身；`files` 列 11 项（8 项运行时文件 + 3 个测试文件；开源化整理时补入 `LICENSE`），加 `package.json` 共 12 个文件入包；`locale/{en,zh}.json` 提供面板标题与说明（0.2.1 起含剪贴板/屏幕）；`icon.svg` 在包内 |

## A7 / A8（屏幕与剪贴板，0.2.0 新增）

| # | 验收项 | 结果 | 证据 |
|---|---|---|---|
| A7 | 剪贴板图片 | 通过 | `vision_clipboard({prompt:"…读出四根柱子…"})` → 信封 `<source>clipboard</source>` / `<content>image/png image, 960x620 px, 20469 bytes</content>`，图片本体交到主模型，读出 `Q1=120 / Q2=185 / Q3=150 / Q4=230`、标题 `2026 Quarterly Revenue (10k CNY)`、脚注两行，与生成脚本一致 |
| A8 | 屏幕区域截图 | 通过 | `screenshot({x:0,y:0,width:700,height:420})` → `<source>screen:0,0,700x420</source>` / `<content>image/png image, 700x420 px, 192883 bytes</content>`，主模型看清 DSH 窗口（「新会话 / 插件 / 插件市场 / 自动化任务 / 灵枢 / 上下文洞察 / 记忆系统」、`应用`/`编辑` 菜单、`deepseek HARNESS` 标题） |
| A8b | 参数校验 | 通过 | 只给 `x` 时 → `screenshot failed [INVALID_ARGUMENT]: a rectangle needs all four of x, y, width and height, or none of them`，无未处理异常 |
| A8c | 底层链路独立验证 | 通过 | 插件之外直接跑同一套 `System.Windows.Forms` + `System.Drawing` 逻辑：`screen.png` 72 086 bytes、`clip.png` 20 469 bytes、`CLIP_OK` |

实现方式（与「复刻」定位一致）：两个工具都不调用任何模型，只负责「把像素搬进来」。截图用 `Graphics.CopyFromScreen`，剪贴板用 `Clipboard::GetImage`，子进程参数 `-NoProfile -NonInteractive -STA -ExecutionPolicy Bypass`、`stdio: 'ignore'`、超时 `DEFAULTS.timeoutMs`，每次在 `os.tmpdir()` 建私有目录并在 `finally` 里 `rmSync` 删除。退出码语义：`42` → `CLIPBOARD_EMPTY`，`43` → `NO_DISPLAY`，其他非 0 → `CAPTURE_FAILED`；非 Windows → `UNSUPPORTED_PLATFORM`。

### 一个必须记下的坑：改代码后必须重启 App

`install_bundle` 报 `application: "applied"` **只代表 bundle 选择与配置生效，不代表新代码进了内存**。DSH 按文件 URL 缓存 ESM 模块，同一个安装路径上的新 `index.js` 在 `remove_bundle` → 重装 → `set_plugin` 停用/启用之后，运行时仍然是旧模块（实测：注册表里只有旧的 `vision_analyze`，其 description 仍是 0.1.0 文案）。**只有重启 DSH 进程才会重新载入**。重启后三个工具一次性就位。

### profile 同步

`vision-bridge-0.2.0.tgz` 已装进三个 profile（下表为 0.2.0 的记录）：

| profile | 用途 | 结果 |
|---|---|---|
| `desktop` | 当前使用中 | `applied`，三工具可用（A7/A8 实测就在这个 profile 上跑的） |
| `vision-test` | 界面验收（web 模板） | `+ @local/dsh-vision-bridge 0.2.0`，`Done in 662ms`，`file:.../vision-bridge-0.2.0.tgz` |
| `vision-cli` | 命令行验收（headless 模板） | `+ @local/dsh-vision-bridge 0.2.0`，`Done in 611ms`，同上 |

**0.2.1 尚未安装**：本轮只做代码修复、测试与重新打包，没有改动任何 profile。
安装时注意那条老坑——`install_bundle` 报 `applied` 不代表新代码进了内存，
**必须重启 DSH 进程**才会载入新的 `index.js`。

## 0.2.1 修订（针对第三方审查的三项意见）

| # | 审查意见 | 处理 | 证据 |
|---|---|---|---|
| E1 | `ftp://x/a.png` 被当成文件路径，报 `PATH_UNRESOLVED`，使 `download()` 里的 `unsupported protocol` 成为死代码 | 新增 `classifyInput()` 作为唯一分类入口：带 authority 的协议一律进 URL 分支；Windows 盘符永远按路径处理。协议错误码独立为 `UNSUPPORTED_PROTOCOL`，`file:` 额外提示改用普通路径 | `tests/protocol.test.mjs` 7 个用例：`ftp/ftps/file/gopher/custom` 均返回 `UNSUPPORTED_PROTOCOL` 且 `kind: url`，并显式断言 `!= PATH_UNRESOLVED`；`C:\`、`C:/`、`c://`、`D:/` 仍为 `local`；`notes:2026.png` 不误判为协议 |
| E2 | 缺少自动化回归测试 | 新增 `tests/`（harness + contract + protocol），26 个用例 / 54 条断言，纯离线；`package.json` 增加 `test` / `check` / `prepack` / `pack:tgz` | `npm test` → `# tests 26 / # pass 26 / # fail 0`，耗时约 150 ms，不启动 DSH、不联网、不截屏 |
| E3 | 打包混入白名单外文件（0.2.0 的 `docs/ACCEPTANCE.md`），且 README/locale/DETAIL 停留在 0.1.0 文案 | README 补齐三工具契约、输入分类规则、`UNSUPPORTED_PROTOCOL` 与已知边界；locale 增补剪贴板/屏幕；DETAIL 增补分类入口与打包流程；新增 `scripts/pack.mjs`：先跑测试 → 按 `files` 白名单暂存 `package/` → `tar` 打包 → `tar -tzf` 回读比对 → 解包逐文件字节比对 → 打印 SHA-256 | 见下方「发布物」：11 文件、`tar -tzf` 与白名单逐条一致、`cmp` 差异 0 |

顺带记下两个实现细节，避免下次踩：

- `tar` 在 Git Bash 里是 GNU tar，会把绝对路径里的裸盘符 `C:` 读成**远程主机名**，因此打包/校验/解包全部改用相对路径 + `cwd`；`scripts/pack.mjs` 用 `mkdtemp` 在工作目录内闭环。
- `screenshot` 的 `x`/`y` **允许为负**（多显示器虚拟屏坐标可以为负），所以参数校验只约束 `width`/`height` 与「四个参数必须同时给」。审查脚本里曾把它写成「负值应报错」，属于预期写错，测试已按真实契约修正。

## 发布物

当前交付物为 **0.2.1**，由 `npm run pack:tgz`（即 `node scripts/pack.mjs`）生成：

- 路径：`<repo>\dsh-vision-bridge-0.2.1.tgz`（`.tgz` 不入库，由 `npm run pack:tgz` 重建）
- 大小：20 278 bytes
- SHA-256：`89b619122ecd1f1e00848dc2a05f4829950429c996ac6c8bec3ad5d8010656a9`
- 内容 11 个文件 = `package.json` + `files` 白名单 10 项：
  `index.js`、`cordis.patch.yml`、`README.md`、`icon.svg`、`locale/en.json`、
  `locale/zh.json`、`docs/DETAIL.md`、`tests/harness.mjs`、`tests/contract.test.mjs`、
  `tests/protocol.test.mjs`
- 校验方式（脚本自动执行，本轮另做一次独立人工复核）：
  `tar -tzvf` 回读 14 条（11 文件 + 3 目录），与白名单逐条对齐、无多余文件；
  解包后对 11 个文件逐个 `cmp`，**差异 0 个**；把解包目录当独立项目跑 `npm test` 仍是 26/26，
  说明测试不依赖仓库里的其他文件。
- `docs/ACCEPTANCE.md` **不在包内**：它写在 `files` 之外，本文件随记录一起增长也不会改变上面的哈希。
- 历史版本：0.1.0 → `48b39cb2…`（10 160 bytes，8 文件）；0.2.0 → `f7469dffd7ca6c5d9c0fbf14aab3c3eb5ea65c6877c1648a405099c4bdb4ade3`
  （9 文件——多出的正是 `docs/ACCEPTANCE.md`，根因是 `tar -czf` 不读 `files`，0.2.1 换打包脚本后已消除）。
- 打包方式变更原因：`npm pack` 被 PowerShell 执行策略拦截（`npm.ps1` 禁止运行），
  而旧办法 `tar -czf` 会无视 `files`。`scripts/pack.mjs` 同时解决这两点，并把
  「测试 → 打包 → 回读校验」串成一条命令。

> **关于上面这个哈希**：`89b619…` 是 0.2.1 首次打包时的字节指纹，对应当时 11 个文件的包。
> 之后的「开源化整理」改写了 `README.md`、`package.json`（补 `author`/`repository`/`keywords`），
> 并把 `LICENSE` 加入 `files` 白名单，因此**重打出来的包必然不同哈希**（12 个文件）。
> 这不改变任何运行时代码 —— `index.js`、`cordis.patch.yml`、`locale/*` 逐字节未动，
> 测试仍是 26/26。但按「同版本号不得对应不同字节」的规矩，正式再发布时应 bump 到下一个版本，
> 重跑 `npm run pack:tgz` 并在本表登记新哈希与新文件数。仓库里不保留 `.tgz`（已被 `.gitignore` 排除），
> 需要时随时重建。

## 未闭环项与复现步骤

**D1 的「rc.5 全新干净 profile」部分**

会话内的 `plugin_manager` 只能作用于当前 `desktop` profile。命令行这条路已试通到「装」，但撞在一个环境事实上：**全局 npm CLI 的运行时时是 `dsh 0.2.2-rc.1`，而 App 内运行时是 `0.2.2-rc.5`**，包声明 `engines.dsh: "0.2.2-rc.5"` 因此被 rc.1 的 CLI 正当拒绝（并回滚）。要在 rc.5 上补完这一项：

1. 用 rc.5 的运行时新建一个 profile（App 内新建，或把全局 CLI 升级到 rc.5）
2. `dsh plugin --profile <新profile> add "…\vision-bridge-0.1.0.tgz"`（若 `pnpm` 不在 PATH，把 App 自带的 `resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.cjs` 包一层 `pnpm.cmd` 垫到 PATH 前）
3. 确认安装未被版本闸门拒绝，且 `dsh --profile <新profile> --dump-config` 里出现 `vision-bridge` 行与 `config: {}`
4. 在该 profile 里跑 A1、A4、A6 三个用例
5. 若要放宽 `engines.dsh` 为区间，必须先在该区间下端实跑通过，否则保持精确版本

> 附带发现：`dsh plugin` 的版本闸门会先完成 pnpm 安装再校验，被拒时执行 `restored package.json, pnpm-lock.yaml, and node_modules` —— 干净回滚，不会留半装状态。

**D3 的安装方式边界（已闭环）**

用 `.tgz` 安装时 pnpm 装的是实体包，`remove_bundle` 之后目录被完全删除、`package.json` 无残留引用（本轮已实测）。用目录方式安装（开发时常用）时 pnpm 会建一个指向源码的符号链接，`remove_bundle` 不会删它，需要手动清理——这是 pnpm 的行为，不是本插件的残留；插件本身不写任何文件、不起任何后台任务。**结论：交付与验收一律用 `.tgz`。**

## 0.3.0 发布物（2026-11-29 22:5x）

「开源化」发布。**不含任何运行时代码变更**：`index.js`、`cordis.patch.yml`、
`locale/{en,zh}.json` 与 0.2.1 逐字节一致，测试仍 26/26。

- 路径：`<repo>\dsh-vision-bridge-0.3.0.tgz`
- 大小：29 856 bytes
- SHA-256：`3134ec55d3d34d376518d49ef17657dae34df44d7a5ce7f3bb28414e62e2690a`
- 内容 13 个文件 = `package.json` + `files` 白名单 12 项（较 0.2.1 增补 `LICENSE` 与 `CHANGELOG.md`）
- 生成方式：`npm run pack:tgz`，脚本自校验通过 —— 13/13 逐字节一致，测试 26/26
- 版本号 bump 理由：白名单变动使包内容与 0.2.1 不同，而「同版本号不得对应不同字节」，
  故按 SemVer 取 MINOR（新增文件、无行为变更、向后兼容）
- GitHub：tag `v0.3.0` + Release，`.tgz` 作为 Release 附件分发
- 安装：装进目标 profile 后**必须重启 DSH 进程**（详见上文「一个必须记下的坑」）。
  本次源码未变，重启的意义在于让运行时重新指向新安装目录：

  ```
  dsh.cmd plugin --profile desktop add ".\dsh-vision-bridge-0.3.0.tgz"
  ```

- 待办：重启后复跑 A1（本地路径）、A2（URL）、A7（剪贴板）、A8（截屏）四项，
  确认三个工具在 0.3.0 上一次性就位。
