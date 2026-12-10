"""画图无限画布 - 本地可视化出图应用（零第三方依赖，Python 3.10+）

架构：
  浏览器 UI  ->  本服务(:8765)  ->  Strata LLM(:8095, /v1/chat/completions) 生成 prompt
                                ->  NVAI(:8100, /api/upload + /api/generate/image) 出图

新增：防卡死看门狗、工作流步骤进度与 ETA、资源/进程监控、服务启停与一键清空。

启动：双击 启动.bat，或 python server.py
"""
from __future__ import annotations

import base64
import csv
import hashlib
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
import urllib.error
import urllib.request
import lifecycle
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

try:
    # 线稿保形：用 Pillow 在本地即时抽取结构线稿（exe 已内置，源码运行需 pip install pillow）
    from PIL import Image, ImageFilter, ImageOps, ImageDraw
    HAS_PIL = True
except Exception:
    HAS_PIL = False

ROOT = Path(__file__).resolve().parent
if getattr(sys, "frozen", False):
    # PyInstaller 单文件模式：静态资源在临时解包目录，可写文件放 exe 同目录
    BUNDLE = Path(getattr(sys, "_MEIPASS", ROOT))
    ROOT = Path(sys.executable).resolve().parent
else:
    BUNDLE = ROOT
DATA = BUNDLE / "data"
STATIC = BUNDLE / "static"
OUTPUT = ROOT / "output"
OUTPUT.mkdir(exist_ok=True)
CONFIG_PATH = ROOT / "config.json"
HISTORY_PATH = ROOT / "history.json"
CANVAS_PATH = ROOT / "canvas.json"
REQUEST_LOG_PATH = ROOT / "request-log.jsonl"

PORT = int(os.environ.get("INK_WORKBENCH_PORT", "8765"))
NVAI_BASE = os.environ.get("NVAI_BASE", "http://127.0.0.1:8100").rstrip("/")
STRATA_BASE = os.environ.get("STRATA_BASE", "http://127.0.0.1:8095").rstrip("/")

# 本机 Strata / NVAI 安装路径（用于自动拉起服务）
_STRATA_HOME = Path.home() / "AppData" / "Local" / "Programs" / "Strata" / "control"
STRATA_PY = Path(os.environ.get("STRATA_PY") or str(_STRATA_HOME / "python" / "python.exe"))
STRATA_CLI = Path(os.environ.get("STRATA_CLI") or str(_STRATA_HOME / "strata.py"))
STRATA_PROFILE_DIR = Path(os.environ.get(
    "STRATA_PROFILE_DIR", str(Path.home() / "AppData" / "Local" / "Strata" / "launch")))
NVAI_START = Path(os.environ.get(
    "NVAI_START", r"I:\Program Files\NV-AI\nvai-start.cmd"))

# 会话内任务状态（内存）
JOBS: dict[str, dict] = {}          # 出图任务
PROMPT_JOBS: dict[str, dict] = {}   # prompt 生成任务（异步，防卡死）
ANALYZE_JOBS: dict[str, dict] = {}  # 图片解读 / 主题生成任务（异步）
SERVICE_ACTIONS: dict[str, dict] = {}  # 服务启停/清空动作
STATE_LOCK = threading.RLock()

DEFAULT_CONFIG = {
    "strata_base": STRATA_BASE,
    "strata_key": "",
    "strata_model": "",
    "nvae_base": NVAI_BASE,
    "default_model": "flux3-klein-nvfp4",
    "default_ratio": "2:3",
    "default_batch": 1,
    "prompt_mode": "llm",  # llm | template
    "prompt_extra": "",
    "negative": "text, letters, watermark, logo, 3d render, photo texture",
    # 防卡死参数（秒）
    "watchdog_enabled": True,
    "stage_timeout": 900,       # 单个出图阶段无进展上限
    "upsample_timeout": 240,    # upsampler 阶段单独上限（最常卡）
    "prompt_timeout": 420,      # 本地大模型写 prompt 硬上限
}

STYLE_GROUPS = {
    "FA": "国际社论幽默", "FB": "经典绘本叙事", "FC": "现代平面艺术",
    "FD": "日本当代插画", "FE": "新国风与传统工艺", "FF": "3D黏土纸雕",
    "FG": "动漫和赛璐璐", "FH": "先锋实验综合媒介", "FI": "写实摄影大片",
}
INK_STYLE_IDS = {
    "FE-013", "FE-014", "FE-015", "FE-036", "FE-039", "FE-040", "FE-041",
    "FE-042", "FE-052", "FE-058", "FE-059", "FE-060", "FE-061",
}
CN_STYLE_IDS = INK_STYLE_IDS | {
    "FE-008", "FE-009", "FE-017", "FE-049", "FE-053", "FE-056",
}

RATIOS = {
    "1:1": (1440, 1440), "3:4": (1152, 1536), "4:3": (1536, 1152),
    "2:3": (1152, 1728), "3:2": (1728, 1152), "16:9": (1728, 972), "9:16": (972, 1728),
}
# Qwen Image 原生分辨率，风格重绘走图生图时使用，避免非原生尺寸导致细节损失。
QWEN_RATIOS = {
    "1:1": (1328, 1328), "3:4": (1104, 1472), "4:3": (1472, 1104),
    "2:3": (1056, 1584), "3:2": (1584, 1056), "16:9": (1664, 928), "9:16": (928, 1664),
}

# ---------------------------------------------------------------- NVAI 动态模型发现
# NVAI-open 会更新模型清单，工作台不再写死模型 ID；每次请求最多缓存 45 秒。
MODEL_CACHE: dict = {"at": 0.0, "models": []}


def fetch_nvai_models(force: bool = False) -> list[dict]:
    """从 NVAI /api/models 抓取当前已安装的文生图模型及其能力。"""
    now = time.time()
    if not force and MODEL_CACHE["models"] and now - MODEL_CACHE["at"] < 45:
        return MODEL_CACHE["models"]
    cfg = load_config()
    base = cfg.get("nvae_base", NVAI_BASE).rstrip("/")
    # NVAI 偶尔会自行退出；抓模型前先确保服务在线，避免前端只看到空列表
    if not nvai_alive():
        ok, msg = start_nvai_if_needed()
        if not ok:
            raise RuntimeError(f"NVAI 服务未运行且自动启动失败：{msg}")
    raw = http_json(base + "/api/models", timeout=25)
    items = raw if isinstance(raw, list) else raw.get("models", [])
    out: list[dict] = []
    for m in items or []:
        if not isinstance(m, dict) or m.get("kind") != "image":
            continue
        mid = str(m.get("id", ""))
        if not mid or mid.startswith("lora-"):
            continue
        # 只列出真正已安装、可直接出图的模型（usable 对未下载模型也可能为 True）
        if not m.get("installed") or m.get("workflow") in ("vae", "upscaler"):
            continue
        feat = m.get("features") or {}
        out.append({
            "id": mid,
            "name": m.get("name") or mid,
            "family": m.get("family") or "",
            "installed": bool(m.get("installed")),
            "usable": bool(m.get("usable", m.get("installed"))),
            "recommended": bool(m.get("recommended")),
            "fits_vram": m.get("fits_vram") or "",
            "vram_gb": m.get("vram_gb"),
            "commercial_ok": bool(m.get("commercial_ok")),
            "steps": feat.get("steps"),
            "cfg": feat.get("cfg"),
            "img2img": bool(feat.get("img2img")),
            "references": int(feat.get("references") or 0),
            "negative_prompt": bool(feat.get("negative_prompt")),
            "upsampler": bool(feat.get("upsampler")),
            "sizes": [s for s in (feat.get("sizes") or []) if isinstance(s, dict) and s.get("w") and s.get("h")],
        })

    def rank(m: dict):
        # 已安装 + 推荐优先；同为推荐时 qwen 系列优先（图生图锁结构更稳）
        return (not m["installed"], not m["recommended"],
                m["family"] != "qwenimage", m["id"])

    out.sort(key=rank)
    MODEL_CACHE.update(at=now, models=out)
    return out


def pick_model(cfg: dict, requested: str, ref_mode: str, models: list[dict]) -> dict:
    """按垫图模式选择能力匹配的已安装模型；用户指定优先，否则自动选最优。"""
    def preferred(pool: list[dict], prefer_id: str) -> dict:
        for m in pool:
            if prefer_id and m["id"] == prefer_id:
                return m
        for m in pool:
            if m["family"] == "qwenimage":
                return m
        return pool[0]

    if ref_mode in ("style", "lineart"):
        pool = [m for m in models if m["installed"] and m["img2img"]]
        if not pool:
            raise RuntimeError("NVAI 当前没有已安装的图生图模型，无法做风格重绘/线稿保形")
    elif ref_mode == "compose":
        pool = [m for m in models if m["installed"] and m["references"] > 0]
        if not pool:
            raise RuntimeError("NVAI 当前没有支持参考图的已安装模型，无法做构图参考")
    elif ref_mode == "outpaint":
        # 扩图续画：实测 FLUX 3 原生 outpaint 无缝且原图像素级保留；
        # Qwen 走 mask 会在旧边界留下硬边，故仅限 FLUX 3（无则退回支持参考图的模型）。
        pool = [m for m in models if m["installed"] and "flux3" in str(m.get("id", "")).lower()]
        if not pool:
            pool = [m for m in models if m["installed"] and m["references"] > 0]
        if not pool:
            raise RuntimeError("NVAI 当前没有支持扩图的已安装模型（需要 FLUX 3）")
        for m in pool:
            if "flux3" in str(m.get("id", "")).lower():
                return m
    else:
        pool = [m for m in models if m["installed"]]
        if not pool:
            raise RuntimeError("NVAI 当前没有已安装的文生图模型")
    return preferred(pool, requested or cfg.get("default_model", ""))


def pick_size(model: dict, ratio: str, body: dict) -> tuple[int, int]:
    """优先使用模型元数据声明的原生分辨率，避免新模型在非原生尺寸掉细节。"""
    if body.get("width") and body.get("height"):
        return int(body["width"]), int(body["height"])
    sizes = model.get("sizes") or []
    if sizes:
        tw, th = RATIOS.get(ratio, RATIOS["2:3"])
        target = tw / th
        best = min(sizes, key=lambda s: abs(s["w"] / s["h"] - target))
        return int(best["w"]), int(best["h"])
    table = QWEN_RATIOS if model.get("family") == "qwenimage" else RATIOS
    return table.get(ratio, table["2:3"])


def file_fingerprint(path: str) -> str:
    """参考图指纹：用于确认 UI 实际传了哪张图，避免"以为垫了图其实没垫"。"""
    try:
        return hashlib.sha256(Path(path).read_bytes()).hexdigest()[:12]
    except Exception:
        return "unreadable"


def local_compose(base_path: str, patch_path: str, rect: dict, feather: float = 0.12) -> Path:
    """局部微调（C 层）：把重绘贴片羽化贴回原图指定区域，输出新 PNG。

    NVAI 没有原生 inpaint 端点，因此局部微调走「裁剪该区域 → 图生图重绘 → 本地羽化贴回」。
    贴片会按 rect 缩放，边缘用椭圆渐变蒙版羽化，避免硬边；原图区域外像素完全不动。

    rect 用原图原生像素坐标 {x, y, w, h}；feather 为羽化占短边的比例（0~0.45）。
    """
    if not HAS_PIL:
        raise RuntimeError("Pillow 未安装，无法做局部合成（源码运行请 pip install pillow）")
    base = Image.open(base_path).convert("RGB")
    patch = Image.open(patch_path).convert("RGB")
    try:
        x = int(rect.get("x", 0)); y = int(rect.get("y", 0))
        w = int(rect.get("w", 0)); h = int(rect.get("h", 0))
    except Exception:
        raise ValueError("rect 坐标非法")
    if w <= 0 or h <= 0:
        raise ValueError("rect 宽高必须为正")
    # 裁剪到原图范围内（允许部分越界，落盘仍保持原图尺寸）
    x = max(0, x); y = max(0, y)
    w = min(w, base.width - x); h = min(h, base.height - y)
    if w <= 0 or h <= 0:
        raise ValueError("rect 超出原图范围")
    patch = patch.resize((w, h), Image.LANCZOS)
    # 羽化蒙版：椭圆渐变，中心不透明、边缘渐隐，softness 取短边比例
    f = max(0.0, min(0.45, float(feather)))
    mask = Image.new("L", (w, h), 0)
    d = ImageDraw.Draw(mask)
    inset_x = int(w * f); inset_y = int(h * f)
    d.ellipse((inset_x, inset_y, w - inset_x, h - inset_y), fill=255)
    mask = mask.filter(ImageFilter.GaussianBlur(radius=max(2, int(min(w, h) * f * 0.6))))
    out = base.copy()
    out.paste(patch, (x, y), mask)
    dst = OUTPUT / ("local_" + uuid.uuid4().hex[:12] + ".png")
    out.save(dst, "PNG")
    return dst


