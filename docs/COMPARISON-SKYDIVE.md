# OpenAurex vs Skydive 对比报告

> 信息截止：**2026-12-31**；OpenAurex 版本 **v2.3.0**（全双工连续语音 + Token 效率升级版）。
> 所有数据均来自双方公开文档、GitHub 仓库与本地项目实测，未做跨口径推算。

---

## 0. 先澄清：「Skydive」指什么

当前「Skydive」在桌面 AI 语境下有三个容易混淆的对象，本报告以**前两者**为主要对比基准：

| 对象 | 本质 | 许可 |
| --- | --- | --- |
| **OpenAI Skydive** | ChatGPT 桌面应用内置的高速实时 Computer Use 功能，GPT‑6 系列驱动 | 闭源商业订阅 |
| **[bandageok1223/dsh-skydive](https://github.com/bandageok1223/dsh-skydive)** | DeepSeek Harness（DSH）的开源语音 / 圈选 / Computer Use 插件，Windows + macOS | MIT |
| 其他社区变体 | 如 `anfreshman/dsh-skydive`（142★，纯 DeepSeek 极速版）、`Valen-Team/open-skydive`、`saadkamal/opensky` 等 | 多为 MIT / Apache-2.0 |

OpenAI Skydive 是品类性能标杆；`dsh-skydive` 是与 OpenAurex 同属 DeepSeek 生态、同为 Windows 优先的**最近开源竞品**。下文分别对照。

---

## 1. 总览对比

| 维度 | **OpenAurex v2.3.0** | **OpenAI Skydive** | **dsh-skydive (bandageok1223, 1.7.5 / 1.7.14)** |
| --- | --- | --- | --- |
| 产品定位 | 独立 Windows 语音桌面引擎 + 客户端 / 原子岛 | ChatGPT 内置实时语音桌面代理 | DSH 悬浮输入层插件，指令交给 DSH 的 Skydive 模式 |
| 开源程度 | **MIT**：客户端、语音代理、UI、测试全部开源；核心 `openaurex.exe`（26 MB）为基于 MIT 上游的预编译二进制 | 闭源 | **MIT**：TypeScript / pnpm monorepo 完整源码；Electron helper 运行时首次下载约 124–150 MB |
| 运行依赖 | Electron 45 + 内置引擎 + DeepSeek API Key，零宿主 | ChatGPT 桌面应用 + Pro / Business Premium 订阅 | DeepSeek Harness `0.3.0-rc.2`（兼容 `>=0.1.7-rc.2 <0.4.0-0`）+ 可选 OCR 依赖 ~274 MB |
| 平台 | **Windows x64 only** | macOS 26+ / Windows 10 2004+ / Windows 11（Windows 于 2026-12-18 接入） | Windows x64 / macOS |
| 模型 | 默认 `deepseek-flash`（显式关闭思考），可切 OpenAI 兼容 | GPT‑6 系列（基准为 GPT‑6.1 Terra） | 跟随 DSH 宿主已配置模型 |
| 语音输入 | **按住 F8** 或**全双工连续语音**；本地 VAD 80 ms 确认即打断、本地纠偏与零 Token 快路径；本机 `127.0.0.1:17862` 加速代理 → DeepSeek ASR | 连续音频 Token 流直入模型，边说边执行、可随时打断 | 可选连续语音（默认关闭），本地 SenseVoice ASR + Matcha/Vocos TTS |
| 屏幕感知 | 引擎侧截图视觉（screen vision） | **连续桌面实时视频流 + 音频流**，不逐帧截屏等待 | 原生窗口枚举 + 可选本地 RapidOCR（0.4–1 s/张）+ 官方 CUA 工具 |
| 交互形态 | 960×650 客户端 + 顶部悬停展开原子岛（固定舞台、CSS 形变） | ChatGPT 侧边栏 / 快捷键 + 屏幕叠加文字、绘图、标注 | 顶部鲸鱼标识悬浮栏 + Windows `Alt` 拖圈圈问 + 左/中/右吸附 |
| 操作执行 | 内置引擎经 stdin/stdout 执行桌面动作；本地确定性绘图技能（18 种矢量图） | GPT‑6 直接连续输出动作 | DSH 官方 Computer Use 工具，不直接调系统脚本模拟点击 |
| 安全与接管 | 引擎层不可逆操作确认；客户端「执行 / 仅预演」切换；F8 / Esc 停止 | 服务端实时安全闸 + 危险动作暂停确认；**移动鼠标即接管** | 官方 CUA 应用授权、`sky-speed-guard`、物理键鼠输入接管、`Esc` 停止 |
| 成本 | 自付 DeepSeek API（按量，本地代理压缩上传体积） | 订阅额度：Pro 100 5 h/周、Pro 200 10 h/周、Pro 500 默认 25 h/周（最快档 2.7 h/周）、Business Premium 5 h/周 | 自付模型 API + 本地识别/合成模型可选 |
| 自动化测试 | **48 项单元/集成测试 + 50 项 Electron E2E**（真实引擎 + 模拟 ASR + 9 张截图）+ 确定性前后基准 `docs/benchmark.json` | 官方 OSWorld 2.1 基准 | 合成 GUI 定位回测、OCR 延迟测试、速度实验、`pnpm typecheck` |
| 社区规模 | 首次开源 | 官方产品 | 4★ / 4 fork（2026-12-17 建库，GitHub API） |

---

## 2. 关键能力逐项拆解

### 2.1 语音链路：OpenAurex 的核心工程优势

OpenAurex 把「按住 F8 → 识别 → 执行」这条链路做到了极高的完成度，全部在本机 `127.0.0.1:17862` 代理中完成，不额外调用大模型：

- 65 Hz 二阶高通去直流与桌面低频轰鸣；
- 20 ms 帧能量自适应静音裁剪（20% 分位噪声底 + 峰值 6% 阈值 + 低门限外扩，前后保留 120 ms）；
- 立体声自动选强声道 / 双声道语音取均值；
- **Kaiser β=5、32 抽头多相窗函数 sinc 抗混叠重采样** 48k/44.1k → 16k 单声道 PCM16：README 实测 2.10 s 录音 **197 KB → 45 KB**，且避免 8 kHz 以上折叠混叠；
- 峰值归一化（最高 +12 dB 不削波）、上游连接预热与保活、429/5xx 130 ms 快速重试、空文本时未裁剪音频重试；
- 保守的桌面指令词同音字 / 结巴校正（不改句子语义）。

对比之下：
- **OpenAI Skydive** 直接把连续音频 Token 流送进 GPT‑6，省掉了 ASR 中间态，支持"没说完就开始执行"和随时自然语言打断，这是架构级的代差；
- **dsh-skydive** 的语音是**可选连续聆听**（默认关闭），走本地 SenseVoice，无需联网 ASR，但常开麦克风无声源分离，环境人声可能误触发，且首次需下载本地模型。

**小结**：OpenAurex 在「按键说话 + 云端 ASR」这一细分形态里，预处理与可靠性是三者中最扎实的。v2.3.0 已补齐**全双工连续监听、80 ms 本地打断与打断式纠偏**（取消类 0 token 本地闭环，纠偏指令 token -46.6%，70% 常见打开指令本地快路径），详细数据见 **[docs/DUPLEX-TOKEN-REPORT.md](DUPLEX-TOKEN-REPORT.md)**。与 OpenAI Skydive 的剩余差距在于：OpenAurex 仍是「本地 VAD 端点切分 → 整段云端 ASR」，而非逐字音频 Token 直入模型，因此不能"说到一半就出动作"。

### 2.2 感知与执行：实时流 vs 截图循环 vs 原生窗口

| 路线 | 代表 | 特点 |
| --- | --- | --- |
| 连续视频 + 音频 Token 流 | OpenAI Skydive | 官方称默认档点击响应 **17×**、最快档 **26×**（对比 ChatGPT 现有 computer use 的 GPT‑6.1 Terra 快速档）；OSWorld 2.1 单任务 **约 2 分钟**（此前 11 分钟），准确率相近；人工中位 1.6 小时 |
| 截图视觉 + 动作 | OpenAurex | `settings.toml` 调 `hedge_ms=2500`、`max_parallel=2`、`small_height=480`、`mouse.speed=fast`、`screen.quiet_ms=100`、`max_settle_ms=1300` 压低延迟与重复请求；提示词活跃 token -46.0%，单请求有效费用建模降 27.6%；另有本地矢量绘图技能绕开视觉模型猜坐标 |
| 原生窗口 + OCR + 官方 CUA | dsh-skydive | 悬浮窗、采屏、转写、OCR、窗口枚举均在本机；模型侧启用 `sky_ui` / `sky-pace` / `sky-speed-guard`；Windows 原生能力更完整（Alt 圈选、物理输入接管、owned 弹窗枚举） |

**重要口径提醒**：OpenAI 的 17×/26× 是相对其自身上一代 computer use 的官方测速，OSWorld 2.1 约 2 分钟/任务是其官方基准；OpenAurex 与 dsh-skydive 均**没有**同口径公开 OSWorld 成绩。不能把三者数字直接横比。

### 2.3 交互与视觉设计

- **OpenAurex**：本次优化后采用 SpaceX 航天工程风格——深黑单色底、1px 细线网格、等宽遥测字、唯一冷蓝功能色；客户端 + 顶部原子岛（固定 472×384 透明舞台、220×46 ⇄ 416×330 纯 CSS 形变、悬停穿透、16 ms 光标轮询 + 32/95 ms 防抖、GPU 合成动画）。品牌信标四芒星 + 开口圆环由 `scripts/logo-mark.js` 单一几何源生成。
- **OpenAI Skydive**：强调屏幕叠加协作——用文字、绘图、图形标注讲解操作，可自定义文字样式；速度最快时用户仍可移动鼠标接管。
- **dsh-skydive**：顶部鲸鱼标识可拖拽三向停靠；Windows `Alt` 随手拖圈，自动吸附为椭圆 / 圆角矩形 / 自由轮廓，附水感墨迹与工具坞微调；确认后把圈选截图附在下一条指令。

### 2.4 开源深度与合规

| 项目 | 源码可审计性 | 许可与归因 |
| --- | --- | --- |
| OpenAurex | UI、主进程、语音代理、绘图技能、测试 100% 可审计；**核心桌面引擎为 26 MB 预编译 Windows x64 二进制**（基于 MIT 许可上游并做品牌与提示词定制） | 项目 MIT；上游 MIT 版权与完整依赖许可清单保留在 `runtime/engine/LICENSE`、`THIRD-PARTY-LICENSES.txt` |
| OpenAI Skydive | 不可审计 | 闭源，受 ChatGPT 服务条款与区域/套餐限制 |
| dsh-skydive | 主仓库 TypeScript 源码完整；helper 运行时仍需下载 | MIT，含 `THIRD-PARTY-NOTICES.md` 与 `DESIGN.skydive.md` |

> 这是 OpenAurex 开源后最需要坦诚说明的一点：**「开源客户端 + 预编译引擎」不等于全栈可复现构建**。若希望吸引贡献者，后续应补齐引擎构建链路或明确二进制更新机制。

---

## 3. SWOT 与定位建议

### OpenAurex 的优势
1. **零宿主、开箱即用**：`npm install` + 双击 `OpenAurex.cmd` 即可，不依赖 DSH 或 ChatGPT 订阅。
2. **语音工程密度高**：高通、VAD、抗混叠重采样、归一化、连接预热、失败重试、指令词校正、80 ms 打断与本地纠偏一应俱全，且全部零第三方运行时依赖。
3. **Token 效率高**：提示词活跃 token -46.0%、上下文预算减半、对冲重复请求率 3.89% → 1.79%、70% 常见打开指令与取消类指令 0 token 本地闭环（详见 `docs/DUPLEX-TOKEN-REPORT.md`，综合评分 9.1/10）。
4. **视觉与动效完成度高**：品牌几何唯一源、SpaceX 风格深色 UI、固定舞台无闪烁原子岛、启动描边动画、完整截图与 E2E 回归。
5. **确定性本地技能**：画图请求走 18 种矢量笔画，不靠视觉模型猜坐标，可靠性显著高于纯模型点击。
6. **按量成本可控**：DeepSeek 默认 + 代理压缩上传，无订阅门槛。

### 劣势与风险
1. 仅 Windows x64；核心引擎无源码，开源深度弱于 `dsh-skydive`。
2. 全双工为「端点式 ASR + 本地 VAD」而非逐字流式音频 Token；无圈选（Circle-to-Ask），无 OCR 文本定位。
3. 截图循环感知，长程复杂任务的速度与上限低于连续视频流的 OpenAI Skydive。
4. 即使切换 OpenAI 兼容模型，语音识别仍固定依赖 DeepSeek Key。
5. 无 OSWorld / WAA 公开基准，社区尚未起步。

### 适合的定位
> **Windows 上「按住 F8 或连续说话即说即做、随时插话纠偏」的轻量、可自托管、DeepSeek 原生语音桌面引擎**——不追求与 OpenAI Skydive 拼实时视频流速度，也不做 DSH 插件生态，而是把「本地音频加速 + 80 ms 打断 + 零 Token 快路径 + 干净界面 + 确定性本地技能」做到极致。

### 建议的后续演进（按投入产出排序）
1. 为 `openaurex.exe` 补充构建说明 / 发布校验（SHA-256）与上游同步策略；
2. 增加「圈选提问」（Circle-to-Ask）叠加层，这是 Skydive 类 products 最直观的差异化入口；
3. 增加可选本地 ASR（如 SenseVoice / Whisper）以解除 DeepSeek Key 强绑定；
4. 在确定性基准 `docs/benchmark.json` 之上发布真实线上 A/B 基准（延迟、识别准确率、典型任务成功率），用同口径数据说话；
5. 补齐 Issue/PR 模板与 SECURITY 说明，完善开源社区基础设施。

---

## 4. 参考来源

- OpenAI：《认识 Skydive》 <https://www.openai.com/index/meet-skydive>（2026-12-18 更新，含速度、OSWorld 2.1、配额与隐私说明）
- OpenAI Developers：Skydive 功能与资格 <https://developers.openai.com/codex/features/skydive>
- GitHub：`bandageok1223/dsh-skydive` <https://github.com/bandageok1223/dsh-skydive>（README 与 GitHub API，访问于 2026-12-31）
- GitHub：`anfreshman/dsh-skydive` <https://github.com/anfreshman/dsh-skydive>（GitHub API，访问于 2026-12-31）
- 本地：`OpenAurex/README.md`、`docs/test-report.json`、`docs/benchmark.json`、`docs/DUPLEX-TOKEN-REPORT.md`、`src/main/*`、`runtime/engine/settings.toml`（v2.3.0）
