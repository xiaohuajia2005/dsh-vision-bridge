# dsh-vision-bridge

**给主模型一双眼睛。** 把本地路径、网址、`data:` URL、系统剪贴板或当前屏幕上的图片，原样送进这一轮对话 —— 不经过第二个模型转述。

[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![test](https://github.com/xiaohuajia2005/dsh-vision-bridge/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/xiaohuajia2005/dsh-vision-bridge/actions/workflows/test.yml)
[![node](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org)
[![tests](https://img.shields.io/badge/tests-26%20passed-brightgreen.svg)](./tests)
[![dsh](https://img.shields.io/badge/dsh-0.2.2--rc.5-informational.svg)](https://github.com/deepseek-ai)

> A DSH (Cordis) bundle plugin. It loads an image from a filesystem path, an `http(s)` URL, a
> `data:` URL, the clipboard, or the screen, validates it by magic bytes, commits it through the
> host attachment store, and returns the picture itself as a tool result — so the main model sees
> the pixels in the same turn. No second model, no API key, no transcription layer.

---

## 1. 项目简介

主模型本身就能看图，但它只看得见**已经进入本次请求**的图片：用户粘贴的、附件里的、`read_image`
读出来的。如果一张图只是磁盘上的一个路径、一个网址，或者一段 `data:` URL 文本，对模型而言
那只是字符，不是像素。

`dsh-vision-bridge` 补的就是这一步：**把「图在哪里」变成「模型看得见」。**

它提供三个工具，共用同一条「取字节 → 验魔数 → 落库 → 返回图片块」的链路，区别只在字节从哪来：

| 工具 | 图片来源 | 典型场景 |
|---|---|---|
| `vision_analyze` | 本地路径 / `http(s)` 网址 / `data:` URL | 「看看 `D:\shots\error.png` 报什么错」 |
| `vision_clipboard` | 系统剪贴板里的位图 | 「我刚截图复制了，你看一下」 |
| `screenshot` | 主显示器全屏，或指定矩形区域 | 「看看我现在屏幕上是什么」 |

原生接入的含义是：取字节走宿主已授权的通道（`ctx.fs`），落库走宿主的附件库
（`ctx.attachments.saveImage()`），注册走宿主的工具表（`ctx.tools.register()`）。
因此沙箱策略、附件大小/像素限额、卸载清理，都与内置工具完全一致 —— 它不是绕过宿主另开一条路，
而是接在宿主已有的链路上。

### 为什么不在插件里再调一次视觉模型

社区常见做法是插件内部调用一次视觉模型，把图转成文字描述塞回主模型。那确实能「看图」，
但那是**转述**：细节在第一次描述时就已经丢掉了，而且等于在插件里偷偷路由了一次模型调用。

这里反过来 —— 插件只负责把图片**送到**，判断留给主模型。所以本插件：

- 不做任何模型推理，**不读任何 API Key**（全仓库无模型凭据，见第 9 节）；
- 不产生「第二个模型的转述」，同一轮推理里模型直接看见原始像素；
- 返回一张图 + 一段极短的来源信封，之后模型可以继续调 `web_search` / `web_fetch` 查证。

---

## 2. 架构：开发目录 vs 安装目录

这是本项目最容易踩的坑，先讲清楚。

```
源码目录  ──npm run pack:tgz──▶  *.tgz  ──dsh plugin add──▶  profile/node_modules  ──重启进程──▶  运行时
（你编辑的）                    （发布物）                    （解包得到的副本）              （载入新模块）
```

| | 开发目录 | profile 安装目录 |
|---|---|---|
| 路径 | 你 clone 本仓库的位置 | `<profile>/node_modules/@local/dsh-vision-bridge/` |
| 内容 | 源码、测试、打包脚本 | 由 `.tgz` 解包得到的**实体拷贝**（非软链） |
| 谁读它 | 只有你、`npm test`、`pack.mjs` | DSH 运行时 |
| 改这里会生效吗 | —— | 不会。它只是上一版 `.tgz` 的快照 |

典型路径示例：

- 开发目录：`D:\work\vision-bridge\`（任意位置，Git 仓库根）
- 安装目录：`%USERPROFILE%\.dsh\profiles\desktop\node_modules\@local\dsh-vision-bridge\`

### 为什么改了源码必须重新 pack + 重装 + 重启

三个独立的原因，缺一不可：

1. **运行时读的是副本。** profile 里那份是 `.tgz` 解出来的实体文件，不是指向你源码的捷径。
   你改了源码目录里的 `index.js`，profile 里那份一个字节都不会动。
2. **包内容由 `files` 白名单决定。** `package.json#files` 列出进包的 10 个文件；
   不在名单里的文件（例如 `docs/ACCEPTANCE.md`）永远进不了包。所以「随手改完直接装」不成立，
   必须重新走 `pack.mjs`，它才会按白名单重新暂存。
3. **ESM 按文件 URL 缓存模块。** 即使你把文件替换掉了，已经跑起来的进程里仍然是旧模块 ——
   实测 `remove_bundle` → 重装 → 停用/启用走完一轮，注册表里还是旧代码。
   **只有重启 DSH 进程才会重新载入。**

> 记一条容易误判的事实：安装接口返回 `application: "applied"` 只代表
> **bundle 选择与配置生效**，不代表新代码进了内存。看到 `applied` 就去验证新行为，会得到假阴性。

### 目录安装（link）与 tarball 安装的取舍

用目录方式安装（`pnpm add link:...` 或插件管理器的「从目录安装」）能省掉 pack 这一步，改完刷新即可，
适合反复调试。但有两个代价：一是 pnpm 会建一个指向源码的符号链接，`remove_bundle` **不会**删除它，
需要手动清理；二是按 realpath 解析模块，工作区外的包（`@deepseek-ai/schemastery` 等）会
`MODULE_NOT_FOUND`（这也是本包「零静态 import」的直接原因，见第 8 节）。

**结论：交付与验收一律用 `.tgz`。**

---

## 3. 快速开始

### 前置条件

| 项 | 要求 | 说明 |
|---|---|---|
| Node.js | `>= 22` | 仅开发/测试需要；运行时由 DSH 自带 |
| DSH | `0.2.2-rc.5`（精确版本） | `package.json#engines.dsh` 写死，版本不匹配会被**安装闸门拒绝并回滚** |
| 操作系统 | Windows 10/11 | `vision_analyze` 全平台可用；`vision_clipboard` / `screenshot` 仅 Windows |

> `engines.dsh` 故意写成精确版本而不是区间：没有在某个版本上实测过，就不声称兼容。
> 版本闸门真实触发过一次（rc.1 的全局 CLI 拒绝安装并干净回滚），说明它不是装饰。

### 安装步骤

```powershell
# 1) 打包（内部先跑测试，任何一条失败即中止）
npm run pack:tgz
#    → dsh-vision-bridge-0.2.1.tgz，并打印 SHA-256

# 2) 装进目标 profile
#    注意：全局 npm 装的 dsh 是 0.2.2-rc.1，会被版本闸门拒绝；
#    必须用 App 自带、与运行态一致的 rc.5 CLI。
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" `
    plugin --profile desktop add ".\dsh-vision-bridge-0.2.1.tgz"
```

安装成功的标志：`package.json` 的 `dependencies` 出现
`"@local/dsh-vision-bridge": "file:.../dsh-vision-bridge-0.2.1.tgz"`，
`dsh.profile.bundles` 末尾出现 `"@local/dsh-vision-bridge"`，
且 `node_modules\@local\dsh-vision-bridge\` 是一个实体目录（不是符号链接）。

### ⚠️ 然后必须重启

**完全退出 DSH，再重新启动。** 关窗口不算 —— 进程还在，模块缓存还在，新代码不会载入。
Windows 上请在托盘里退出，或在任务管理器里确认没有残留进程后再启动。

只有 `desktop` profile 是「App 独占」的：它的配置树由 Electron 应用管理，
CLI 的 `--dump-config` 会被拒绝（`managed exclusively by the Electron application`）。
CLI 自己创建的 profile（如 `vision-verify`）上则可以用 `--dump-config` 核对插件行。

### 验证

重启后在 App 里直接发一句：

```
用 screenshot 看一下我现在屏幕上是什么
```

能返回一张图 + `<source>screen</source>` 信封即安装成功。也可以问「你现在有哪些工具」，
应能看到 `vision_analyze`、`vision_clipboard`、`screenshot` 三个。

### 卸载

```powershell
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" `
    plugin --profile desktop remove @local/dsh-vision-bridge
```

用 `.tgz` 安装时，卸载后目录会被完全删除、`package.json` 无残留引用。
插件本身没有 timer、watcher 或后台循环，卸载即彻底释放。

---

## 4. 工具参数与调用示例

三个工具的返回值结构一致：

```jsonc
{
  "ok": true,
  "source": "D:/shots/error.png",   // 来源描述
  "kind": "local",                  // local | url | data | clipboard | screen
  "mediaType": "image/png",
  "width": 1280,
  "height": 720,
  "bytes": 48213,
  "attachmentId": "sha256:9f2c…"    // 内容哈希
}
```

失败时 `ok: false` 并追加 `code` + `message`，**不抛裸异常**。

### `vision_analyze`

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `image` | string | 是 | 本地路径 / `http(s)` 网址 / `data:image/...;base64,...` |
| `prompt` | string | 否 | 本次关注点，作为 `<focus>` 附在图片旁，不替代模型自己的阅读 |

```jsonc
vision_analyze({
  image: "D:/shots/error.png",
  prompt: "这个对话框在报什么错？把错误码逐字给我"
})
```

```jsonc
vision_analyze({ image: "https://www.python.org/static/img/python-logo.png" })
```

```jsonc
vision_analyze({ image: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg..." })
```

输入形式的判定规则（`classifyInput()`，唯一分类入口）：

| 输入形态 | 判定 | 后续处理 |
|---|---|---|
| `data:` 前缀 | `data` | base64 解码；非 base64 → `INVALID_DATA_URL` |
| 带协议 + authority（`http://`、`https://`、`ftp://`、`file://`、`custom://`…） | `url` | 一律交给 `download()` 的协议校验，**只放行 `http:` / `https:`** |
| Windows 盘符（`C:\a.png`、`C:/a.png`、`C://a.png`） | `local` | 永远是路径，不当协议 |
| 其余 | `local` | 走 `ctx.fs`（沙箱/挂载策略照常生效） |

> 0.2.1 修掉的一个边界：此前 `ftp://x/a.png` 不匹配 `^https?://`，被当成文件路径丢给文件系统，
> 报 `PATH_UNRESOLVED`，使 `download()` 里的协议分支成为**死代码**。现在它返回
> `UNSUPPORTED_PROTOCOL`（`file:` 额外提示改用普通路径），并由 `tests/protocol.test.mjs` 锁住。

模型实际收到的是两个内容块 —— 一段来源信封 + 图片本体：

```
<source>D:/shots/error.png</source>
<type>image</type>
<content>
image/png image, 1280x720 px, 48213 bytes
</content>
<focus>这个对话框在报什么错？把错误码逐字给我</focus>
```

（第二块是 `{ type: 'image', attachment }`，即真正的像素。）

### `vision_clipboard`

无必填参数。读一次剪贴板位图，取完即返回，**不持续监听，也不修改剪贴板**。

| 参数 | 类型 | 说明 |
|---|---|---|
| `prompt` | string | 可选关注点 |

```jsonc
vision_clipboard({ prompt: "读出这张表里的四根柱子数值" })
```

| 错误码 | 含义 |
|---|---|
| `CLIPBOARD_EMPTY` | 剪贴板里没有位图（复制的是文字/文件时如此） |
| `CAPTURE_FAILED` | PowerShell 助手非 0 退出 |
| `UNSUPPORTED_PLATFORM` | 非 Windows |

只取位图，不解析复制的文件路径或 HTML 片段。

### `screenshot`

| 参数 | 类型 | 说明 |
|---|---|---|
| `x` / `y` / `width` / `height` | integer | 矩形区域。**四个一起给，或都不给**（都不给＝主显示器全屏） |
| `prompt` | string | 可选关注点 |

```jsonc
// 主显示器全屏
screenshot({ prompt: "看看我现在屏幕上是什么" })

// 一个矩形区域
screenshot({ x: 0, y: 0, width: 700, height: 420, prompt: "读一下这个窗口的菜单" })
```

- `x` / `y` **允许为负** —— 多显示器的虚拟屏坐标可以为负，这是合法输入，不是错误；
- 只给部分参数 → `INVALID_ARGUMENT`（`a rectangle needs all four of x, y, width and height, or none of them`）；
- `width` / `height` 必须为正整数且 `<= 16384`；
- 无主显示器 → `NO_DISPLAY`；
- 截取是一次性的，截完就结束，不留任何后台录制。

### 组合用法

`vision_analyze` 与 `web_search` / `web_fetch` 同处一个工具集，可自由组合：

```
vision_analyze("chart.png")  →  读出 Q1=120 / Q2=185 / Q3=150 / Q4=230
web_search("2026 Q1 Q2 Q3 Q4 revenue 120 185 150 230")  →  查证是否有外部来源
→ 分别陈述「图里写的」与「外部能证实的」
```

---

## 5. 配置项

四个配置项，写在包自带的 `cordis.patch.yml` 里：

```yaml
- insert:
    - id: vision-bridge
      name: '@local/dsh-vision-bridge'
      config:
        maxImageBytes: 10485760        # 单图字节上限，1024 .. 50331648（48 MiB）
        maxUrlLength: 8192             # 网址长度上限，>= 64
        timeoutMs: 30000               # 下载 / 截屏超时，1000 .. 300000
        allowPrivateNetwork: false     # 是否允许访问环回与内网地址
```

| 字段 | 默认值 | 合法范围 | 作用 |
|---|---|---|---|
| `maxImageBytes` | `10485760`（10 MiB） | `1024 .. 50331648` | 单图字节上限。下载时先看 `content-length`，再逐块累计，超限立刻中止；本地文件与截屏结果同样受此限制 |
| `maxUrlLength` | `8192` | `>= 64` | 网址长度上限，超长直接 `URL_TOO_LONG`，不做截断 |
| `timeoutMs` | `30000` | `1000 .. 300000` | 下载与 PowerShell 截屏的超时 |
| `allowPrivateNetwork` | `false` | boolean | 为 `false` 时拒绝环回/内网字面量地址（`PRIVATE_NETWORK_BLOCKED`） |

非法配置在**激活时**失败，并逐字段说明，不会静默降级：

```
vision-bridge: invalid config
- maxImageBytes must be <= 50331648 (48 MiB, the upstream request ceiling)
```

未知字段同样报错（`unknown config field "xxx"`），防止拼写错误被静默忽略。

> **为什么设置界面里没有这几项？** 因为本包不导出 `Config`（零静态 import 的直接后果），
> `Config.listConfigs` 里它是 `status: "absent"`，所以设置面板没有可填字段。
> 四个配置项**只能**写进 `cordis.patch.yml`。这是有意的取舍：
> 走 schema 需要 `@deepseek-ai/schemastery`，而工作区目录 link 安装时按 realpath 解析会
> `MODULE_NOT_FOUND`，会弄坏官方开发路径。代价是配置入口只剩一个文件，换来的是两种安装方式
> 都能正常加载。

---

## 6. 开发与测试

项目零运行时依赖，`git clone` 之后无需 `npm install`。

```bash
npm test          # 26 个用例 / 54 条断言，纯离线，约 150 ms
npm run check     # 再加一遍 node --check index.js
npm run pack:tgz  # 测试 → 打包 → 回读校验 → 打印 SHA-256
```

### 测试怎么做的

测试直接 `import` 发布用的 `index.js`，用一个假宿主 context 驱动 `apply()` ——
不启动 DSH、不联网、不截屏、不需要模型凭据。覆盖：

- 工具注册（三个工具名齐全）、注入声明、并发安全标记；
- 配置校验（越界值、类型错误、未知字段）；
- 输入分类（`data` / `url` / `local` 三分支，盘符不与协议混淆）；
- 协议拦截（`ftp` / `ftps` / `file` / `gopher` / `custom` → `UNSUPPORTED_PROTOCOL`，
  并显式断言**不等于** `PATH_UNRESOLVED`）；
- 各类结构化失败（`NOT_FOUND`、`INVALID_URL`、`URL_TOO_LONG`、`PRIVATE_NETWORK_BLOCKED`…）；
- 附件层错误映射（`IMAGE_TOO_MANY_PIXELS` 等透出为模型可读的 `code`）；
- 输出 schema 与渲染信封。

SSRF 相关用例只验证「拦截发生在请求之前」，**不做真实外网请求**。

### `pack.mjs` 做了什么

不使用 `npm pack`，而是自己实现一条可复现的打包链（`scripts/pack.mjs`）：

1. 跑测试，失败即中止 —— 测试是闸门，不是建议；
2. 按 `package.json#files` 白名单 + `package.json` 本身，暂存到临时目录的 `package/`；
3. 在临时目录内用相对路径 `tar -czf` 打包
   （GNU tar 会把绝对路径里的裸盘符 `C:` 读成**远程主机名**，所以必须避开绝对路径）；
4. `tar -tzf` 回读包内清单，与白名单逐条比对：缺文件、多文件、越界目录，任一不符即中止；
5. 解包后对每个文件做字节比对（`equals`），再打印大小与 SHA-256。

设计动机：`npm pack` 在受限的 PowerShell 执行策略下不可用；而裸 `tar -czf` **不读 `files`
白名单** —— 0.2.0 就是这样把 `docs/ACCEPTANCE.md` 打进了包（9 个文件而不是 8 个）。
现在这条链在自己身上抓过一次回归，不会再发生。

### 本地调试的两种姿态

| 姿态 | 做法 | 适用 |
|---|---|---|
| 快速迭代 | 目录/link 安装，改完停用→启用或重启 | 反复改 `index.js`，不想每次 pack |
| 交付验收 | `pack:tgz` + `plugin add` + 重启 | 要验证的必须是**将被交付的那一份字节** |

两者不要混：用目录安装验证通过，不代表 tarball 里的内容也对（白名单、文件缺失都可能出问题）。

### 项目结构

```
vision-bridge/
├── index.js                 # 全部实现：分类、下载、魔数嗅探、三个工具、配置校验
├── cordis.patch.yml         # bundle 补丁：插件行 + 默认 config
├── package.json             # 元数据、files 白名单、scripts、engines
├── icon.svg                 # 面板图标
├── locale/{en,zh}.json      # 面板标题与说明
├── tests/
│   ├── harness.mjs          # 假宿主 context（tools / fs / attachments / llm）
│   ├── contract.test.mjs    # 工具契约、配置、失败码、渲染
│   └── protocol.test.mjs    # 输入分类与协议拦截
├── scripts/pack.mjs         # 确定性打包 + 校验
├── docs/
│   ├── DETAIL.md            # 实现要点与设计取舍
│   └── ACCEPTANCE.md        # 真机验收记录（不入包）
├── .gitignore
├── .gitattributes
├── LICENSE
└── README.md
```

---

## 7. 已知边界

- **只处理静态图片**：不做视频帧、GIF 动画语义、PDF 页面。支持 PNG / JPEG / GIF / WebP，
  类型由**魔数**判定，不信任扩展名，也不信任 `data:` URL 里声明的类型
  （不一致时报 `MEDIA_TYPE_MISMATCH`）。
- **剪贴板与截屏只有 Windows 实现**：PowerShell + `System.Windows.Forms` / `System.Drawing`，
  子进程参数 `-NoProfile -NonInteractive -STA -ExecutionPolicy Bypass`，`stdio: 'ignore'`，
  每次在 `os.tmpdir()` 建私有目录并在 `finally` 里删除。退出码承载语义：
  `42` → `CLIPBOARD_EMPTY`，`43` → `NO_DISPLAY`，其他非 0 → `CAPTURE_FAILED`，
  非 Windows → `UNSUPPORTED_PLATFORM`。
- **SSRF 防护按主机字面量判断**：不做 DNS 解析，也不复检 302 之后的最终地址；
  IPv6 字面量（如 `::ffff:127.0.0.1`）目前不在拦截表内。
  默认 `allowPrivateNetwork: false` 时，建议只对可信网址使用本工具。
- **不注册 `web_search` / `web_fetch`**：宿主已有 `@deepseek-ai/dsh-tool-web`，
  重复注册会造成同名冲突。两组工具在同一工具集中共存。
- **图片引用通过一张上限 32 条的 Map 在渲染期传递**，卸载插件即释放；
  超出后最早的条目会被挤出，此时渲染退化为一句「图片已不可用」。
- **零静态 import**：所有能力经 `ctx` 获取，配置校验手写在 `apply()` 里完成。
  这是为了让「目录 link 安装」和「tarball 安装」两条路径都能加载，代价是设置界面无配置项。

---

## 8. 实现要点（简）

- **不信任声明**：媒体类型一律由魔数判定；`data:` URL 声明类型与字节不符 → `MEDIA_TYPE_MISMATCH`。
- **下载有界**：先看 `content-length`，再逐块累计，超限立刻中止。
- **失败可读**：所有异常收敛成 `{ ok: false, code, message }`，模型看到错误码而不是一段栈。
- **零常驻**：`screenshot` / `vision_clipboard` 用 `spawnSync` 跑一段 PowerShell，
  把 PNG 写进 `os.tmpdir()` 下的私有目录，读完即 `rmSync`。没有 timer、watcher、后台循环。
- **模型能力探测**：`apply()` 时通过 `ctx.llm` / `ctx.get()` 探测当前模型是否声明了图片输入，
  不可用则跳过探测而不是让插件加载失败；运行时若确认不支持，返回 `IMAGE_UNSUPPORTED_MODEL`。

更细的取舍写在 [`docs/DETAIL.md`](./docs/DETAIL.md)，真机验收记录（含每个错误码的实测证据）
写在 [`docs/ACCEPTANCE.md`](./docs/ACCEPTANCE.md)。

---

## 9. 安全说明

- 本仓库**不含任何模型 API Key 或凭据**。插件本身不调用模型，也不需要凭据。
- `.gitignore` 已排除 `.env*`、`*.pem`、`*.key`、`*.p12`、`credentials.json` 等；
  打包产物 `*.tgz` 与 `node_modules/` 同样不入库。
- 唯一的外部输入是用户传入的网址。默认拒绝环回与内网地址；开启 `allowPrivateNetwork`
  前请确认你只对可信网址使用它。
- 插件申请的能力仅三项：`['tools', 'fs', 'attachments']`，不多要。

---

## 10. 许可证

[MIT](./LICENSE) © 2026 xiaohuajia2005