STRUCTURE_LOCK_CLAUSE = (
    "[STRUCTURE LOCK — HIGHEST PRIORITY, OVERRIDES ANY CONFLICTING TEXT] "
    "Treat the uploaded black line-art as an EXACT structural template, not merely inspiration. "
    "Preserve the exact head angle/tilt, facial expression, eye and eyebrow shapes, hair silhouette, "
    "the near/far order and positions of both hands, shoulder angle, chest rope knot, garment folds "
    "and body proportions. Do NOT straighten the head into a frontal symmetrical portrait, do NOT "
    "repose the figure, and do NOT add glowing eyes, a red eye beam, hats or any accessory that is "
    "not clearly drawn in the reference. Ink washes, dry-brush texture and splatters are allowed "
    "only around the locked structure. "
    "[MANDATORY: 严格贴合上传线稿的头部倾斜角度、五官、发型轮廓、双拳前后位置、胸前绳结、衣褶与身体比例；"
    "禁止改成正面标准像，禁止改动姿势，禁止凭空添加红色光线、发光眼、草帽或线稿里没有的物件；"
    "水墨晕染、飞白和溅墨只能加在不破坏结构的区域。]"
)


def enforce_structure_lock(prompt: str, ref_mode: str) -> str:
    """线稿保形时把结构锁钉在最终 prompt 末尾，LLM 改写也不能覆盖。"""
    if ref_mode != "lineart" or not prompt:
        return prompt
    # 清掉 FLUX 参考图专用措辞，避免 Qwen 把它理解成"照着文字重新画一张"。
    for old, new in (
        ("based on the first image", "based strictly on the uploaded line art"),
        ("the first image", "the uploaded line art"),
        ("attached image", "uploaded line art"),
        ("reference image", "uploaded line art"),
    ):
        prompt = re.sub(re.escape(old), new, prompt, flags=re.IGNORECASE)
    if "STRUCTURE LOCK" in prompt:
        return prompt
    return prompt.rstrip() + "\n\n" + STRUCTURE_LOCK_CLAUSE


# 合成组「保垫图人物 + 套风格锚点画风」： FLUX 3 双参考编辑式指令。
# 实测（2026-12-09，路飞线稿 + 水墨锚点）： FLUX 3 Klein 的 reference_asset_ids
# 能同时理解「第一张保人 / 第二张只取画风」，配合 upsample_prompt=True 人物 100% 锁住。
# 关键：必须明确禁止模型借用第二张图的人物，并保留 upsampler 做完整编辑描述。
COMPOSE_STYLE_EDIT_CLAUSE = (
    "[EDIT MODE — HIGHEST PRIORITY] Edit the FIRST image using the SECOND image as a STYLE-ONLY "
    "reference. Keep the exact same character from the first image — identical face, facial "
    "expression, hair silhouette and hairstyle, head tilt, pose, hand gestures, clothing and body "
    "proportions. Do NOT change the identity, do NOT copy or substitute any character, face, hands "
    "or figure from the second image. Apply to the first image ONLY the second image's rendering "
    "style: its brushwork, ink texture, watercolor washes, palette, paper grain and splatter. "
    "Preserve every line and feature of the first image's character. "
    "[最高优先级·编辑模式] 以第一张图的人物为准，原形原貌绝对不变（五官、表情、发型轮廓、头部角度、"
    "姿势、手势、服装、身体比例全部保留）。第二张图只提供画风（笔触、水墨肌理、配色、纸纹、泼墨），"
    "严禁把第二张图的人物、脸、手或构图套到第一张图上。]"
)


def enforce_compose_style_edit(prompt: str, has_style_ref: bool) -> str:
    """合成组（构图参考 + 风格锚点）时钉入 FLUX 3 编辑式指令，确保保人换风。"""
    if not prompt or not has_style_ref:
        return prompt
    if "EDIT MODE" in prompt:
        return prompt
    return prompt.rstrip() + "\n\n" + COMPOSE_STYLE_EDIT_CLAUSE


def safe_denoise(ref_mode: str, value, default: float = 0.72) -> float:
    """线稿/风格重绘强度过高会把脸和姿势改掉；这里做硬上限。"""
    try:
        v = float(value)
    except (TypeError, ValueError):
        v = float(default)
    if ref_mode in ("lineart", "style"):
        return max(0.35, min(0.75, v))
    return max(0.05, min(1.0, v))


