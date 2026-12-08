# 水墨工作台 · Ink Wash Workbench

一个 Windows 本地可视化出图工作台：**选画风 → 传图（可选）→ 本地大模型写 Prompt → NVAI 出图**。

全程在本机完成，图片与提示词不上传云端。内置 372 种画风的可视画廊，含 13 种严格中国水墨风格与 19 种广义中国风，支持打字搜索、AI 看图解读、结果预览灯箱、工作流进度 / ETA、防卡死看门狗与 GPU 资源监控。

---

## 1. 功能一览

| 模块 | 说明 |
|---|---|
| 372 风格画廊 | 缩略图肉眼点选，9 大分组 + 「中国水墨 13」「中国风 19」快捷筛选 |
| 打字搜索 | 按风格名 / 作者 / 特征 / 编号实时过滤，命中词高亮，支持拼音与编号 |
| AI 解读图片 | 本地视觉大模型真正读图，输出画面描述、人物特点、美术建议与 3–5 个推荐画风编号，推荐标签可一键选中 |
| 结合画风生成主题 | 把图片解读 + 所选画风特征融合为中文画面主题，自动填入主题框 |
| 本地 Prompt 生成 | Strata 上的 Qwen 生成专业英文 prompt，可手动改写；失败自动回退模板 |
| 出图与预览 | NVAI / FLUX 3 出图，结果直接出现在工作区，灯箱支持翻页、下载、重新生成；刷新页面仍恢复上次结果 |
| 工作流 ETA | 6 步实时进度，基于历史耗时动态计算剩余时间 |
| 防卡死 | 看门狗按阶段超时自动中止任务；强制关闭 FLUX 的 `upsample_prompt` 避开最常见卡点 |
| 资源监控 | GPU / 显存 / 进程 / 线程占用可视化，Strata 与 NVAI 可单独启停重启，支持一键清空资源 |
| 极简依赖 | 后端使用 Python 标准库 + Pillow（仅用于本地线稿提取，exe 已内置）；风格库与缩略图全部离线自包含 |

---

## 2. 快速开始

### 方式 A：直接运行 exe（推荐）

从本仓库 Releases 下载 `水墨工作台.exe`，双击即可。它内置了 Python 运行时，不需要安装 Python 或任何 pip 包。

- 启动后浏览器自动打开 `http://127.0.0.1:8765`。
- 关闭黑色命令行窗口即停止工作台。
- 首次运行会在 exe 同目录生成 `config.json`、`history.json` 和 `output/`，用于配置、ETA 历史与出图结果。
- 如需换端口，可在启动前设置环境变量 `INK_WORKBENCH_PORT=8766`。

### 方式 B：源码运行

```bash
cd 水墨工作台
pip install pillow      # 仅源码运行需要；exe 已内置
python server.py        # Python 3.10+
```

默认端口同样是 8765，浏览器自动打开。

### 前置条件：本机本地服务

工作台本身只是调度界面，出图和写 prompt 依赖你本机的两个服务：

| 服务 | 默认地址 | 作用 |
|---|---|---|
| Strata | `http://127.0.0.1:8095` | OpenAI 兼容接口，本地 Qwen 模型负责写 prompt 与看图解读 |
| NVAI | `http://127.0.0.1:8100` | 本地 FLUX 3 / Qwen Image 出图服务 |

工作台会尝试自动拉起它们；路径可用环境变量覆盖：

- `STRATA_PY` — Strata 内置 Python 路径
- `STRATA_CLI` — `strata.py` 路径
- `STRATA_PROFILE_DIR` — Strata profile 目录（用于自动发现 API key）
- `NVAI_START` — NVAI 启动脚本路径
- `NVAI_BASE` / `STRATA_BASE` — 两个服务的 base URL

默认路径按常见 Windows 安装位置推断；如你的安装位置不同，设置上述环境变量即可，无需改代码。

---

## 3. 配置说明

仓库中的 [`config.example.json`](config.example.json) 是模板。**真正的 `config.json` 不提交到 Git**（已加入 `.gitignore`），因为它可能包含本机 API key。

