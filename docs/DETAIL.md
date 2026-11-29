# 识图桥（dsh-vision-bridge）

## 定位

把「图在哪里」和「模型能看见」之间那一步补上。

DSH 的主模型路由在本机已声明 `inputModalities: ["text", "image"]`，也就是 `deepseek-flash`
能直接看图。缺口在于：模型只看得见已经进入请求的图片。一个磁盘路径、一个网址、一段
`data:` URL 文本，对模型而言都只是字符。

## 实现要点

- **不做第二次推理。** 插件不调用任何模型 API，不持有 API Key。它取字节、验格式、落库，
  然后把图片内容块返回给主模型。避免「第二个模型转述一次」造成的信息损耗与隐性路由。
- **走宿主已授权的通道。** 本地读取经 `ctx.fs`，附件落库经 `ctx.attachments.saveImage()`，
  工具注册经 `ctx.tools.register()`。因此沙箱策略、附件限额与卸载清理都和内置工具一致。
- **不信任声明。** 媒体类型一律由魔数判定；`data:` URL 声明的类型与实际字节不一致时报
  `MEDIA_TYPE_MISMATCH`。
- **输入分类只有一个入口。** `classifyInput()` 决定走 `data` / `url` / `local` 三条分支之一：
  带 authority 的协议一律进 URL 分支，由 `download()` 的协议校验统一拒绝；Windows 盘符
  永远按路径处理。0.2.1 之前 `ftp://` 被当成路径、报 `PATH_UNRESOLVED`，协议分支成了死代码，
  现在这条路径由 `tests/protocol.test.mjs` 锁住。
- **下载有界。** 先看 `content-length`，再逐块累计，超限立刻中止；默认拒绝环回与内网地址。
- **失败可读。** 所有异常都收敛成 `{ ok: false, code, message }`，模型看到的是错误码而不是
  一段栈。
- **截图与剪贴板零常驻。** `screenshot` / `vision_clipboard` 用 `spawnSync` 跑一段 PowerShell
  （`Graphics.CopyFromScreen` / `Clipboard::GetImage`），把 PNG 写进 `os.tmpdir()` 下的私有目录，
  读完即 `rmSync`；`stdio: 'ignore'`，不开口管道。退出码承载语义：`42` → `CLIPBOARD_EMPTY`，
  `43` → `NO_DISPLAY`，其他非 0 → `CAPTURE_FAILED`，非 Windows → `UNSUPPORTED_PLATFORM`。

## 测试与打包

`npm test` 直接 import 发布用的 `index.js`，用假宿主 context 驱动 `apply()`，离线运行。
`npm run pack:tgz` 先跑测试，再按 `package.json#files` 白名单逐文件暂存到 `package/`，
用 `tar` 打包，随后 `tar -tzf` 回读条目、解包逐文件字节比对，最后打印 SHA-256。
不依赖 `npm pack`（本机被 PowerShell 执行策略拦），也不会像 `tar -czf` 那样把白名单外的
文件带进包里。

## 与联网搜索的关系

`vision_analyze` 与 `web_search` / `web_fetch` 在同一工具集中共存。典型组合是：
先 `vision_analyze` 看清截图里的内容，再 `web_search` 查证其中提到的事实，最后把两者分开陈述。