def append_snapshot_log(snap: dict, stage: str) -> None:
    """快照双写：提交时一份，生成参数确定后再写一份完整版，便于事后核对真图生图。"""
    try:
        rec = dict(snap)
        rec["log_stage"] = stage
        rec["logged"] = time.time()
        with REQUEST_LOG_PATH.open("a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except Exception:
        pass


def build_request_snapshot(body: dict, images: list, chosen: dict,
                           ratio: str, w: int, h: int, steps, cfg: dict) -> dict:
    """记录本次出图的完整实际参数；任务状态与磁盘日志双写，便于事后排查。"""
    batch = int(body.get("batch", cfg["default_batch"]))
    ref_mode = body.get("ref_mode", "compose")
    snap = {
        "created": time.time(),
        "ref_mode": ref_mode,
        "images": images,
        "image_sha12": [file_fingerprint(p) for p in images],
        "model": chosen.get("id", ""),
        "requested_model": body.get("model", ""),
        "ratio": ratio,
        "width": w, "height": h,
        "batch": batch,
        "denoise": safe_denoise(ref_mode, body.get("denoise", 0.72)),
        "denoise_requested": body.get("denoise", 0.72),
        "steps": steps,
        "use_llm": bool(body.get("use_llm", True)),
        "prompt": body["prompt"],
        "prompt_chars": len(body.get("prompt", "")),
        # 「再次运行」回放所需：额外参考图与前端备注（画风号/主题/来源），原样存档
        "extra_refs": body.get("extra_refs", []),
        "note": body.get("note") or {},
        "compose_style_edit": bool(ref_mode == "compose" and body.get("extra_refs")),
        # 原生扩图：[left, top, right, bottom] 四边扩展像素（FLUX 3 无缝续画）
        "outpaint": body.get("outpaint") if ref_mode == "outpaint" else None,
    }
    append_snapshot_log(snap, "submitted")
    return snap


# ---------------------------------------------------------------- 工作流状态机

# (key, 显示名, 默认预估秒数)
STEP_DEFS = [
    ("prompt", "本地大模型写 Prompt", 90),
    ("vram", "显存切换 / 释放 Strata", 8),
    ("upload", "上传参考图到 NVAI", 12),
    ("lineart", "参考图转结构线稿", 90),
    ("submit", "提交 NVAI 生成任务", 6),
    ("generate", "NVAI 出图", 180),
    ("download", "下载生成结果", 8),
]

try:
    HISTORY: dict[str, list[float]] = json.loads(HISTORY_PATH.read_text(encoding="utf-8"))
except Exception:
    HISTORY = {}


def save_history() -> None:
    try:
        HISTORY_PATH.write_text(json.dumps(HISTORY, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


def step_estimate(key: str, default: float) -> float:
    vals = HISTORY.get(key) or []
    if len(vals) >= 2:
        return round(sum(vals[-8:]) / len(vals[-8:]), 1)
    return float(default)


def new_workflow(use_llm: bool = True, keys: list[tuple[str, str, float]] | None = None) -> dict:
    steps = []
    for key, name, default_est in (keys or STEP_DEFS):
        est = step_estimate(key, default_est)
        if key == "prompt" and not use_llm:
            est = 2
        steps.append({
            "key": key, "name": name, "est": est, "status": "pending",
            "start": None, "end": None, "duration": None, "fraction": 0,
            "detail": "",
        })
    try:
        watchdog_on = bool(json.loads(CONFIG_PATH.read_text(encoding="utf-8")).get(
            "watchdog_enabled", True))
    except Exception:
        watchdog_on = True
    return {
        "active": True, "started": time.time(), "steps": steps,
        "percent": 0.0, "eta": None, "current": "", "elapsed": 0,
        "error": "", "watchdog": watchdog_on,
    }


WORKFLOW: dict = {"active": False, "started": time.time(), "steps": [],
                  "percent": 0.0, "eta": None, "current": "", "elapsed": 0,
                  "error": "", "watchdog": True}


def ensure_workflow(use_llm: bool = True) -> None:
    """若用户直接粘贴 prompt 出图（没走 prompt 步骤），补一个默认工作流。"""
    with STATE_LOCK:
        if not WORKFLOW.get("active"):
            WORKFLOW.clear()
            WORKFLOW.update(new_workflow(use_llm))


def reset_workflow(use_llm: bool = True,
                   keys: list[tuple[str, str, float]] | None = None) -> None:
    with STATE_LOCK:
        WORKFLOW.clear()
        WORKFLOW.update(new_workflow(use_llm, keys))


def mark_step(key: str, status: str, detail: str = "", fraction: float | None = None) -> None:
    """更新步骤状态并重算整体百分比 / ETA。"""
    now = time.time()
    with STATE_LOCK:
        step = next((s for s in WORKFLOW["steps"] if s["key"] == key), None)
        if not step:
            return
        if status == "running":
            if step["status"] != "running" or step["start"] is None:
                step["start"] = now
            step["status"] = "running"
        elif status in ("done", "skipped", "error"):
            if step["start"] is not None:
                step["duration"] = round(now - step["start"], 1)
                if status == "done" and step["duration"] >= 0.5:
                    # 极短步骤（无参考图上传等）不纳入 ETA 样本，避免拉低预估
                    hist = HISTORY.setdefault(key, [])
                    hist.append(step["duration"])
                    if len(hist) > 20:
                        del hist[:-20]
                    save_history()
            step["end"] = now
            step["status"] = status
            step["fraction"] = 1 if status == "done" else step.get("fraction", 0)
        if detail:
            step["detail"] = detail
        if fraction is not None:
            step["fraction"] = max(0.0, min(1.0, float(fraction)))

        total = sum(s["est"] for s in WORKFLOW["steps"]) or 1
        contrib = 0.0
        eta = 0.0
        current = ""
        for s in WORKFLOW["steps"]:
            if s["status"] in ("done", "skipped"):
                contrib += s["duration"] if s["duration"] is not None else s["est"]
            elif s["status"] == "running":
                elapsed = now - (s["start"] or now)
                frac = max(0.01, min(1.0, s.get("fraction") or min(1.0, elapsed / s["est"])))
                contrib += s["est"] * frac
                remaining = max(0.0, s["est"] * (1 - frac))
                if s.get("fraction") and s["fraction"] > 0.02 and elapsed > 5:
                    remaining = min(s["est"] * 3, elapsed * (1 - frac) / frac)
                eta += remaining
                current = s["name"]
            else:
                eta += s["est"]
        WORKFLOW["percent"] = round(min(99.5, 100.0 * contrib / total), 1)
        WORKFLOW["eta"] = int(eta) if WORKFLOW["active"] else None
        WORKFLOW["current"] = current
        WORKFLOW["elapsed"] = int(now - WORKFLOW["started"])
        if status == "error":
            WORKFLOW["error"] = detail


def workflow_snapshot() -> dict:
    with STATE_LOCK:
        d = json.loads(json.dumps(WORKFLOW))
        d["steps"] = [
            {**s, "elapsed": (
                int(time.time() - s["start"]) if s["status"] == "running" and s["start"]
                else (s["duration"] if s["duration"] is not None else 0))
             }
            for s in d["steps"]
        ]
        return d


def finish_workflow(error: str = "") -> None:
    with STATE_LOCK:
        WORKFLOW["active"] = False
        WORKFLOW["percent"] = 100.0 if not error else WORKFLOW["percent"]
        WORKFLOW["eta"] = 0
        WORKFLOW["current"] = ""
        WORKFLOW["error"] = error
        WORKFLOW["finished"] = time.time()


# ---------------------------------------------------------------- 通用工具

def discover_strata_key() -> str:
    """从 Strata launch profile 自动读取 API key（无需用户手填）。"""
    try:
        for p in sorted(STRATA_PROFILE_DIR.glob("*.json"), key=lambda x: -x.stat().st_mtime):
            d = json.loads(p.read_text(encoding="utf-8"))
            key = d.get("api_key")
            if isinstance(key, str) and key.startswith("sk-"):
                return key
    except Exception:
        pass
    return ""


def load_config() -> dict:
    cfg = dict(DEFAULT_CONFIG)
    if CONFIG_PATH.exists():
        try:
            cfg.update(json.loads(CONFIG_PATH.read_text(encoding="utf-8")))
        except Exception:
            pass
    return cfg


def save_config(cfg: dict) -> None:
    CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")


def http_json(url: str, method: str = "GET", body: dict | None = None,
              headers: dict | None = None, timeout: float = 20.0) -> dict:
    data = None
    hdrs = dict(headers or {})
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    # 本机服务必须绕过系统代理，否则部分环境会返回 502 而不是真实接口响应
    host = urlparse(url).hostname or ""
    opener = (urllib.request.build_opener(urllib.request.ProxyHandler({}))
              if host in ("127.0.0.1", "localhost", "::1")
              else urllib.request.build_opener())
    with opener.open(req, timeout=timeout) as r:
        raw = r.read().decode("utf-8")
    try:
        return json.loads(raw)
    except Exception:
        return {"raw": raw}


def strata_headers(cfg: dict | None = None) -> dict:
    cfg = cfg or load_config()
    return {"Authorization": f"Bearer {cfg['strata_key']}"} if cfg.get("strata_key") else {}


def strata_alive() -> bool:
    cfg = load_config()
    try:
        http_json(cfg["strata_base"].rstrip("/") + "/v1/models",
                  headers=strata_headers(cfg), timeout=3)
        return True
    except Exception:
        return False


def nvai_alive() -> bool:
    cfg = load_config()
    try:
        http_json(cfg["nvae_base"].rstrip("/") + "/api/health", timeout=3)
        return True
    except Exception:
        return False


def start_strata_if_needed() -> tuple[bool, str]:
    """若 Strata 未响应，用 runtime start 常驻启动（--die-with-pid 绑定本进程）。"""
    cfg = load_config()
    base = cfg["strata_base"].rstrip("/")
    if strata_alive():
        return True, "already running"
    if not (STRATA_PY.exists() and STRATA_CLI.exists()):
        return False, "Strata CLI not found"
    profile = "launch-iq3_s-32k"
    try:
        out = subprocess.run([str(STRATA_PY), str(STRATA_CLI), "profile", "list"],
                             capture_output=True, text=True, timeout=20).stdout
        names = [line.split()[0] for line in out.splitlines() if line.strip()]
        if profile not in names and names:
            profile = names[0]
    except Exception:
        pass
    key = discover_strata_key()
    if key and not cfg.get("strata_key"):
        cfg["strata_key"] = key
        save_config(cfg)
    try:
        subprocess.Popen(
            [str(STRATA_PY), str(STRATA_CLI), "runtime", "start",
             "--profile", profile, "--die-with-pid", str(os.getpid()),
             "--output", "json"],
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception as e:
        return False, f"launch failed: {e}"
    for _ in range(60):
        time.sleep(3)
        if strata_alive():
            return True, f"started profile={profile}"
    return False, f"start timeout profile={profile}"


def stop_strata_to_free_vram() -> bool:
    """停止 Strata 释放显存，让 NVAI 独占 GPU 出图。"""
    if not (STRATA_PY.exists() and STRATA_CLI.exists()):
        return False
    try:
        subprocess.run(
            [str(STRATA_PY), str(STRATA_CLI), "runtime", "stop",
             "--profile", "launch-iq3_s-32k"],
            capture_output=True, timeout=60,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return True
    except Exception:
        return False


def start_nvai_if_needed() -> tuple[bool, str]:
    cfg = load_config()
    base = cfg["nvae_base"].rstrip("/")
    if nvai_alive():
        return True, "already running"
    if not NVAI_START.exists():
        return False, "NVAI start script not found"
    try:
        subprocess.run(["cmd", "/c", str(NVAI_START)], timeout=30,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception as e:
        return False, f"launch failed: {e}"
    for _ in range(30):
        time.sleep(2)
        if nvai_alive():
            return True, "started"
    return False, "start timeout"


def load_styles() -> list[dict]:
    raw = json.loads((DATA / "styles.json").read_text(encoding="utf-8"))
    out = []
    for s in raw:
        num = s.get("number", "")
        group_code = num.split("-")[0]
        out.append({
            "number": num,
            "group": group_code,
            "group_name": STYLE_GROUPS.get(group_code, group_code),
            "reference": s.get("reference", ""),
            "generation_name": s.get("generation_name", ""),
            "traits": s.get("traits", ""),
            "is_ink": num in INK_STYLE_IDS,
            "is_cn": num in CN_STYLE_IDS,
        })
    return out


def parse_upload(raw: bytes, content_type: str) -> tuple[bytes, str]:
    """从浏览器 FormData 中提取真实图片字节与文件名（修复把 multipart 头当图片内容的 bug）。"""
    m = re.search(r'boundary=(?:"([^"]+)"|([^;]+))', content_type or "")
    if not m:
        return raw, "upload.png"
    boundary = (m.group(1) or m.group(2)).strip().encode()
    delim = b"--" + boundary
    for part in raw.split(delim):
        part = part.strip(b"\r\n")
        if not part or part.startswith(b"--"):
            continue
        head, sep, content = part.partition(b"\r\n\r\n")
        if not sep:
            continue
        h = head.decode("utf-8", "replace")
        if 'name="file"' not in h and "name=file" not in h:
            continue
        fn = re.search(r'filename="([^"]*)"', h)
        name = fn.group(1) if fn else "upload.png"
        if content.endswith(b"\r\n"):
            content = content[:-2]
        return content, name
    raise ValueError("multipart 中未找到文件字段")


def sniff_ext(data: bytes, fallback: str) -> str:
    """按文件签名校正扩展名，避免 jpg 被存成 png。"""
    if data[:3] == b"\xff\xd8\xff":
        return ".jpg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return ".png"
    if data[:4] in (b"RIFF",) and data[8:12] == b"WEBP":
        return ".webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return ".gif"
    ext = Path(fallback).suffix.lower()
    return ext if ext in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp") else ".png"


def upload_image(path: Path, base: str) -> str:
    boundary = "----inkstudio" + uuid.uuid4().hex
    ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    fn = path.name.encode("utf-8", "surrogateescape").decode("latin-1", "backslashreplace")
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{fn}"\r\n'
        f"Content-Type: {ctype}\r\n\r\n"
    ).encode("latin-1", "backslashreplace") + path.read_bytes() + \
        f"\r\n--{boundary}--\r\n".encode("latin-1")
    req = urllib.request.Request(
        base + "/api/upload", data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST")
    with urllib.request.urlopen(req, timeout=120) as r:
        d = json.loads(r.read().decode("utf-8"))
    asset_id = d.get("id") or d.get("asset_id")
    if not asset_id:
        raise RuntimeError(f"upload no asset_id: {d}")
    return asset_id


def strata_chat(cfg: dict, messages: list, max_tokens: int = 900,
                temperature: float = 0.6, timeout: float = 300) -> tuple[str, str]:
    """调用 Strata OpenAI 兼容 chat，返回 (content, reasoning)。"""
    base = cfg["strata_base"].rstrip("/")
    headers = {"Content-Type": "application/json"}
    if cfg.get("strata_key"):
        headers["Authorization"] = f"Bearer {cfg['strata_key']}"
    model = cfg.get("strata_model", "")
    if not model:
        try:
            models = http_json(base + "/v1/models", headers=headers, timeout=5)
            ids = [m.get("id") for m in models.get("data", []) if m.get("id")]
            model = ids[0] if ids else "iq3_s"
            cfg["strata_model"] = model
            save_config(cfg)
        except Exception:
            model = "iq3_s"
    payload = {
        "model": model,
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max_tokens,
    }
    d = http_json(base + "/v1/chat/completions", "POST", payload, headers, timeout=timeout)
    msg = d["choices"][0]["message"]
    content = (msg.get("content") or "").strip()
    content = re.sub(r"^```(?:prompt|json)?\s*|\s*```$", "", content).strip()
    return content, (msg.get("reasoning_content") or "").strip()


def build_analyze_messages(cfg: dict, image_path: str, style_pool: list[dict]) -> list:
    """让视觉大模型解读图片：描述人物、提炼特点、从画风库推荐 3-5 个编号。"""
    raw = Path(image_path).read_bytes()
    ext = sniff_ext(raw, image_path)
    mime = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
            ".webp": "image/webp", ".gif": "image/gif"}.get(ext, "image/jpeg")
    b64 = base64.b64encode(raw).decode("ascii")
    # 候选池精简：只列编号+名称，避免超长 prompt 挤占推理预算
    pool = "、".join(f"{s['number']}({s['generation_name']})" for s in style_pool)
    system = "你是中国水墨美术指导。用中文，严格按以下格式输出，不要代码块："
    user = (
        "仔细看这张图，按六行输出：\n"
        "身份: <如果认出这是知名动画/漫画/游戏角色，写官方中文名+英文名+作品名，例如「蒙奇·D·路飞 / Monkey D. Luffy / 海贼王 One Piece」；认不出写「未知角色」>\n"
        "标志: <该角色最标志性的外貌特征，5-8 个逗号分隔：发型发色、帽子、服装颜色、伤疤、配饰；务必写具体，供出图锁身份。"
        "若原图是黑白线稿，只写图中真正可见的形状与轮廓，绝对不要推断颜色（例如红色光线、蓝色短裤），"
        "不确定的颜色一律不写；斜线/墨迹不要脑补成发光特效>\n"
        "描述: <角色/主体、姿态、表情、服装、配色，2-3 句；黑白线稿只描述线条可见内容，不要猜测颜色>\n"
        "特点: <4-8 个逗号分隔的视觉特点>\n"
        "建议: <适合什么画风及原因，1 句>\n"
        "推荐: <从候选画风中挑 3-5 个编号，逗号分隔>\n\n"
        "候选画风：" + pool
    )
    return [
        {"role": "system", "content": system},
        {"role": "user", "content": [
            {"type": "text", "text": user},
            {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}},
        ]},
    ]


def parse_analyze(text: str, style_pool: list[dict]) -> dict:
    """把大模型文本解析成结构化结果，并把推荐编号映射到画风。"""
    valid = {s["number"]: s for s in style_pool}
    result = {"identity": "", "identity_en": "", "signature": [],
              "description": "", "traits": [], "advice": "",
              "recommend": [], "raw": text}
    for line in text.splitlines():
        line = line.strip()
        if ":" in line:
            key, val = line.split(":", 1)
        elif "：" in line:
            key, val = line.split("：", 1)
        else:
            continue
        key, val = key.strip(), val.strip()
        if key == "身份":
            result["identity"] = val
        elif key == "标志":
            result["signature"] = [t.strip() for t in re.split(r"[,，、]", val) if t.strip()][:12]
        elif key == "描述":
            result["description"] = val
        elif key == "特点":
            result["traits"] = [t.strip() for t in re.split(r"[,，、]", val) if t.strip()][:12]
        elif key == "建议":
            result["advice"] = val
        elif key == "推荐":
            ids = re.findall(r"[A-Z]{2}-\d{3}", val)
            result["recommend"] = [
                {"number": i, "name": valid[i]["generation_name"],
                 "ink": valid[i]["is_ink"]}
                for i in ids if i in valid
            ][:6]
    return result


def build_theme_messages(cfg: dict, analysis: dict, style: dict,
                         extra: str, ratio: str) -> list:
    """选定画风后，让大模型把图片解读 + 画风融合成一段中文'画面主题'，供用户填入主题框。"""
    traits = "、".join(analysis.get("traits") or []) or "（未提取到特点）"
    recs = "、".join(r["number"] for r in analysis.get("recommend") or [])
    system = (
        "You are a Chinese art director writing a concise image subject brief. "
        "Reply in CHINESE only. Output ONLY the brief, 2-4 sentences, no headings, no markdown, "
        "no explanation, no quotes. Be concrete and vivid: describe the subject's identity, "
        "pose, expression, clothing, signature details and the atmosphere that will be painted."
    )
    identity = analysis.get("identity", "") or ""
    signature = "、".join(analysis.get("signature") or [])
    identity_lock = (
        f"\n【最高优先级·人物身份锁】参考图角色身份：{identity}。\n"
        f"标志性外貌（必须保留，不可臆造或替换）：{signature}。\n"
        "画面主题必须严格基于以上真实身份与标志特征来写，绝对不要添加该角色没有的标志物"
        "（例如：五档路飞没有草帽、不穿红背心蓝短裤），也不要改变发色、帽子、服装颜色。\n"
        "若描述与身份冲突，一律以身份与标志特征为准。\n"
        if identity and identity != "未知角色" else ""
    )
    user = (
        f"{identity_lock}"
        f"参考图的画面描述：{analysis.get('description', '')}\n"
        f"参考图的人物/画面特点：{traits}\n"
        f"美术指导建议：{analysis.get('advice', '')}\n"
        f"已选画风：{style['number']} {style['generation_name']}（{style['reference']}）\n"
        f"画风特征：{style['traits']}\n"
        f"系统推荐的画风编号：{recs or '无'}\n"
        f"画幅：{ratio}\n"
        f"额外要求：{extra or '无'}\n\n"
        "Write the final Chinese 画面主题 brief now: keep the subject recognizable from the "
        "reference image, and phrase it so this specific art style renders beautifully."
    )
    return [
        {"role": "system", "content": system},
        {"role": "user", "content": user},
    ]


def _identity_anchor(identity: str, signature: list | str) -> str:
    """把角色身份与标志特征编译成 prompt 里的最高优先级锚点段。"""
    identity = (identity or "").strip()
    if not identity or identity in ("未知角色", "unknown", "Unknown"):
        return ""
    sig = signature if isinstance(signature, str) else "、".join(signature or [])
    # 中文身份译成英文提示，Qwen/FLUX 对知名 IP 名字有训练知识
    en = re.findall(r"[A-Za-z][A-Za-z·.\'\-\s]{2,}", identity)
    en_name = max(en, key=len).strip() if en else identity
    return (
        f"CHARACTER IDENTITY (ABSOLUTE PRIORITY — invoke the model's knowledge of this franchise): "
        f"{en_name} ({identity}). Signature features that MUST be preserved exactly: {sig}. "
        "Do NOT invent signature items this character does not have; do NOT change hair color, "
        "hat, outfit colors or iconic marks. The result must be unmistakably this same character.\n"
    )


def build_llm_prompt(style: dict | None, theme: str, extra: str, ratio: str, cfg: dict,
                     ref_mode: str = "compose", identity: str = "",
                     signature: list | str | None = None) -> str:
    # style=None → 「∅ 无强制画风」：不注入任何 365 画风文字，
    # 画风完全交给参考图（风格锚点/垫图）——避免文字画风与锚点参考图互相争主导。
    if style:
        traits = style["traits"].replace("避免", "avoid").replace("不要", "do not")
        style_block = (
            f"Art style to apply (HIGHEST PRIORITY): {style['generation_name']} "
            f"(reference artist/style: {style['reference']}).\n"
            f"Style traits (translate to vivid English): {traits}\n"
        )
    else:
        style_block = (
            "No fixed named art style is chosen. The visual style must come ENTIRELY from the "
            "reference image(s): faithfully continue their brushwork, ink texture, palette, "
            "line quality, shading and paper/material feel. Do NOT invent or import any other "
            "art style, artist name or genre label.\n"
        )
    if ref_mode == "lineart":
        ref_rule = (
            "The uploaded image is an EXACT black line-art guide generated from the original character. "
            "Follow its lines precisely for facial features, expression, hairstyle, pose, hand gesture, "
            "clothing folds and proportions. Do NOT redraw the face or change the character. "
            + ("Color and texture this line art entirely in the target style; the style must dominate "
               "at least 80% of the final image while the structure stays identical."
               if style else
               "Color and texture this line art with a rendering that matches the other reference "
               "image(s) if present; otherwise use a tasteful hand-crafted finish consistent with "
               "the line quality. The structure stays identical.")
        )
    elif ref_mode == "style":
        ref_rule = (
            "The uploaded image is ONLY a POSE and IDENTITY reference. Completely repaint it from "
            "scratch in the target style. Preserve the character's identity, gesture and outfit, "
            "but DISCARD the original rendering: its colors, shading, brushwork, texture, background "
            "and any text or logo. The target style must dominate at least 80% of the final image. "
            "Do NOT say 'based on the attached image' and do NOT ask to keep the original composition."
            if style else
            "The uploaded image is ONLY a POSE and IDENTITY reference. Repaint it from scratch while "
            "continuing the rendering style of the style reference image (the second image) if one "
            "is provided; keep the character's identity, gesture and outfit."
        )
    elif ref_mode == "compose":
        ref_rule = (
            "The uploaded image is the first image. Keep the subject and composition recognizable "
            "while restyling it; refer to it as 'the first image' only if necessary."
        )
    else:
        ref_rule = "No reference image is provided. Invent the composition from the theme."
    return (
        "You are a professional image-generation prompt writer. Write ONE single English prompt "
        "for a local diffusion image model. Output ONLY the prompt text, no explanation, no quotes, "
        "no headings, no bullet points, no Chinese characters.\n\n"
        f"{style_block}"
        f"{_identity_anchor(identity, signature or [])}\n"
        f"Subject / theme described by the user: {theme}\n"
        f"Canvas ratio: {ratio}\n"
        f"Extra requirements (MANDATORY, translate faithfully into English and put them near the START "
        f"of the prompt, never omit or soften them): {extra or 'none'}\n\n"
        f"Reference rule: {ref_rule}\n\n"
        "Rules: describe concrete brushwork, medium, texture and color language. "
        "No text, no watermark, no logo in the artwork unless explicitly requested. "
        "Keep it under 180 words."
    )


def generate_prompt_llm(cfg: dict, style: dict, theme: str, extra: str,
                        ratio: str, reference: bool, ref_mode: str = "compose",
                        identity: str = "", signature: list | str | None = None) -> tuple[str, str]:
    messages = [
        {"role": "system", "content": "You are a terse image prompt writer. Output only the final prompt."},
        {"role": "user", "content": build_llm_prompt(style, theme, extra, ratio, cfg, ref_mode,
                                                     identity, signature)},
    ]
    text, _ = strata_chat(cfg, messages, max_tokens=1200, temperature=0.7)
    if not text:
        raise RuntimeError("LLM returned empty content (reasoning budget exhausted)")
    # Qwen 图生图能直接理解中文：把用户补充要求原文再钉一次，防止 LLM 压缩时丢掉。
    if ref_mode in ("style", "lineart") and extra:
        text = f"{text} [MANDATORY: {extra}]"
    # 身份锚点同样再钉一次，确保 LLM 压缩后角色名仍在最终 prompt 里。
    anchor = _identity_anchor(identity, signature or [])
    if anchor and anchor.strip() not in text:
        text = anchor.strip() + " " + text
    return text, "llm"


def generate_prompt_template(style: dict | None, theme: str, extra: str, ratio: str,
                             reference: bool, ref_mode: str = "compose",
                             identity: str = "", signature: list | str | None = None) -> tuple[str, str]:
    if ref_mode == "lineart":
        ref = (
            "The uploaded image is an EXACT black line-art guide. Follow its lines precisely for "
            "face, expression, hair, pose, gesture, clothing and proportions. Do NOT redraw the "
            "face or change the character. Color and texture this line art entirely in this style."
            if style else
            "The uploaded image is an EXACT black line-art guide. Follow its lines precisely for "
            "face, expression, hair, pose, gesture, clothing and proportions. Do NOT redraw the "
            "face or change the character. Color and texture this line art matching the rendering "
            "style of the other reference image(s); keep the structure identical."
        )
        redraw = ""
    elif ref_mode == "style":
        ref = (
            "The uploaded image is ONLY a pose and identity reference. Completely repaint it from "
            "scratch in this style; discard its original colors, shading, brushwork, texture, "
            "background and text. The target style must dominate the final image."
            if style else
            "The uploaded image is ONLY a pose and identity reference. Repaint it from scratch, "
            "continuing the rendering style of the style reference image (the second image): keep "
            "the character's identity, gesture and outfit."
        )
        redraw = "Extract only the subject, gesture and outfit; redraw everything else from scratch."
    elif ref_mode == "compose":
        ref = (
            "Use the attached image as the first image: keep subject and composition recognizable "
            "while restyling it."
        )
        redraw = ""
    else:
        ref, redraw = "", ""
    if style:
        style_parts = [
            f"Style (HIGHEST PRIORITY): {style['generation_name']}.",
            f"Reference artist and style: {style['reference']}.",
            f"Core style traits: {style['traits']}",
        ]
    else:
        # 「∅ 无强制画风」：画风完全交给参考图，不注入 365 画风文字
        style_parts = [
            "No fixed named art style: match the visual style (brushwork, ink texture, palette, "
            "line quality, paper feel) of the reference image(s) exactly; do NOT import any other "
            "art style or artist name." if (reference or ref_mode != "none") else
            "Use a natural hand-crafted illustration look that best serves the theme."
        ]
    parts = style_parts + [
        _identity_anchor(identity, signature or []).strip(),
        f"Theme: {theme}",
        redraw, ref,
        f"Canvas ratio {ratio}.",
        f"MANDATORY extra requirements: {extra}" if extra else "",
        "No text, watermark or logo in the artwork.",
    ]
    return " ".join(p for p in parts if p), "template"


def run_prompt_job(pid: str, cfg: dict, style: dict, body: dict) -> None:
    """异步写 prompt：不阻塞 HTTP，看门狗可超时标记，用户可随时杀进程。"""
    p = PROMPT_JOBS[pid]
    p["updated"] = time.time()
    try:
        mode = body.get("mode", cfg.get("prompt_mode", "llm"))
        theme = body.get("theme", "")
        extra = body.get("extra", "")
        ratio = body.get("ratio", "2:3")
        reference = bool(body.get("reference", True))
        ref_mode = body.get("ref_mode", "compose" if reference else "none")
        identity = body.get("identity", "") or ""
        signature = body.get("signature", "") or ""
        reset_workflow(use_llm=(mode == "llm"))

        if mode == "llm":
            mark_step("prompt", "running", "正在唤醒本地大模型…")
            ok, msg = start_strata_if_needed()
            if not ok:
                raise RuntimeError(f"Strata 启动失败: {msg}")
            mark_step("prompt", "running", f"模型就绪，正在撰写 prompt… ({msg})")
            prompt, source = generate_prompt_llm(cfg, style, theme, extra, ratio, reference, ref_mode,
                                                  identity, signature)
        else:
            mark_step("prompt", "running", "离线模板编译中…")
            prompt, source = generate_prompt_template(style, theme, extra, ratio, reference, ref_mode,
                                                       identity, signature)

        # 最终 prompt 统一钉结构锁：无论来自 LLM 还是模板，用户看到的与出图用的是同一份。
        prompt = enforce_structure_lock(prompt, ref_mode)

        if p.get("status") == "timeout":
            return  # 看门狗已判超时，丢弃迟到结果
        mark_step("prompt", "done", "Prompt 已就绪")
        p.update(status="done", prompt=prompt, source=source, updated=time.time())
    except Exception as e:
        if p.get("status") == "timeout":
            return
        try:
            prompt, source = generate_prompt_template(
                style, body.get("theme", ""), body.get("extra", ""),
                body.get("ratio", "2:3"), bool(body.get("reference", True)),
                body.get("ref_mode", "compose"), identity, signature)
            prompt = enforce_structure_lock(prompt, body.get("ref_mode", "compose"))
            mark_step("prompt", "done", f"大模型失败，已用模板兜底（{type(e).__name__}）")
            p.update(status="done", prompt=prompt,
                     source=f"template (LLM failed: {type(e).__name__})",
                     updated=time.time())
        except Exception as e2:
            mark_step("prompt", "error", str(e2))
            p.update(status="error", error=str(e), updated=time.time())


def run_analyze_job(aid: str, cfg: dict, body: dict) -> None:
    """异步：图片解读（analyze）或结合画风生成主题（theme）。"""
    a = ANALYZE_JOBS[aid]
    a["updated"] = time.time()
    mode = body.get("mode", "analyze")
    label = "本地大模型生成主题" if mode == "theme" else "本地大模型看图解读"
    # 解读 / 主题走独立的小工作流，前端工作流面板与「生成 Prompt / 出图」共用同一套进度显示。
    reset_workflow(keys=[("analyze", label, 60)])
    mark_step("analyze", "running", "正在唤醒本地大模型…")
    try:
        ok, msg = start_strata_if_needed()
        if not ok:
            raise RuntimeError(f"Strata 启动失败: {msg}")
        mark_step("analyze", "running", f"模型就绪，正在{'写主题' if mode == 'theme' else '看图解读'}…")
        styles = load_styles()
        if mode == "theme":
            analysis = body.get("analysis") or {}
            style = next((s for s in styles if s["number"] == body.get("style")), None)
            if not style:
                raise RuntimeError("请先选择一个画风")
            messages = build_theme_messages(
                cfg, analysis, style, body.get("extra", ""), body.get("ratio", "2:3"))
            # reasoning 会吃 token，800 时曾返回空内容；提高到 1600 保证主题有输出预算。
            text, _ = strata_chat(cfg, messages, max_tokens=1600, temperature=0.7)
            if not text:
                raise RuntimeError("大模型返回空内容")
            mark_step("analyze", "done", "主题已生成")
            a.update(status="done", theme=text.strip(), updated=time.time())
        else:
            image = body.get("image", "")
            if not image or not Path(image).exists():
                raise RuntimeError("请先上传参考图")
            # 候选池：中国水墨 13 + 中国风 19 优先，其余按组抽样补齐到 ~60 个
            pool = [s for s in styles if s["is_cn"]]
            others = [s for s in styles if not s["is_cn"]]
            step = max(1, len(others) // 42)
            pool += others[::step][:42]
            messages = build_analyze_messages(cfg, image, pool)
            text, _ = strata_chat(cfg, messages, max_tokens=1800, temperature=0.5)
            if not text:
                raise RuntimeError("大模型返回空内容")
            result = parse_analyze(text, styles)
            mark_step("analyze", "done", f"已识别：{result.get('identity') or '未知角色'}")
            a.update(status="done", result=result, updated=time.time())
    except Exception as e:
        msg = f"{type(e).__name__}: {e}"
        mark_step("analyze", "error", msg)
        finish_workflow(msg)
        a.update(status="error", error=msg, updated=time.time())
    else:
        finish_workflow()


def cancel_remote_job(j: dict) -> None:
    rid = j.get("remote_job")
    if not rid:
        return
    try:
        base = load_config()["nvae_base"].rstrip("/")
        http_json(base + f"/api/jobs/{rid}/cancel", "POST", timeout=8)
    except Exception:
        pass


def _save_result(remote: str, base: str | None = None, prefix: str = "") -> str:
    """NVAI 返回绝对路径或 /files/... URL，统一复制到 output 目录。"""
    base = (base or NVAI_BASE).rstrip("/")
    name = Path(urlparse(remote).path).name or f"{uuid.uuid4().hex[:12]}.png"
    dst = OUTPUT / f"{prefix}{int(time.time())}_{uuid.uuid4().hex[:8]}_{name}"
    try:
        if Path(remote).exists():
            shutil.copy(Path(remote), dst)
        elif remote.startswith("/files/"):
            dst.write_bytes(urllib.request.urlopen(base + remote, timeout=60).read())
        elif remote.startswith("http"):
            dst.write_bytes(urllib.request.urlopen(remote, timeout=60).read())
        else:
            return f"COPY_FAILED: {remote} (unknown path)"
    except Exception as e:
        return f"COPY_FAILED: {remote} ({e})"
    return str(dst)


LINEART_PROMPT = (
    "Convert the first image into a clean black ink line art drawing on pure white paper. "
    "Preserve the EXACT same character: facial expression, eyes, mouth, hairstyle, straw hat, "
    "pose, hand gesture, clothing folds and body proportions. Only crisp black outlines and "
    "very sparse hatching. No color, no gray shading, no background, no text, no watermark."
)


def _is_lineart(im: "Image.Image") -> bool:
    """判断原图是否已经是黑白线稿：彩色占比极低 + 亮背景占比高。"""
    small = im.convert("RGB")
    small.thumbnail((400, 400))
    px = list(small.getdata())
    n = len(px) or 1
    colored = sum(1 for r, g, b in px if max(r, g, b) - min(r, g, b) > 28) / n
    g = small.convert("L")
    light = sum(1 for p in g.getdata() if p > 215) / n
    return colored < 0.06 and light > 0.55


def deterministic_lineart(src_path: Path) -> tuple[str, str]:
    """无 GPU、零等待：智能抽结构线稿，返回 (路径, 采用策略)。

    关键修复：若原图本身就是黑白线稿（尤其是低分辨率图），跳过二次 FIND_EDGES，
    否则会把细线打成断续噪点。改为放大 + 对比度增强 + 二值化 + 形态学连接断线。
    """
    im = Image.open(src_path).convert("RGB")
    lineart = _is_lineart(im)
    # 低分辨率先放大，避免细线在边缘检测/二值化时断裂
    min_side = min(im.size)
    if min_side < 900:
        scale = 1400 / min_side
        im = im.resize((int(im.width * scale), int(im.height * scale)),
                       Image.Resampling.LANCZOS)
    gray = im.convert("L")
    if lineart:
        # 原图已是线稿：只需增强对比、去浅灰噪、连接断线，绝不再做边缘检测
        gray = ImageOps.autocontrast(gray, cutoff=1)
        bw = gray.point(lambda p: 0 if p < 165 else 255)
        # 闭运算：先膨胀补断线，再腐蚀回原宽度，避免线条断续
        bw = bw.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.MinFilter(3))
        strategy = "原图即线稿·增强保留"
    else:
        # 彩色/写实图：高斯去噪后边缘检测
        gray = ImageOps.autocontrast(gray, cutoff=1)
        gray = gray.filter(ImageFilter.GaussianBlur(1.2))
        edges = gray.filter(ImageFilter.FIND_EDGES)
        edges = ImageOps.autocontrast(edges, cutoff=2)
        bw = edges.point(lambda p: 0 if p > 105 else 255)
        bw = bw.filter(ImageFilter.MinFilter(3))
        strategy = "彩色图·边缘检测"
    dst = OUTPUT / f"lineart_{int(time.time())}_{uuid.uuid4().hex[:8]}.png"
    bw.convert("RGB").save(dst)
    return str(dst), strategy


def prepare_lineart(src_path: Path, asset_id: str, base: str, w: int, h: int,
                    j: dict) -> tuple[str, str]:
    """优先本地智能线稿；Pillow 不可用时回退到 AI 线稿（Qwen 图生图）。"""
    if HAS_PIL:
        try:
            path, strategy = deterministic_lineart(src_path)
            return path, strategy
        except Exception:
            pass
    path = generate_lineart_asset(asset_id, base, w, h, j)
    return path, "AI 生成线稿"


def generate_lineart_asset(asset_id: str, base: str, w: int, h: int,
                           j: dict, timeout: int = 420) -> str:
    """Pillow 不可用时的后备：用 Qwen 图生图把原图转成结构线稿。"""
    gen = {
        "prompt": LINEART_PROMPT,
        "model_id": "qwen-image-2512-int8",
        "width": w, "height": h,
        "batch_size": 1,
        "image_asset_id": asset_id,
        "denoise": 0.42,
        "negative_prompt": "color, shading, gray, background, text, watermark, logo",
        "upsample_prompt": False,
    }
    d = http_json(base + "/api/generate/image", "POST", gen, timeout=120)
    lid = d.get("job_id") or d.get("id")
    if not lid:
        raise RuntimeError("线稿任务提交失败")
    j["lineart_job"] = lid
    deadline = time.time() + timeout
    while time.time() < deadline:
        if j.get("cancel"):
            cancel_remote_job({"remote_job": lid})
            raise RuntimeError("用户取消")
        st = http_json(base + f"/api/jobs/{lid}", timeout=10)
        state = st.get("status", "")
        j["updated"] = time.time()
        prog = st.get("progress")
        mark_step("lineart", "running",
                  f"线稿 {st.get('stage') or state}",
                  float(prog) if isinstance(prog, (int, float)) else None)
        if state in ("done", "succeeded", "completed"):
            for aid in st.get("asset_ids") or []:
                a = http_json(base + f"/api/assets/{aid}", timeout=10)
                url = a.get("url") or a.get("thumb_url")
                if url:
                    path = _save_result(url, base, prefix="lineart_")
                    if not path.startswith("COPY_FAILED"):
                        return path
            for f in st.get("files") or []:
                path = _save_result(f, base, prefix="lineart_")
                if not path.startswith("COPY_FAILED"):
                    return path
            raise RuntimeError("线稿完成但未拿到文件")
        if state in ("error", "failed", "cancelled"):
            raise RuntimeError(f"线稿失败: {st.get('error') or state}")
        time.sleep(2)
    raise RuntimeError("线稿生成超时")


def run_nvai_job(job_id: str, cfg: dict, payload: dict) -> None:
    j = JOBS[job_id]
    base = cfg["nvae_base"].rstrip("/")
    try:
        ensure_workflow()
        j["status"] = "uploading"
        j["stage"] = "uploading"
        j["updated"] = time.time()
        mark_step("upload", "running", "上传参考图…", 0.1)

        asset_ids = []
        for p in payload["images"]:
            asset_ids.append(upload_image(Path(p), base))
        # 额外参考（如画布风格锚点）：必须先上传换成 NVAI asset_id，
        # 之前直接把文件路径塞给 reference_asset_ids 是无效的。
        extra_ids = []
        if payload.get("ref_mode") == "compose":
            for p in payload.get("extra_refs", []):
                try:
                    extra_ids.append(upload_image(Path(p), base))
                except Exception:
                    pass   # 单张额外参考失败不阻断整单任务
        mark_step("upload", "done",
                  f"已上传 {len(asset_ids)} 张" + (f"（另 {len(extra_ids)} 张风格参考）" if extra_ids else ""))

        effective_mode = payload.get("ref_mode", "compose")
        if effective_mode == "lineart" and asset_ids:
            try:
                mark_step("lineart", "running", "正在提取结构线稿…", 0.05)
                lp, how = prepare_lineart(
                    Path(payload["images"][0]), asset_ids[0], base,
                    payload["width"], payload["height"], j)
                line_asset = upload_image(Path(lp), base)
                mark_step("lineart", "done", f"{how}完成，人物结构已锁定")
                j["lineart_path"] = lp
                snap = j.get("request_snapshot")
                if isinstance(snap, dict):
                    snap["lineart"] = {
                        "path": lp, "method": how, "asset_id": line_asset,
                        "source_image": payload["images"][0],
                    }
                asset_ids = [line_asset]
                effective_mode = "style"
            except Exception as e:
                # 线稿保形失败必须显式报错：静默回退到「风格重绘」正是换脸的隐形入口。
                msg = (f"线稿保形失败：{e}。请检查参考图是否清晰、是否含大面积文字或截图边框；"
                       "确认要放弃人物一致性时，可手动把垫图模式改为「风格重绘」。")
                mark_step("lineart", "error", msg)
                j["status"] = "error"
                j["error"] = msg
                j["updated"] = time.time()
                snap = j.get("request_snapshot")
                if isinstance(snap, dict):
                    snap["lineart_error"] = str(e)
                finish_workflow(msg)
                return
        else:
            mark_step("lineart", "skipped", "未启用线稿保形")

        mark_step("submit", "running", "提交任务到 NVAI…")
        j["status"] = "submitting"
        # 合成组编辑式（FLUX 3 + 风格锚点）：必须打开 upsampler，实测证明它把
        # 「保第一张人物 / 只取第二张画风」扩写成完整编辑指令，是人物不漂移的关键。
        # 普通出图仍关闭，避免共卡机器上 upsampler 长时间卡住。
        is_compose_edit = (effective_mode == "compose" and bool(extra_ids)
                           and str(payload.get("model", "")).startswith("flux3"))
        is_outpaint = (effective_mode == "outpaint" and bool(asset_ids))
        gen = {
            "prompt": payload["prompt"],
            "model_id": payload["model"],
            "width": payload["width"],
            "height": payload["height"],
            "batch_size": payload["batch"],
            # 合成组编辑式与原生扩图都靠 upsampler 把编辑指令扩写完整（实测保人/无缝的关键）
            "upsample_prompt": True if (is_compose_edit or is_outpaint) else False,
        }
        if payload.get("steps"):
            gen["steps"] = int(payload["steps"])
        if is_outpaint:
            # NVAI 原生 outpaint：原图作底图 + 四边扩展像素，服务端只在新增边延续画面，
            # 原图像素级保留。实测（2026-12-09）FLUX 3 无缝、无白边残留。
            gen["image_asset_id"] = asset_ids[0]
            ext = payload.get("outpaint") or [128, 128, 128, 128]
            gen["outpaint"] = [max(0, min(1024, int(v))) for v in ext[:4]]
            # outpaint 尺寸由 NVAI 按 原图+四边 自动算，忽略 pick_size 的文生图尺寸
            gen.pop("width", None); gen.pop("height", None)
        elif effective_mode == "style" and asset_ids:
            # Qwen Image 图生图：denoise 决定对原图的重绘强度，风格指令才能真正生效。
            gen["image_asset_id"] = asset_ids[0]
            gen["denoise"] = safe_denoise(effective_mode, payload.get("denoise", 0.72))
        elif asset_ids:
            # 原行为：FLUX 3 参考图更适合「照着原图编辑 / 保持角色一致」。
            # extra_refs 已在开头上传为 asset_id（含画布风格锚点）。
            gen["reference_asset_ids"] = asset_ids + extra_ids
        if payload.get("negative"):
            gen["negative_prompt"] = payload["negative"]
        snap = j.get("request_snapshot")
        if isinstance(snap, dict):
            snap["effective_generation"] = {
                "prompt": gen.get("prompt", ""),
                "model_id": gen.get("model_id"),
                "width": gen.get("width"), "height": gen.get("height"),
                "image_asset_id": gen.get("image_asset_id"),
                "reference_asset_ids": gen.get("reference_asset_ids"),
                "outpaint": gen.get("outpaint"),
                "denoise": gen.get("denoise"), "steps": gen.get("steps"),
            }
            append_snapshot_log(snap, "final")
        d = http_json(base + "/api/generate/image", "POST", gen, timeout=120)
        j["remote_job"] = d.get("job_id") or d.get("id")
        mark_step("submit", "done", f"NVAI 任务 {j['remote_job']}")

        j["status"] = "generating"
        j["stage"] = "queued"
        j["updated"] = time.time()
        mark_step("generate", "running", "排队中…")

        deadline = time.time() + 900
        while time.time() < deadline:
            if j.get("cancel"):
                cancel_remote_job(j)
                j["status"] = "cancelled"
                mark_step("generate", "error", "用户取消")
                finish_workflow("用户取消")
                return
            try:
                st = http_json(base + f"/api/jobs/{j['remote_job']}", timeout=10)
                state = st.get("status", "")
                stage = st.get("stage", "")
                progress = st.get("progress", 0)
                j["stage"] = stage
                j["progress"] = progress
                j["updated"] = time.time()
                if isinstance(progress, (int, float)) and 0 < progress < 1:
                    mark_step("generate", "running", f"{stage} · {int(progress*100)}%", progress)
                else:
                    mark_step("generate", "running", stage or state)

                if state in ("done", "succeeded", "completed"):
                    mark_step("generate", "done", "生成完成")
                    mark_step("download", "running", "下载结果…", 0.1)
                    results = []
                    for aid in st.get("asset_ids") or []:
                        try:
                            a = http_json(base + f"/api/assets/{aid}", timeout=10)
                            url = a.get("url") or a.get("thumb_url")
                            if url:
                                results.append(_save_result(url, base))
                        except Exception:
                            continue
                    for f in st.get("files") or []:
                        results.append(_save_result(f, base))
                    if results:
                        j["files"] = results
                        j["status"] = "done"
                        mark_step("download", "done", f"{len(results)} 个文件")
                        finish_workflow()
                        return
                    j["status"] = "error"
                    j["error"] = "job done but no files"
                    mark_step("download", "error", j["error"])
                    finish_workflow(j["error"])
                    return
                elif state in ("error", "failed", "cancelled"):
                    j["status"] = "error"
                    j["error"] = str(st.get("error") or state)
                    mark_step("generate", "error", j["error"])
                    finish_workflow(j["error"])
                    return
            except Exception:
                pass
            time.sleep(3)
        j["status"] = "error"
        j["error"] = "generation timeout (15 min)"
        mark_step("generate", "error", j["error"])
        finish_workflow(j["error"])
    except Exception as e:
        j["status"] = "error"
        j["error"] = f"{type(e).__name__}: {e}"
        mark_step("generate", "error", j["error"])
        finish_workflow(j["error"])


# ---------------------------------------------------------------- 防卡死看门狗

def watchdog_loop() -> None:
    """每 2 秒检查一次：阶段无进展 / prompt 超时 -> 自动判错并取消远端任务。

    关闭时经 lifecycle.SHUTDOWN 立即唤醒并退出，不再被强杀。
    """
    while not lifecycle.requested():
        if lifecycle.wait(2):
            break
        try:
            cfg = load_config()
            if not cfg.get("watchdog_enabled", True):
                continue
            now = time.time()
            with STATE_LOCK:
                jobs = list(JOBS.items())
                prompts = list(PROMPT_JOBS.items())
                analyzes = list(ANALYZE_JOBS.items())
            for jid, j in jobs:
                if j.get("status") in ("done", "error", "cancelled"):
                    continue
                stage = (j.get("stage") or j.get("status") or "").lower()
                limit = float(cfg.get("upsample_timeout", 240)) if "upsampl" in stage \
                    else float(cfg.get("stage_timeout", 900))
                if now - j.get("updated", now) > limit:
                    msg = f"防卡死：阶段「{j.get('stage') or j.get('status')}」{int(limit)}s 无进展，已自动中止"
                    j["status"] = "error"
                    j["error"] = msg
                    j["updated"] = now
                    cancel_remote_job(j)
                    mark_step("generate", "error", msg)
                    finish_workflow(msg)
                    print(f"[watchdog] job {jid}: {msg}")
            for pid, p in prompts:
                if p.get("status") == "running" and now - p.get("updated", now) > \
                        float(cfg.get("prompt_timeout", 420)):
                    p["status"] = "timeout"
                    p["error"] = "防卡死：本地大模型超时，请重启 Strata 或改用模板模式"
                    p["updated"] = now
                    mark_step("prompt", "error", p["error"])
                    finish_workflow(p["error"])
                    print(f"[watchdog] prompt {pid}: {p['error']}")
            for aid, a in analyzes:
                if a.get("status") == "running" and now - a.get("updated", now) > \
                        float(cfg.get("prompt_timeout", 420)):
                    a["status"] = "timeout"
                    a["error"] = "防卡死：本地大模型看图超时，请重启 Strata 或重试"
                    a["updated"] = now
                    mark_step("analyze", "error", a["error"])
                    finish_workflow(a["error"])
                    print(f"[watchdog] analyze {aid}: {a['error']}")
        except Exception as e:
            print(f"[watchdog] error: {e}")


# ---------------------------------------------------------------- 资源与进程监控

PROTECTED_NAMES = {
    "system", "system idle process", "smss.exe", "csrss.exe", "wininit.exe",
    "services.exe", "lsass.exe", "winlogon.exe", "svchost.exe", "explorer.exe",
    "dwm.exe", "fontdrvhost.exe", "conhost.exe", "sihost.exe", "ctfmon.exe",
    "taskhostw.exe", "runtimebroker.exe", "searchindexer.exe", "spoolsv.exe",
    "audiodg.exe", "winlogon.exe", "lgautoupdateservice.exe",
    "workbuddy.exe", "code.exe", "cursor.exe",
}
INTEREST_KEYWORDS = ("strata", "nvai", "python", "comfy", "uvicorn", "node", "inkstudio")

_resource_cache: dict = {"at": 0, "data": {}}


def _csv_lines(text: str) -> list[list[str]]:
    out = []
    for line in text.splitlines():
        try:
            out.append(next(csv.reader([line])))
        except Exception:
            continue
    return out


def _tasklist() -> list[dict]:
    try:
        raw = subprocess.run(["tasklist", "/FO", "CSV", "/NH"], capture_output=True,
                             text=True, encoding="gbk", errors="replace", timeout=20).stdout
    except Exception:
        return []
    procs = []
    for row in _csv_lines(raw):
        if len(row) < 5:
            continue
        name, pid = row[0], row[1]
        mem_txt = row[4].replace("K", "").replace(",", "").strip()
        try:
            mem_mb = round(int(mem_txt) / 1024, 1)
        except Exception:
            mem_mb = 0
        procs.append({"pid": int(pid) if pid.isdigit() else 0,
                      "name": name, "mem_mb": mem_mb})
    return procs


def _gpu_info() -> tuple[dict, dict[int, int]]:
    gpu = {"name": "N/A", "used_mb": 0, "total_mb": 0, "util": 0, "available": False}
    gpu_pids: dict[int, int] = {}
    try:
        raw = subprocess.run(
            ["nvidia-smi", "--query-gpu=name,memory.used,memory.total,utilization.gpu",
             "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=10).stdout
        row = _csv_lines(raw)
        if row and len(row[0]) >= 4:
            gpu = {"name": row[0][0].strip(), "used_mb": int(float(row[0][1])),
                   "total_mb": int(float(row[0][2])), "util": int(float(row[0][3])),
                   "available": True}
    except Exception:
        pass
    try:
        raw = subprocess.run(
            ["nvidia-smi", "--query-compute-apps=pid,process_name,used_memory",
             "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=10).stdout
        for row in _csv_lines(raw):
            if len(row) >= 3 and row[0].strip().isdigit():
                try:
                    gpu_pids[int(row[0].strip())] = int(float(row[2].strip()))
                except Exception:
                    gpu_pids[int(row[0].strip())] = 0
    except Exception:
        pass
    return gpu, gpu_pids


def port_pids(port: int) -> set[int]:
    try:
        raw = subprocess.run(["netstat", "-ano"], capture_output=True,
                             text=True, encoding="gbk", errors="replace", timeout=15).stdout
    except Exception:
        return set()
    pids = set()
    for line in raw.splitlines():
        parts = line.split()
        if len(parts) >= 5 and parts[-1].isdigit() and "LISTENING" in line:
            if parts[1].endswith(f":{port}"):
                pids.add(int(parts[-1]))
    return pids


def collect_resources(force: bool = False) -> dict:
    now = time.time()
    if not force and now - _resource_cache["at"] < 1.5:
        return _resource_cache["data"]
    gpu, gpu_pids = _gpu_info()
    procs = _tasklist()
    cfg = load_config()
    def cfg_port(key: str, fallback: int) -> int:
        try:
            return int(re.search(r":(\d+)", cfg[key]).group(1))
        except Exception:
            return fallback
    nvai_pids = port_pids(cfg_port("nvae_base", 8100))
    strata_pids = port_pids(cfg_port("strata_base", 8095))
    self_pid = os.getpid()
    interesting = []
    for p in procs:
        low = p["name"].lower()
        gpu_mem = gpu_pids.get(p["pid"], 0)
        is_service = p["pid"] in nvai_pids or p["pid"] in strata_pids
        keyword = any(k in low for k in INTEREST_KEYWORDS)
        # 显卡上的浏览器/桌面进程不算"可清理占用"，只有显存大户或服务进程才标记
        heavy = gpu_mem >= 800 or p["mem_mb"] > 1500
        flag = is_service or keyword or heavy
        if not flag:
            continue
        p["gpu_mem_mb"] = gpu_mem
        p["on_gpu"] = gpu_mem > 0 and (heavy or is_service or keyword)
        p["is_nvai"] = p["pid"] in nvai_pids
        p["is_strata"] = p["pid"] in strata_pids
        p["is_self"] = p["pid"] == self_pid
        p["protected"] = low in PROTECTED_NAMES or p["is_self"] or p["pid"] == os.getppid()
        p["can_kill"] = (not p["protected"]) and (is_service or keyword or heavy)
        interesting.append(p)
    interesting.sort(key=lambda x: (not x["on_gpu"], -(x["gpu_mem_mb"] or x["mem_mb"])))
    threads = [{"name": t.name, "ident": t.ident, "daemon": t.daemon}
               for t in threading.enumerate()]
    data = {
        "gpu": gpu, "gpu_pids": sorted(gpu_pids),
        "gpu_heavy": [{"pid": k, "mb": v} for k, v in gpu_pids.items() if v >= 500],
        "processes": interesting[:40], "process_total": len(procs),
        "threads": threads, "thread_count": len(threads),
        "self_pid": self_pid,
        "services": {"strata": strata_alive(), "nvai": nvai_alive()},
        "jobs": {
            "active": sum(1 for j in JOBS.values()
                          if j.get("status") not in ("done", "error", "cancelled")),
            "total": len(JOBS),
            "prompts": sum(1 for p in PROMPT_JOBS.values() if p.get("status") == "running"),
        },
        "watchdog": bool(cfg.get("watchdog_enabled", True)),
        "time": now,
    }
    _resource_cache.update(at=now, data=data)
    return data


def kill_pid(pid: int, name: str = "", tree: bool = False) -> tuple[bool, str]:
    if pid <= 0:
        return False, "无效 PID"
    if pid == os.getpid() or pid == os.getppid():
        return False, "拒绝结束工作台自身或父进程"
    actual = next((p["name"] for p in _tasklist() if p["pid"] == pid), None)
    if actual is None:
        return False, "进程已不存在"
    if actual.lower() in PROTECTED_NAMES:
        return False, f"系统保护进程，拒绝结束：{actual}"
    if name and actual.lower() != name.lower():
        return False, f"进程名已变更（期望 {name}，实际 {actual}），拒绝结束"
    cmd = ["taskkill", "/PID", str(pid), "/F"]
    if tree:
        cmd.append("/T")
    try:
        r = subprocess.run(cmd, capture_output=True, text=True,
                           encoding="gbk", errors="replace", timeout=20)
        out = (r.stdout or r.stderr or "").strip()[:200]
        return r.returncode == 0, out or f"已结束 {actual} (PID {pid})"
    except Exception as e:
        return False, str(e)


def run_service_action(aid: str, service: str, action: str) -> None:
    a = SERVICE_ACTIONS[aid]
    a["status"] = "running"
    a["started"] = time.time()
    try:
        if service == "strata":
            if action in ("stop", "restart"):
                a["message"] = "正在停止 Strata…"
                stop_strata_to_free_vram()
                for pid in port_pids(8095):
                    kill_pid(pid)
            if action in ("start", "restart"):
                a["message"] = "正在启动 Strata（模型加载约 1-3 分钟）…"
                ok, msg = start_strata_if_needed()
                if not ok:
                    raise RuntimeError(msg)
            a["message"] = f"Strata {action} 完成"
        elif service == "nvai":
            if action in ("stop", "restart"):
                a["message"] = "正在停止 NVAI…"
                for pid in port_pids(8100):
                    kill_pid(pid)
                time.sleep(2)
            if action in ("start", "restart"):
                a["message"] = "正在启动 NVAI…"
                ok, msg = start_nvai_if_needed()
                if not ok:
                    raise RuntimeError(msg)
            a["message"] = f"NVAI {action} 完成"
        elif service == "reset":
            a["message"] = "正在取消所有任务…"
            with STATE_LOCK:
                for j in JOBS.values():
                    if j.get("status") not in ("done", "error", "cancelled"):
                        j["cancel"] = True
                        cancel_remote_job(j)
                for p in PROMPT_JOBS.values():
                    if p.get("status") == "running":
                        p["status"] = "cancelled"
            a["message"] = "正在释放 Strata 显存…"
            stop_strata_to_free_vram()
            for pid in port_pids(8095):
                kill_pid(pid)
            # 停 NVAI 释放其显存，但不再自动重启——用户会手动重启（或下次出图自动拉起）
            a["message"] = "正在停止 NVAI（释放显存，稍后可手动重启）…"
            for pid in port_pids(8100):
                kill_pid(pid)
            with STATE_LOCK:
                WORKFLOW.clear()
                WORKFLOW.update(new_workflow(True))
                WORKFLOW["active"] = False
            a["message"] = "资源已清空：任务已取消，Strata / NVAI 显存已释放（NVAI 未重启，可手动启动或下次出图自动拉起）"
        else:
            raise RuntimeError(f"unknown service: {service}")
        a["status"] = "done"
    except Exception as e:
        a["status"] = "error"
        a["error"] = str(e)
        a["message"] = f"失败：{e}"
    a["updated"] = time.time()


# ---------------------------------------------------------------- HTTP Handler

class Handler(BaseHTTPRequestHandler):
    server_version = "InkStudio/2.0"

    def log_message(self, fmt, *args):
        if os.environ.get("INKSTUDIO_VERBOSE"):
            super().log_message(fmt, *args)

    def _send(self, code: int, body: bytes, ctype: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj: dict, code: int = 200) -> None:
        self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"),
                   "application/json; charset=utf-8")

    def _file(self, path: Path, ctype: str | None = None) -> None:
        if not path.exists():
            self._json({"error": "not found"}, 404)
            return
        ctype = ctype or mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype == "application/javascript":
            ctype += "; charset=utf-8"
        self._send(200, path.read_bytes(), ctype)

    def _send_range(self, path: Path, ctype: str | None = None) -> None:
        """支持 HTTP Range 的分块文件响应（视频拖进度条的关键），无 Range 时退化为 200 全量。"""
        if not path.exists():
            self._json({"error": "not found"}, 404)
            return
        ctype = ctype or mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype == "application/javascript":
            ctype += "; charset=utf-8"
        size = path.stat().st_size
        start, end, code = 0, size - 1, 200
        rng = (self.headers.get("Range") or "") if hasattr(self, "headers") else ""
        if rng.startswith("bytes="):
            try:
                spec = rng[6:].split(",")[0].strip()
                a, b = spec.split("-", 1)
                if a:
                    start = int(a)
                if b:
                    end = min(int(b), size - 1)
                if start < 0 or start >= size or start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", "bytes */%d" % size)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                code = 206
            except (ValueError, TypeError):
                start, end, code = 0, size - 1, 200
        length = end - start + 1
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-store")
        if code == 206:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.end_headers()
        with open(path, "rb") as f:
            f.seek(start)
            left = length
            while left > 0:
                chunk = f.read(min(64 * 1024, left))
                if not chunk:
                    break
                self.wfile.write(chunk)
                left -= len(chunk)

    def do_GET(self) -> None:
        u = urlparse(self.path)
        q = parse_qs(u.query)
        path = u.path
        # 多媒体无限画布：/media 与 /api/media 交由独立模块处理（异常隔离，绝不影响画图通道）
        if path == "/media" or path.startswith("/media/") or path.startswith("/api/media"):
            try:
                import sys as _sys
                import media_api as _media
                _media.handle_media(self, u, is_post=False, server=_sys.modules[__name__])
            except Exception as _e:
                try:
                    self._json({"error": "media module error: %s" % _e}, 500)
                except Exception:
                    pass
            return
        # 首启向导：内嵌网页 + 只读环境探测（异常隔离，绝不影响画图通道）
        if path in ("/setup", "/setup/") or path.startswith("/setup/") or path.startswith("/api/setup"):
            try:
                import setup_wizard as _setup
                _setup.handle_setup(self, u, is_post=False, server=sys.modules[__name__])
            except Exception as _e:
                try:
                    self._json({"error": "setup module error: %s" % _e}, 500)
                except Exception:
                    pass
            return
        if path == "/":
            self._file(STATIC / "index.html", "text/html")
        elif path in ("/app.js", "/style.css", "/canvas.js"):
            self._file(STATIC / path.lstrip("/"))
        elif path == "/data/thumbs.js":
            self._file(DATA / "index-thumbnails.js", "application/javascript")
        elif path == "/api/styles":
            styles = load_styles()
            group_filter = q.get("group", [None])[0]
            kind = q.get("kind", [None])[0]
            if group_filter:
                styles = [s for s in styles if s["group"] == group_filter]
            if kind == "ink":
                styles = [s for s in styles if s["is_ink"]]
            elif kind == "cn":
                styles = [s for s in styles if s["is_cn"]]
            self._json({"total": len(styles), "styles": styles})
        elif path == "/api/groups":
            self._json({"groups": STYLE_GROUPS, "ink_count": len(INK_STYLE_IDS),
                        "cn_count": len(CN_STYLE_IDS)})
        elif path == "/api/config":
            self._json(load_config())
        elif path == "/api/health":
            h = {"nvae": nvai_alive(), "strata": strata_alive(),
                 "watchdog": bool(load_config().get("watchdog_enabled", True))}
            self._json(h)
        elif path == "/api/models":
            try:
                cfg = load_config()
                models = fetch_nvai_models(force=bool(q.get("refresh")))
                self._json({
                    "models": models,
                    "default_model": cfg.get("default_model", ""),
                    "count": len(models),
                    "cached_at": MODEL_CACHE["at"],
                })
            except Exception as e:
                self._json({"error": f"无法从 NVAI 获取模型列表：{e}", "models": []}, 502)
        elif path == "/api/job":
            self._json(JOBS.get(q.get("id", [None])[0], {"status": "unknown"}))
        elif path == "/api/jobs/recent":
            # 最近成功结果（供刷新/重启页面后恢复预览）——扫描磁盘，不依赖内存
            limit = int(q.get("limit", [1])[0] or 1)
            # 先取内存中已知的结果
            done = [(j.get("created", j.get("updated", 0)), j["files"])
                    for j in JOBS.values()
                    if j.get("status") == "done" and j.get("files")]
            done.sort(reverse=True)
            jobs = [{"id": f"mem{i}", "files": files, "created": ts}
                    for i, (ts, files) in enumerate(done[:limit])]
            # 内存不足时从 output 扫描：文件名前缀 <timestamp>_<id>_... 同一次任务的
            # 多张图共享相同时间戳前缀，按前缀分组。
            if len(jobs) < limit and OUTPUT.exists():
                groups: dict[str, list[str]] = {}
                for p in OUTPUT.glob("*.png"):
                    name = p.name
                    if name.startswith("upload_"):
                        continue
                    ts = name.split("_", 1)[0] if "_" in name else "0"
                    groups.setdefault(ts, []).append(str(p))
                extra = sorted(
                    [(ts, fl) for ts, fl in groups.items() if ts.isdigit()],
                    key=lambda x: int(x[0]), reverse=True,
                )
                have = {f for j in jobs for f in j["files"]}
                for ts, fl in extra:
                    fl = sorted(fl)
                    if set(fl) & have:
                        continue
                    jobs.append({"id": f"disk{ts}", "files": fl, "created": int(ts)})
                    if len(jobs) >= limit:
                        break
            self._json({"jobs": jobs[:limit]})
        elif path == "/api/prompt":
            self._json(PROMPT_JOBS.get(q.get("id", [None])[0], {"status": "unknown"}))
        elif path == "/api/analyze":
            self._json(ANALYZE_JOBS.get(q.get("id", [None])[0], {"status": "unknown"}))
        elif path == "/api/workflow":
            self._json(workflow_snapshot())
        elif path == "/api/canvas":
            # 无限画布场景（nodes + viewport）：服务端 canvas.json 为主，前端 localStorage 兜底
            try:
                if CANVAS_PATH.exists():
                    self._json(json.loads(CANVAS_PATH.read_text(encoding="utf-8")))
                else:
                    self._json({"v": 1, "viewport": None, "nodes": []})
            except Exception as e:
                self._json({"error": str(e), "nodes": []}, 500)
        elif path == "/api/assets":
            # 素材库：output 下全部图片（上传垫图 + 生成结果），按时间倒序
            try:
                items = []
                if OUTPUT.exists():
                    for p in OUTPUT.iterdir():
                        if p.suffix.lower() not in (".png", ".jpg", ".jpeg", ".webp"):
                            continue
                        st = p.stat()
                        items.append({
                            "name": p.name, "path": str(p),
                            "kind": "upload" if p.name.startswith("upload_") else "result",
                            "size": st.st_size, "mtime": int(st.st_mtime),
                        })
                items.sort(key=lambda x: x["mtime"], reverse=True)
                for it in items:
                    it["when"] = time.strftime("%m-%d %H:%M", time.localtime(it["mtime"]))
                self._json({"assets": items[:400]})
            except Exception as e:
                self._json({"error": str(e), "assets": []}, 500)
        elif path == "/api/resources":
            self._json(collect_resources(force=bool(q.get("force"))))
        elif path == "/api/service":
            self._json(SERVICE_ACTIONS.get(q.get("id", [None])[0], {"status": "unknown"}))
        elif path.startswith("/output/"):
            self._file(OUTPUT / Path(path).name)
        else:
            self._json({"error": "not found"}, 404)

    def do_POST(self) -> None:
        u = urlparse(self.path)
        path = u.path
        length = int(self.headers.get("Content-Length", 0))
        raw = self.rfile.read(length) if length else b""

        # 多媒体无限画布：/api/media 前缀转交独立模块（异常隔离）
        if path.startswith("/api/media"):
            try:
                import sys as _sys
                import media_api as _media
                _media.handle_media(self, u, raw=raw, is_post=True, server=_sys.modules[__name__])
            except Exception as _e:
                try:
                    self._json({"error": "media module error: %s" % _e}, 500)
                except Exception:
                    pass
            return

        if path.startswith("/api/setup"):
            try:
                import setup_wizard as _setup
                _setup.handle_setup(self, u, raw=raw, is_post=True, server=sys.modules[__name__])
            except Exception as _e:
                try:
                    self._json({"error": "setup module error: %s" % _e}, 500)
                except Exception:
                    pass
            return

        if path == "/api/config":
            try:
                cfg = json.loads(raw.decode("utf-8"))
                save_config(cfg)
                self._json({"ok": True})
            except Exception as e:
                self._json({"error": str(e)}, 400)
            return

        if path == "/api/canvas":
            # 保存画布场景：只接受 v/nodes/viewport 三个键，节点数封顶防失控
            try:
                data = json.loads(raw.decode("utf-8"))
                if not isinstance(data.get("nodes"), list):
                    raise ValueError("nodes must be a list")
                if len(data["nodes"]) > 2000:
                    raise ValueError("too many nodes (>2000)")
                slim = {
                    "v": data.get("v", 1),
                    "saved": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "viewport": data.get("viewport"),
                    "nodes": data["nodes"],
                }
                CANVAS_PATH.write_text(
                    json.dumps(slim, ensure_ascii=False), encoding="utf-8")
                self._json({"ok": True, "count": len(slim["nodes"])})
            except Exception as e:
                self._json({"error": str(e)}, 400)
            return

        if path == "/api/upload":
            try:
                ctype = self.headers.get("Content-Type", "")
                data, name = parse_upload(raw, ctype)
                ext = sniff_ext(data, name)
                if len(data) < 100:
                    raise ValueError("图片数据过小，上传可能被破坏")
                p = OUTPUT / f"upload_{uuid.uuid4().hex[:12]}{ext}"
                p.write_bytes(data)
                self._json({"path": str(p), "name": name,
                            "bytes": len(data), "ext": ext,
                            "magic": data[:8].hex()})
            except Exception as e:
                self._json({"error": str(e)}, 400)
            return

        if path == "/api/local-compose":
            # 局部微调：把重绘贴片羽化贴回原图区域，纯本地 Pillow 运算，不占 GPU。
            try:
                body = json.loads(raw.decode("utf-8"))
                base_path = str(body.get("base") or "")
                patch_path = str(body.get("patch") or "")
                rect = body.get("rect") or {}
                feather = body.get("feather", 0.12)
                if not base_path or not patch_path or not Path(base_path).exists() or not Path(patch_path).exists():
                    raise ValueError("原图或贴片路径不存在")
                dst = local_compose(base_path, patch_path, rect, feather)
                self._json({"path": str(dst), "name": dst.name,
                            "src": "/output/" + dst.name, "bytes": dst.stat().st_size})
            except Exception as e:
                self._json({"error": str(e)}, 400)
            return

        if path == "/api/prompt":
            try:
                body = json.loads(raw.decode("utf-8"))
                cfg = load_config()
                styles = {s["number"]: s for s in load_styles()}
                snum = (body.get("style") or "").strip()
                style = styles.get(snum) if snum else None
                if snum and not style:
                    raise ValueError(f"未知画风编号: {snum}")
                pid = uuid.uuid4().hex[:12]
                PROMPT_JOBS[pid] = {"status": "running", "updated": time.time(),
                                    "prompt": "", "source": ""}
                threading.Thread(target=run_prompt_job,
                                 args=(pid, cfg, style, body), daemon=True).start()
                self._json({"prompt_job_id": pid})
            except Exception as e:
                self._json({"error": str(e)}, 400)
            return

        if path == "/api/analyze":
            try:
                body = json.loads(raw.decode("utf-8"))
                cfg = load_config()
                aid = uuid.uuid4().hex[:12]
                ANALYZE_JOBS[aid] = {"status": "running", "updated": time.time(),
                                     "mode": body.get("mode", "analyze")}
                threading.Thread(target=run_analyze_job,
                                 args=(aid, cfg, body), daemon=True).start()
                self._json({"analyze_job_id": aid})
            except Exception as e:
                self._json({"error": str(e)}, 400)
            return

        if path == "/api/generate":
            try:
                body = json.loads(raw.decode("utf-8"))
                cfg = load_config()
                ratio = body.get("ratio", cfg["default_ratio"])
                ref_mode = body.get("ref_mode", "compose")
                # Prompt 与垫图模式强绑定：构图参考写的 "based on the first image / spiral eyes"
                # 拿到线稿保形里会让 Qwen 凭空画漩涡眼。检测到模式不匹配直接拦下。
                prompt_ref_mode = body.get("prompt_ref_mode")
                if prompt_ref_mode and prompt_ref_mode != ref_mode:
                    names = {"lineart": "线稿保形", "style": "风格重绘",
                             "compose": "构图参考", "outpaint": "扩图续画", "none": "不传图"}
                    self._json({"error": (
                        f"当前 Prompt 是按「{names.get(prompt_ref_mode, prompt_ref_mode)}」生成的，"
                        f"与本次垫图模式「{names.get(ref_mode, ref_mode)}」不匹配。"
                        "请重新点击「生成 Prompt」后再出图；若这是您手写的 Prompt，请直接编辑文本框即可解除锁定。"
                    )}, 400)
                    return
                # 即使前端 prompt 被 LLM 改写或手工编辑过，线稿保形也要以结构锁为最高优先级。
                body["prompt"] = enforce_structure_lock(body.get("prompt", ""), ref_mode)
                # 合成组（构图参考 + 风格锚点）：钉入 FLUX 3 编辑式「保人换风」指令。
                style_refs = [p for p in body.get("extra_refs", []) if p]
                if ref_mode == "compose" and style_refs:
                    body["prompt"] = enforce_compose_style_edit(body["prompt"], True)
                images = body.get("images", [])
                if ref_mode == "none":
                    images = []
                # 模型从 NVAI 实时清单中选择：用户指定优先，但必须匹配当前垫图模式的能力。
                models = fetch_nvai_models(force=bool(body.get("refresh_models")))
                chosen = pick_model(cfg, body.get("model", ""), ref_mode, models)
                model = chosen["id"]
                w, h = pick_size(chosen, ratio, body)
                steps = None
                if ref_mode == "lineart":
                    # 线稿已锁结构，25 步足够且更稳（50 步在共卡机器上曾卡住）
                    steps = min(25, int(chosen["steps"])) if chosen.get("steps") else 25
                jid = uuid.uuid4().hex[:12]
                snapshot = build_request_snapshot(
                    body, images, chosen, ratio, w, h, steps, cfg)
                JOBS[jid] = {"status": "queued", "stage": "queued", "progress": 0,
                             "updated": time.time(), "request_snapshot": snapshot}
                with STATE_LOCK:
                    if not WORKFLOW.get("active"):
                        ensure_workflow(bool(body.get("use_llm", True)))

                # 显存仲裁：NVAI 出图前释放 Strata（两者共用 16GB GPU）
                if strata_alive():
                    mark_step("vram", "running", "正在释放 Strata 显存…")
                    stop_strata_to_free_vram()
                    time.sleep(3)
                    mark_step("vram", "done", "显存已释放")
                else:
                    mark_step("vram", "skipped", "Strata 未运行，无需释放")

                payload = {
                    "prompt": body["prompt"],
                    "images": images,
                    # extra_refs（画布风格锚点等）只在「构图参考」下真正注入
                    # reference_asset_ids；其它模式上传了也用不上，直接不传。
                    "extra_refs": body.get("extra_refs", []) if ref_mode == "compose" else [],
                    "model": model, "width": w, "height": h,
                    "batch": int(body.get("batch", cfg["default_batch"])),
                    "negative": body.get("negative", cfg.get("negative", "")),
                    "ref_mode": ref_mode,
                    "denoise": safe_denoise(ref_mode, body.get("denoise", 0.72)),
                    "steps": steps,
                    # 原生扩图四边像素量（仅 outpaint 模式用）
                    "outpaint": body.get("outpaint") if ref_mode == "outpaint" else None,
                }
                threading.Thread(target=run_nvai_job, args=(jid, cfg, payload),
                                 daemon=True).start()
                self._json({"job_id": jid})
            except Exception as e:
                self._json({"error": str(e)}, 400)
            return

        if path == "/api/job/cancel":
            try:
                body = json.loads(raw.decode("utf-8"))
                j = JOBS.get(body.get("id", ""))
                if not j:
                    self._json({"error": "unknown job"}, 404)
                    return
                j["cancel"] = True
                cancel_remote_job(j)
                j["status"] = "cancelled"
                j["stage"] = "cancelled"
                mark_step("generate", "error", "用户取消")
                finish_workflow("用户取消")
                self._json({"ok": True})
            except Exception as e:
                self._json({"error": str(e)}, 400)
            return

        if path == "/api/prompt/cancel":
            try:
                body = json.loads(raw.decode("utf-8"))
                p = PROMPT_JOBS.get(body.get("id", ""))
                if not p:
                    self._json({"error": "unknown prompt job"}, 404)
                    return
                p["status"] = "cancelled"
                mark_step("prompt", "error", "用户取消")
                finish_workflow("用户取消")
                self._json({"ok": True})
            except Exception as e:
                self._json({"error": str(e)}, 400)
            return

        if path == "/api/process/kill":
            try:
                body = json.loads(raw.decode("utf-8"))
                ok, msg = kill_pid(int(body["pid"]), body.get("name", ""),
                                   bool(body.get("tree", False)))
                self._json({"ok": ok, "message": msg} if ok
                           else {"error": msg}, 200 if ok else 400)
            except Exception as e:
                self._json({"error": str(e)}, 400)
            return

        if path == "/api/service":
            try:
                body = json.loads(raw.decode("utf-8"))
                service = body.get("service", "")
                action = body.get("action", "")
                if service not in ("strata", "nvai", "reset") or \
                        (service != "reset" and action not in ("start", "stop", "restart")):
                    self._json({"error": "invalid service/action"}, 400)
                    return
                aid = uuid.uuid4().hex[:10]
                SERVICE_ACTIONS[aid] = {"status": "queued", "message": "排队中…",
                                        "service": service, "action": action}
                threading.Thread(target=run_service_action,
                                 args=(aid, service, action), daemon=True).start()
                self._json({"action_id": aid})
            except Exception as e:
                self._json({"error": str(e)}, 400)
            return

        self._json({"error": "not found"}, 404)


def main() -> None:
    cfg = load_config()
    if not cfg.get("strata_key"):
        key = discover_strata_key()
        if key:
            cfg["strata_key"] = key
            save_config(cfg)
            print("[init] Strata key discovered from local profile")

    def boot():
        ok, msg = start_nvai_if_needed()
        print(f"[init] NVAI: {ok} ({msg})")
        ok, msg = start_strata_if_needed()
        print(f"[init] Strata: {ok} ({msg})")

    # 先装关闭信号，保证 boot / watchdog 阶段收到信号也能干净退出
    lifecycle.install_handlers()
    threading.Thread(target=boot, daemon=True).start()
    threading.Thread(target=watchdog_loop, daemon=True).start()

    try:
        srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError as e:
        print(f"[启动失败] 端口 {PORT} 无法绑定：{e}")
        print("处理：关闭占用该端口的程序，或设环境变量 INK_WORKBENCH_PORT 换端口。")
        return

    srv.daemon_threads = True           # 请求线程随主进程退出，不阻塞关闭
    srv.allow_reuse_address = True      # 端口可立即复用，避开 TIME_WAIT
    lifecycle.attach_server(srv)
    lifecycle.register_cleanup("监听端口", lifecycle.close_server)

    print(f"画图无限画布 running at http://127.0.0.1:{PORT}")
    if os.environ.get("INK_NO_BROWSER") == "1":
        print("浏览器自动打开已禁用（INK_NO_BROWSER=1）。")
    else:
        print("浏览器将自动打开；关闭此窗口即停止服务。")
        threading.Thread(target=lambda: (time.sleep(1), subprocess.run(
            ["cmd", "/c", "start", "", f"http://127.0.0.1:{PORT}"],
            shell=False)), daemon=True).start()

    # 若 boot 阶段已收到关闭信号，不进入循环
    if lifecycle.requested():
        lifecycle.cleanup_all()
        return

    try:
        srv.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        lifecycle.request_shutdown("Ctrl+C")
    finally:
        # 主循环已退出：只置位事件（不再唤醒 server，避免 shutdown 等待）
        lifecycle.set_closed()
        done = lifecycle.cleanup_all()
        print("[shutdown] 已释放资源：" + ("、".join(done) if done else "无"), flush=True)


if __name__ == "__main__":
    main()