首次启动时，若本机 Strata profile 中存在 `sk-` 开头的 key，程序会自动读取并写入本地 `config.json`，无需手填。也可在页面「设置」中填写任意 OpenAI 兼容的 `base_url + API Key + 模型名`（例如 DeepSeek / 通义 / OpenAI），不限于本机 Strata。

主要字段：

```json
{
  "strata_base": "http://127.0.0.1:8095",
  "strata_key": "",
  "strata_model": "qwen3.8-flash-next-iq3_s",
  "nvae_base": "http://127.0.0.1:8100",
  "default_model": "flux3-klein-nvfp4",
  "default_ratio": "2:3",
  "default_batch": 1,
  "prompt_mode": "llm",
  "negative": "text, letters, watermark, logo, 3d render, photo texture",
  "watchdog_enabled": true,
  "stage_timeout": 900,
  "upsample_timeout": 240,
  "prompt_timeout": 420
}
```

---

## 4. 使用流程

1. **选画风**：左侧画廊点选，或输入 `水墨`、`FE-014`、`早稻` 等关键词搜索。
2. **传图 + AI 解读（可选）**：上传参考图，点「✦ AI 解读图片」，再点推荐标签直接选中画风；随后可「✦ 结合画风生成主题」。
3. **生成 Prompt → 开始出图**：Prompt 异步生成，可改写；勾选「跳过大模型」则用内置模板秒出。
4. **看结果**：工作流面板下方出现缩略图，点开灯箱翻页、下载或重新生成；页面底部也有完整结果区。
5. **排障**：顶部「资源监控」抽屉可看 GPU / 显存 / 进程 / 线程，启停服务或一键清空资源。

### 垫图模式（关键）

上传图片后可在上传区选择四种垫图模式：

| 模式 | 后端通道 | 适用场景 |
|---|---|---|
| **线稿保形**（默认，推荐） | 本地 Pillow 即时抽黑白结构线稿 → 已安装的图生图模型在线稿上色：`image_asset_id` + `denoise` 滑杆（默认 0.72）+ 25 步 | 保留**同一张脸、表情、草帽、衣服、姿态**，再彻底改画风；原图配色、笔触、文字水印不会复刻 |
| **风格重绘** | 已安装的图生图模型直接重绘 | 速度快，但脸和人物特征可能改变 |
| **构图参考**（旧行为） | 支持参考图的模型 `reference_asset_ids`（如 FLUX 3） | 尽量照着原图编辑；风格指令容易被原图压过 |
| **不传图** | 不上传图片 | 纯文字生成 |

### 出图模型（实时抓取）

「3 · 画面主题」卡片里的**出图模型**下拉框来自 `GET /api/models`，该接口实时读取 NVAI-open 的 `/api/models`，只保留**已安装、可出图**的文生图模型，并显示图生图 / 参考图 / 步数 / 显存占用等能力标签。点「↻ 刷新模型」可立即重新抓取（NVAI 更新模型后无需改代码）。

后端按垫图模式自动选择能力匹配的模型：线稿保形 / 风格重绘只从 `img2img=true` 的模型里选，构图参考只从 `references>0` 的模型里选；用户指定的模型优先，若不兼容则自动纠正。画幅也会优先匹配模型元数据声明的原生分辨率（`features.sizes`）。例如当前 NVAI 已安装模型为 `qwen-image-2512-nvfp4`（图生图）、`flux3-klein-nvfp4`（参考图）、`krea2-turbo-nvfp4`（图生图+参考图）、`moss-image-sft-int8`（纯文生图）。

> 为什么要先抽线稿：直接把彩色原图丢给图生图，模型会同时被原图的配色、明暗、笔触和文字拉扯，`denoise` 再高也可能换脸。先在本地把结构抽成黑白线稿，等于把「人物是谁 / 什么表情 / 什么动作 / 穿什么锁死」，第二阶段只需在线稿上色和加风格。实测同一张 Luffy 原图：直接重绘会换脸，线稿保形能保住笑脸、草帽、红背心蓝短裤和握拳姿态，同时得到水墨 + 锈红/靛蓝水彩溅墨。
>
> 线稿提取是纯本地 Pillow 运算（毫秒级、不占 GPU）；Pillow 不可用时自动回退到 AI 线稿。第二阶段固定 25 步，比默认 50 步更快更稳（共卡机器上 50 步曾卡在 48/50）。

