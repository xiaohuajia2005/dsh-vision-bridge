# Changelog

本项目的所有重要变更都记录在此文件。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

（暂无）

## [0.3.0] - 2026-11-29

**本次发布不含任何运行时代码变更。** `index.js`、`cordis.patch.yml`、`locale/*.json`
与 0.2.1 逐字节一致，测试仍为 26/26。变更集中在开源基建与文档 ——
换句话说，这是一次「把交付物变成可长期维护的仓库」的发布，功能行为与 0.2.1 完全相同。

### Added

- `LICENSE`：MIT 协议，并加入 `files` 白名单，使发布物随包携带许可声明
- `CHANGELOG.md`：本文件，同样进入发布包
- `.gitignore`：排除 `node_modules/`、`*.tgz`、`*.log`、`.env*`、`*.pem`、`*.key`、
  `credentials.json` 等（含逐条 `git check-ignore` 验证）
- `.gitattributes`：`* text=auto eol=lf`，统一按 LF 入库
- `.github/workflows/test.yml`：Windows 上 Node 22 / 24 双版本跑 `node --check` 与 `npm test`，
  零依赖所以不需要 `npm ci`
- `package.json` 元数据：`author`、`repository`、`homepage`、`bugs`、`keywords`（11 个）、
  `license` 声明
- README 的 Actions 实时 CI 徽章

### Changed

- **README 重写为标准项目文档**（10 节）：
  项目简介与「不二次推理」的定位、开发目录 vs profile 安装目录的架构说明
  （含「改了源码为什么必须重新 pack + 重装 + 重启」的三条独立原因）、
  CLI 安装到 profile 与重启生效、三个工具的参数与调用示例、
  `cordis.patch.yml` 四个配置项及取值范围、`npm test` 与 `pack.mjs` 五步流程、
  已知边界、安全说明
- `docs/ACCEPTANCE.md`：三处含本机用户名的绝对路径改为 `<repo>` 与 `~/.dsh/...` 占位；
  补记「0.2.1 的哈希为何在文档修订后不再可复现」

### Fixed

- 0.2.1 时代的一条记录缺陷：`docs/ACCEPTANCE.md` 声称的包内文件数（10 项）
  与实际不符，按补入 `LICENSE` 后的真实内容更正为 11 项（加 `package.json` 共 12 个文件入包）

### Security

- 对已提交内容做密钥扫描（`sk-*`、`ghp_*`、`AKIA*`、`xox[baprs]-*`、`BEGIN … PRIVATE KEY`）
  全部 0 命中；仓库不含任何模型凭据，插件本身也不读取凭据

## [0.2.1] - 2026-11-29

针对第三方审查的三项意见，并补上自动化回归测试。

### Added

- `tests/`：`harness.mjs`（假宿主 context）、`contract.test.mjs`、`protocol.test.mjs`，
  共 26 个用例 / 54 条断言，纯离线，约 150 ms
- `scripts/pack.mjs`：确定性打包链 —— 跑测试 → 按 `files` 白名单暂存 → `tar` 打包 →
  `tar -tzf` 回读比对 → 解包逐文件字节比对 → 打印 SHA-256
- `package.json` scripts：`test` / `check` / `prepack` / `pack:tgz`

### Changed

- `classifyInput()` 成为唯一的输入分类入口：带 authority 的协议一律进 URL 分支，
  Windows 盘符（`C:\`、`C:/`、`c://`）永远按路径处理
- README 补齐三工具契约、输入分类规则、`UNSUPPORTED_PROTOCOL` 与已知边界；
  locale 增补剪贴板/屏幕说明；DETAIL 增补分类入口与打包流程

### Fixed

- `ftp://x/a.png` 之类不被 `^https?://` 匹配的协议会被当成文件路径丢给文件系统，
  报 `PATH_UNRESOLVED`，使 `download()` 里的协议校验分支成为**死代码**。
  现在统一返回 `UNSUPPORTED_PROTOCOL`（`file:` 额外提示改用普通路径）
- 打包混入白名单外文件：0.2.0 的包里多出了 `docs/ACCEPTANCE.md`（9 个文件而不是 8 个），
  根因是裸 `tar -czf` 不读 `files`。改用 `scripts/pack.mjs` 后已消除

## [0.2.0] - 2026-11-29

### Added

- `vision_clipboard`：读取系统剪贴板里的位图。不做持续监听，也不修改剪贴板；
  剪贴板里是文字或文件时返回 `CLIPBOARD_EMPTY`
- `screenshot`：截取主显示器全屏，或显式指定矩形区域（`x`/`y` 允许为负，适配多显示器虚拟屏坐标）。
  截取一次即结束，不留后台录制
- 两个新工具与 `vision_analyze` 共用同一条「取字节 → 验魔数 → 落库 → 返回图片块」链路，
  通过 PowerShell（`Graphics.CopyFromScreen` / `Clipboard::GetImage`）取像素，
  临时文件写在 `os.tmpdir()` 的私有目录并在 `finally` 中删除

### Changed

- `locale/{zh,en}.json` 的面板标题与说明增补剪贴板/屏幕能力

## [0.1.0] - 2026-11-29

首个版本。

### Added

- `vision_analyze`：从本地路径（经 `ctx.fs`，沙箱策略照常生效）、`http(s)` 网址
  （受控下载，默认拒绝环回与内网地址）、`data:` URL（base64 解码）载入一张图片
- 媒体类型由**魔数**判定，不信任扩展名，也不信任 `data:` URL 里声明的类型
- 图片经 `ctx.attachments.saveImage()` 落库，以 `{ type: 'image', attachment }`
  作为工具结果返回，主模型在同一轮推理里直接看见像素 —— 插件自身不做任何模型推理，
  也不持有任何 API Key
- 所有失败收敛为 `{ ok: false, code, message }`，不向工具边界外抛裸异常
- 配置项 `maxImageBytes` / `maxUrlLength` / `timeoutMs` / `allowPrivateNetwork`，
  在激活时做字段级校验，非法值直接使插件加载失败
- 零静态 import：所有能力经 `ctx` 获取，使「目录 link 安装」与「tarball 安装」两条路径都能加载

[Unreleased]: https://github.com/xiaohuajia2005/dsh-vision-bridge/commits/main
[0.3.0]: https://github.com/xiaohuajia2005/dsh-vision-bridge/releases/tag/v0.3.0
