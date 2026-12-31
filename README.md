# OpenAurex

![License: MIT](https://img.shields.io/badge/License-MIT-4da3ff.svg) ![Platform](https://img.shields.io/badge/Platform-Windows%20x64-4da3ff.svg) ![Version](https://img.shields.io/badge/Version-2.3.0-4da3ff.svg)

按住 **F8** 说话，说完就做。DeepSeek 默认，也可接 OpenAI 兼容模型。  
制作人 **Aurex Technology** · v2.3.0

> **English**: A voice-first Windows desktop assistant with full-duplex continuous listening and barge-in correction. Local VAD, audio acceleration proxy, DeepSeek ASR, zero-token local fast path, Electron client and hover-expandable Dynamic Island. MIT licensed.

![客户端](docs/screenshots/01-voice-home.png)

## 输入

| 方式 | 流程 |
| --- | --- |
| 语音（按键） | 按住 `F8` → 松开 → 本机语音代理 → DeepSeek ASR → OpenAurex 引擎立即执行 |
| 语音（全双工） | 开启「连续语音」后持续监听，本地 VAD 80 ms 确认即打断，说话中可直接改口或喊停 |
| 文字 | 输入框回车 → 同样交给 OpenAurex 引擎执行 |
| 画图 | 输入「打开画图画个鸭子」→ 本机绘图技能直接在画图里画出来 |

客户端与原子岛共用同一条对话：原子岛里的回答会写回客户端，客户端的输入也会同步过去。

## 全双工连续语音与打断式纠偏（v2.3.0）

在客户端底栏打开「连续语音」开关即可边执行边插话，无需等引擎跑完再按 F8：

- **本地 VAD**：20 ms PCM16 帧、80 ms 声学确认、240 ms 尾点，CPU 约 0.03 ms/帧（≈0.15%）。确认说话后 80 ms 内触发 `barge-in`，清空引擎队列并令在途 ASR 结果失效（实测 E2E 打断回调 5.8 ms，打断后旧指令下发 0 条）。
- **打断式纠偏**：「不是，换成记事本」→ 本地归一化为 `改：记事本`；「停，别做了」「先别动，取消刚才的操作」→ 本地直接清空队列，**0 token、0 模型请求**；「另外顺便截个图」→ `加：顺便截个图`。
- **本地零 Token 快路径**：「打开记事本 / 计算器 / 画图 / 设置 / 任务管理器」等精确应用启动直接本地执行，不调用模型、不截图；涉及路径、窗口状态或执行的指令仍交给引擎。
- **前后数据、评分与口径**：见 **[docs/DUPLEX-TOKEN-REPORT.md](docs/DUPLEX-TOKEN-REPORT.md)**（综合 **9.1 / 10**）与 `docs/benchmark.json`。要点：提示词活跃 token **-46.0%**、计入对冲重复请求后单请求有效费用 **-27.6%**、纠偏指令 token **-46.6%**、引擎→代理音频带宽 **-83.3%**。

## 画图

像「打开画图画个鸭子」「画一只猫」「画一颗爱心」这类请求交给本机技能处理，不再让视觉模型猜坐标：

- `src/main/sketch.js` 内置 18 种矢量图形（鸭子、猫、狗、房子、星星、爱心、花、树、太阳、鱼、车、雪人、笑脸、月亮、彩虹、圆、方、三角），每种由若干笔画组成。
- 生成一段 PowerShell 脚本：找到或启动画图 → 最大化置前 → 按笔画用真实鼠标左键拖动逐点画出。
- 笔画按 0..1 归一化坐标输出，脚本按窗口客户区自动换算，并做两遍微偏移加粗线条。
- 其它绘图请求仍交给 OpenAurex 引擎，`prompts/*/system.md` 里补充了「在画图里画画」的步骤指导。

## 界面

SpaceX 航天工程风格：深黑单色底、1px 细线网格、等宽遥测字、冷蓝功能色，取消一切彩虹渐变与糖果色，把注意力留给语音与动作。

只有四层：启动动画 → 麦克风准星 → 输入 → 最近动作，底部加一条遥测状态栏；动作日志始终填满剩余空间，不留大片空白。

- **客户端**：窗口默认 960×650，启动时把信标逐笔描出，随后是麦克风（声波圈随语音实时起伏）、`F8` 键帽、输入框、三个图标按钮（执行 / 重启 / 停止）；动作日志占满中下部，底栏显示模型、引擎状态与语音延迟。
- **说话中**：本机代理收到录音即广播 `asr-start`，客户端与原子岛同步进入「识别中」动画——麦克风流光旋转、波纹外扩、核心脉冲，九条声波条由 `requestAnimationFrame` 驱动做有机起伏；识别完成后切到「执行中」状态，声波继续随动作节奏摆动。`prefers-reduced-motion` 下自动退回纯 CSS 动画。
- **原子岛**：顶部居中的黑色胶囊，窗口是固定 472×384 的透明穿透舞台，胶囊在窗口内用纯 CSS 弹性形变（220×46 ⇄ 416×330），不触发原生窗口 resize，因此展开/收起没有透明窗口重绘闪烁。
  - **只有鼠标移到原子上才展开，其余时间保持收起**：主进程每 16 ms 轮询光标位置做命中检测（进入 32 ms、离开 95 ms 防抖），收起时窗口 `setIgnoreMouseEvents(true, { forward: true })` 完全不挡下层窗口点击，展开时恢复交互；内容层尺寸固定、动画只走 `transform`/`opacity` 合成，形变过程无子元素重排，悬停与收起丝滑跟手。
  - `Ctrl+Alt+Space` 唤出时是收起态并隐藏客户端，鼠标移上去自动展开，移开自动收起；关闭即恢复客户端；`Esc` 直接收起原子岛并回到客户端。
  - 收起态只保留光球、声波条与状态点；识别/执行时声波条与光球波纹在胶囊里同样会动。

![原子岛](docs/screenshots/07-island-voice.png)

## 语音加速（本机 `127.0.0.1:17862`）

1. 应用启动拿到 Key 后立即预热上游连接，`/models` 会话打开再保活，之后全程复用长连接。
2. 65 Hz 二阶高通去直流与桌面低频轰鸣，保留语音频段。
3. 自适应噪声门限的 20 ms 帧能量静音裁剪（20% 分位噪声底 + 峰值 6% 阈值 + 低门限外扩），只保留前后 120 ms 缓冲，轻声起音与尾音不被切掉。
4. 立体声自动选能量更强的一路（两路都有语音时取均值），不再固定只读左声道。
5. 多相窗函数 sinc（Kaiser β=5、32 抽头、抗混叠低通）重采样 48k / 44.1k → 16k 单声道：实测 2.10 秒录音从 **197 KB 降到 45 KB**，且不会把 8 kHz 以上成分折叠成混叠噪声。兼容 8/16/24/32 位 PCM、32 位浮点与 WAVE_FORMAT_EXTENSIBLE。
6. 峰值归一化（最高 +12 dB，不削波），远场轻声录音也能拉回识别可靠区间。
7. 上游 429 / 5xx / 网络失败 130 ms 后重试一次，不等引擎自带的 600 ms；若返回空文本，自动用未裁剪的完整音频再试一次，避免裁剪误伤。
8. 常见桌面指令词校正：`既是本 / 记事薄 / 计事本` → 记事本，`计算起` → 计算器，`话图 / 划图` → 画图，`浏揽器 / 流览器` → 浏览器，`设制` → 设置，`管理起` → 管理器（`管理起来` 这类正常短语不动），`v s code` → VS Code，`c h r o m e` → Chrome，`b 站` → B站，`斗音` → 抖音，以及 `打开打开记事本` 这类结巴重复折叠。
9. 识别耗时直接显示在结果卡片上（含音频时长与上传体积）。

DeepSeek ASR 接口没有语言 / 热词参数，语种由它自动判断；上面第 8 步只改写桌面指令词，不改句子意思，也不额外调用大模型。

## 模型

- **默认 DeepSeek**：`deepseek-flash`，请求显式带 `thinking: {type:"disabled"}`（DeepSeek 2026 模型默认开启思考，不关会明显拖慢首字）。
- **OpenAI 兼容**：设置里切到「兼容」，填接口地址、模型名和 OpenAI Key；语音识别仍固定走 DeepSeek ASR（DeepSeek Key 必填）。
- **提示词精简**（`runtime/engine/prompts/*/system.md`、`quick.md`、`tools.toml`、`notes.toml`）：保留全部模板指令标签、工具键与口语纠错/操作套路，删除冗余解释和重复示例；DeepSeek 活跃 token **7,607 → 4,108（-46.0%）**，OpenAI **6,849 → 3,831（-44.1%）**；`test/duplex.test.js` 校验模板与 TOML 键完整性。
- **上下文与节奏调优**（`runtime/engine/settings.toml`）：`small_height 600 → 480`（小图 token -36%）、`jpeg_quality 85 → 78`、`keep_tokens` DeepSeek `18000 → 9000` / OpenAI `32000 → 14000`、`hedge_ms 1500 → 2500` 与 `max_parallel 3 → 2`（降低对冲重复请求率 3.89% → 1.79%）、`mouse.speed = fast`、`screen.quiet_ms 100`、`max_settle_ms 1300`。
- 应用每次启动自动对齐 `runtime/engine/settings.toml`：`[model] provider`、`[provider.*] model/url/effort=none`、`[transcribe.deepseek] url` 指向本机代理；其余设置（提示词、权限、预算、日志）保持不动。

## 快捷键

| 键 | 作用 |
| --- | --- |
| `F8` | 按住说话 |
| `Ctrl + Alt + Space` | 唤出 / 收起原子岛（收起态，鼠标移上去展开） |
| `Ctrl + Alt + Shift + F9` | 开始 / 结束会话 |
| `Ctrl + Alt + Shift + Enter` | 确认不可撤销操作 |
| `Esc` `Esc` | 停止当前任务 |

## 运行

```powershell
# 桌面完整版：双击 OpenAurex.cmd
npm install
npm start          # 客户端
npm run start:island
npm test           # 48 项单元 / 集成测试
npm run bench      # 全双工与 Token 前后对比基准 → docs/benchmark.json
npm run e2e        # Electron 端到端验收 → docs/test-report.json + 截图
```

- API Key：设置里粘贴（Windows 下由 Electron `safeStorage` / DPAPI 加密存 `%APPDATA%\OpenAurex\secret.dat`，不回显、不写日志），或用环境变量 `DEEPSEEK_API_KEY` / `.env`。
  - 安全说明：当系统安全存储不可用时，会退化为 **base64 编码（不是加密）** 落盘，并在日志中告警；`publicConfig().keyStorageMode` 会如实返回 `encrypted` / `base64-fallback`。此类环境请优先使用环境变量传 Key。
- 语音识别必须用 DeepSeek Key；模型可换成任意 OpenAI 兼容服务（OpenAI Key 同样加密存储）。
- 运行 `npm run e2e` 会自动备份并还原 `runtime/engine/settings.toml`，不会污染随仓库发布的默认配置；测试报告中的本机路径已自动脱敏。

## 实测

`npm test` **48/48** 通过；`npm run e2e` **50 项 ALL CHECKS PASSED**（真实 Electron + 真实 OpenAurex 引擎可执行文件 + 本机语音代理 + 模拟 DeepSeek ASR）：

- 真实引擎读取 WAV → 本机代理（高通 + 裁剪 + 抗混叠重采样 + 指令校正）→ 输出 `语音：打开记事本`。
- 全双工链路实测：`bargeIns = 3`、打断回调均值 `5.8 ms`、`localCancels = 1`、`corrections = 1`、纠偏下发 `改：记事本`。
- 客户端与原子岛只渲染「指令 + 动作」，思考过程与中间输出不显示；识别期间两边的声波/波纹动画均进入 `is-listening` 状态。
- 文字与语音在客户端、原子岛双向可用；打开原子岛即隐藏客户端并保持收起，悬停展开（窗口尺寸不变）、离开收起，关闭即恢复客户端。
- 「打开画图画个鸭子」由本机技能解析并执行，不调用模型。
- 模型可在 DeepSeek 与 OpenAI 兼容之间切换，语音始终走 DeepSeek ASR 代理。

报告：`docs/test-report.json`、`docs/benchmark.json`、`docs/DUPLEX-TOKEN-REPORT.md`，截图：`docs/screenshots`。

## 品牌标记

四芒星 + 开口圆环的「信标」标记。矢量轮廓由 `scripts/fit-logo.js` 从原图
`assets/logo-source.jpg` 拟合而来（2048 px 源图残差约 1.5 px），因此客户端、
原子岛、托盘图标和应用图标用的是同一套几何，不会走样。

- `scripts/logo-mark.js`：标记的唯一来源（星形路径、圆环路径、渐变）。
- `assets/logo-source.jpg`：原始参考图。
- `npm run assets`：由上面的模块重新生成 `icon.png / openaurex.ico / tray.png / logo.svg`。

清晰度处理：

- `openaurex.ico` 含 16/24/32/48/64/128/256 七个尺寸，每个尺寸都从矢量单独渲染（不是缩放同一张图）。
- 16 px 用纯星形（去掉细环），24/32 px 用加粗环（0.55），48 px 以上用原图环宽（0.217）。
- 标题栏用深色圆角底 + 银色标记，浅色界面上对比度更高。

## 开屏动画

启动时是「信标点亮」：深黑底上雷达描边与准星渐次点亮，等宽字标 **OPENAUREX**
浮出并带细扫描线，约 1.5 秒后淡出、界面自下方浮起。
全程矢量，`prefers-reduced-motion` 下自动降级为直接显示。

## 目录

```text
src/main/      main.js app.js config.js engine.js engine-config.js sketch.js voice-proxy.js voice-text.js
               vad.js correction.js local-commands.js continuous-voice.js  # 全双工与零 Token 快路径
src/preload/   client-preload.js island-preload.js
src/renderer/  client/(index.html client.css client.js)  island/(index.html island.css island.js)
runtime/engine/  openaurex.exe + prompts/ + defaults/ + settings.toml + 许可证
scripts/       logo-mark.js（品牌标记） fit-logo.js（拟合工具） generate-assets.js run-electron.js benchmark.js
assets/ scripts/ test/ docs/
```

## 与 Skydive 对比

OpenAI Skydive、DeepSeek Harness 的开源 `dsh-skydive` 与 OpenAurex 在架构、语音链路、感知方式、开源深度与成本模型上的逐项对照，见 **[docs/COMPARISON-SKYDIVE.md](docs/COMPARISON-SKYDIVE.md)**。

## 开源说明与贡献

- 客户端、主进程、本机语音加速代理、绘图技能、品牌资源与测试均为 MIT 许可；核心桌面引擎 `runtime/engine/openaurex.exe` 为基于 MIT 许可上游的 Windows x64 预编译二进制，上游版权与全部依赖许可清单见 `THIRD-PARTY-NOTICES.md`、`runtime/engine/LICENSE`、`runtime/engine/THIRD-PARTY-LICENSES.txt`。
- `package.json` 中的 `"private": true` 仅用于阻止误发 npm 包，不影响 GitHub 开源与源码分发。
- 提交前请运行 `npm test`（48 项单元/集成）、`npm run bench`（确定性基准）与 `npm run e2e`（真实 Electron + 引擎 + 模拟 ASR）；不要提交 `.env`、`secret.dat`、`runtime/engine/logs/`、引擎启动自动生成的 `runtime/engine/defaults/settings.toml` 或任何真实 API Key。
- 发现安全问题时请通过 GitHub Security Advisory 私下报告，不要在公开 Issue 中粘贴密钥或私人对话日志。

## 许可

桌面引擎包含 MIT 许可的第三方组件（见 `THIRD-PARTY-NOTICES.md`），Electron 为 MIT。其余代码由 **Aurex Technology** 编写（MIT，见 `LICENSE`）。与 DeepSeek、Google 无关联。