`额外要求` 输入框（如「手绘水墨画风，人物身体线条简单，加入水彩的溅墨占整个画面的百分之50」）会作为 **MANDATORY** 要求写进 prompt；线稿 / 风格重绘模式下还会把中文原文再钉一次，避免本地大模型压缩时丢掉。生成的 prompt 仍可在预览框里直接编辑。

完整中文操作说明见 [`使用说明.md`](使用说明.md)。

---

## 5. 目录结构

```
水墨工作台/
├── server.py              # 后端：HTTP 服务、工作流、看门狗、NVAI/Strata 调度、资源监控
├── static/                # 前端：index.html / app.js / style.css
├── data/                  # 离线风格库：styles.json / colors.json / index-thumbnails.js
├── config.example.json    # 配置模板（无密钥）
├── 使用说明.md            # 详细中文操作手册
├── build_exe.bat          # 一键重新打包 exe
├── 启动.bat               # 源码模式启动
├── config.json            # 本地配置，自动生成，不提交
├── history.json           # 步骤耗时历史，自动生成，不提交
└── output/                # 上传图与生成结果，不提交
```

---

## 6. 从源码打包 exe

在 Windows 上于项目根目录执行：

```bat
build_exe.bat
```

脚本会安装 PyInstaller 并生成单文件 `dist\水墨工作台.exe`。打包命令等价于：

```bat
python -m PyInstaller --onefile --clean --noconfirm --console --name 水墨工作台 ^
  --add-data "static;static" --add-data "data;data" server.py
```

打包后静态资源从临时解包目录读取，配置 / 历史 / 输出写在 exe 同目录，因此 exe 可以单独拷贝分发。

---

## 7. 设计与实现要点

- **后端**：Python 标准库 `http.server.ThreadingHTTPServer`，所有接口返回 JSON；图片上传按 multipart boundary 手动解析并按 magic bytes 校正扩展名，避免浏览器 `FormData` 造成的假 PNG 问题。
- **模型路由**：模型清单从 NVAI 实时抓取，不写死模型 ID；线稿 / 风格重绘自动选 `img2img` 模型，构图参考自动选 `references>0` 模型。FLUX 3 必须设置 `upsample_prompt: false`，否则容易卡死。
- **显存仲裁**：Strata 与 NVAI 共用显卡，出图前会释放 Strata；结果下载通过 `/api/assets/{id}` 获取真实 URL，而不是依赖 job 返回值里的 `files` 字段。
- **异步化**：Prompt 生成、图片解读、主题生成、服务启停都放在后台线程，前端轮询任务状态，避免长请求阻塞 UI。
- **防假死**：看门狗每 2 秒检查任务阶段进度；超时后自动取消远端任务并把错误写回步骤面板。
- **前端**：原生 HTML/CSS/JS，无构建步骤；灯箱与资源抽屉均由 CSS `hidden` 特判 + 显式 `display` 控制，避免浏览器默认样式覆盖。

---

## 8. 隐私与安全

- 所有图片、Prompt 与生成结果只在本机处理。
- `config.json`、API key、`output/` 均不入库；本仓库只提供模板与代码。
- exe 与源码默认只监听 `127.0.0.1`，不对外网暴露。

---

## 9. 常见问题

**页面状态灯全红**：本机 Strata / NVAI 未启动或路径不对。检查环境变量，或在资源监控面板手动启动服务。

**出图报显存不足**：两服务共用显卡，点「一键清空资源」后重试。

**任务卡住**：看工作流面板当前阶段与 ETA；超过看门狗阈值会自动中止。手动处理可打开资源监控结束占显存的 Python 进程并重启 NVAI。

**缩略图不显示**：确认通过工作台访问页面（`/data/thumbs.js` 由后端提供），不要直接双击打开 `static/index.html`。

**风格推荐不准**：把参考作品作为垫图上传，比仅选风格编号更贴合；实测成品图垫图效果最好。

---

## 10. 适用声明

本项目为个人本地创作工具，风格库来自 `handraw-style` / `caotang-style` 技能包的离线数据整理。请遵守本地模型与画风素材各自的许可条款，生成的图片请按你的实际用途合规使用。
