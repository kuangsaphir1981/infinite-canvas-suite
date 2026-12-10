"""首启向导用的只读环境探测。

原则：只看不碰。不下载、不安装、不改配置、不杀进程、不启动服务。
所有网络请求都走本机回环绕过系统代理，并设置短超时，NVAI 离线时也能秒级返回。
"""
from __future__ import annotations

import json
import os
import platform
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parent
HTTP_TIMEOUT = 2.5
PORT_TIMEOUT = 0.35

# 与 media_api.CAPABILITIES 的 id 一一对应；kinds 为 NVAI /api/models?kind= 的分类。
CAPABILITY_REQUIREMENTS = [
    {"id": "image", "name": "文生图", "kinds": ["image"], "models": []},
    {"id": "img2img", "name": "图生图", "kinds": ["image"], "models": []},
    {"id": "restore", "name": "老图修复", "kinds": ["upscale"], "models": ["seedvr2-7b-nvfp4"]},
    {"id": "facefix", "name": "换脸修复", "kinds": ["image"], "models": ["flux3-klein-nvfp4"]},
    {"id": "textrestore", "name": "产品文字修复", "kinds": [], "models": [],
     "note": "NVAI 1.x 新增，纯 CPU，不占显卡"},
    {"id": "video", "name": "文生视频", "kinds": ["video"], "models": ["ltx25-distilled-nvfp4"]},
    {"id": "img2video", "name": "图生视频", "kinds": ["video"], "models": ["ltx25-distilled-nvfp4"]},
    {"id": "upscale_video", "name": "视频放大", "kinds": ["video_upscale"], "models": ["relayvsr-x2-int8"]},
    {"id": "speech", "name": "语音合成", "kinds": ["speech"], "models": ["qwen3-tts-1.7b"]},
    {"id": "audio", "name": "文生音乐/音效", "kinds": ["audio"], "models": ["stable-audio-3-medium"]},
    {"id": "mesh", "name": "图生 3D", "kinds": ["3d"], "models": ["triposg"], "worker": "triposg"},
]


def _opener(url: str):
    """本机服务必须绕过系统代理，和 server.http_json / media_api._open 保持一致。"""
    host = (urlparse(url).hostname or "")
    if host in ("127.0.0.1", "localhost", "::1"):
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return urllib.request.build_opener()


def http_json(url: str, timeout: float = HTTP_TIMEOUT):
    """返回 (data, None) 或 (None, 错误文案)。只读 GET。"""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "canvas-setup-probe/1.0"})
        with _opener(url).open(req, timeout=timeout) as r:
            raw = r.read()
        if not raw:
            return None, None
        return json.loads(raw.decode("utf-8", "replace")), None
    except urllib.error.HTTPError as e:
        try:
            body = json.loads(e.read().decode("utf-8", "replace"))
            return None, "HTTP %s: %s" % (e.code, str(body.get("error") or body.get("detail") or "")[:120])
        except Exception:
            return None, "HTTP %s" % e.code
    except Exception as e:
        return None, str(e)


def port_open(port: int, host: str = "127.0.0.1", timeout: float = PORT_TIMEOUT) -> bool:
    try:
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True
    except Exception:
        return False


def base_port(base: str, default: int) -> int:
    try:
        return int(urlparse(base).port or default)
    except Exception:
        return default


def listening_pids() -> dict[int, list[str]]:
    """只读抓取 LISTENING 端口 -> PID 列表；拿不到就返回空表，不影响主流程。"""
    out: dict[int, list[str]] = {}
    try:
        if sys.platform.startswith("win"):
            r = subprocess.run(["netstat", "-ano", "-p", "TCP"],
                               capture_output=True, text=True, timeout=3,
                               encoding="utf-8", errors="replace")
            lines = r.stdout.splitlines()
            for line in lines:
                parts = line.split()
                if len(parts) < 5 or parts[0].upper() != "TCP" or parts[3].upper() != "LISTENING":
                    continue
                port = parts[1].rsplit(":", 1)[-1]
                if port.isdigit() and parts[4].isdigit():
                    out.setdefault(int(port), []).append(parts[4])
        else:
            r = subprocess.run(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN"],
                               capture_output=True, text=True, timeout=3)
            for line in r.stdout.splitlines()[1:]:
                parts = line.split()
                if len(parts) < 9:
                    continue
                port = parts[8].rsplit(":", 1)[-1]
                if port.isdigit():
                    out.setdefault(int(port), []).append(parts[1])
    except Exception:
        pass
    return out


def _path_item(path: str | Path) -> dict:
    p = Path(path)
    return {"path": str(p), "exists": p.exists()}


def nvae_paths() -> list[dict]:
    local = Path.home() / "AppData" / "Local"
    items = [
        local / "Programs" / "NV-AI",
        local / "NV-AI",
        local / "NV-AI" / "models",
        local / "Programs" / "NV-AI" / "nvai-start.cmd",
    ]
    start = os.environ.get("NVAI_START", "")
    if start:
        items.append(Path(start))
    return [_path_item(p) for p in items]


def strata_paths() -> list[dict]:
    local = Path.home() / "AppData" / "Local"
    items = [
        local / "Programs" / "Strata" / "control" / "strata.py",
        local / "Programs" / "Strata" / "control" / "python" / "python.exe",
        local / "Strata" / "launch",
    ]
    for key in ("STRATA_PY", "STRATA_CLI", "STRATA_PROFILE_DIR"):
        val = os.environ.get(key, "")
        if val:
            items.append(Path(val))
    return [_path_item(p) for p in items]


def _normalize_models(data, kind: str) -> list[dict]:
    if isinstance(data, dict):
        data = data.get("models") or data.get("items") or []
    if not isinstance(data, list):
        return []
    out = []
    for m in data:
        if not isinstance(m, dict):
            continue
        out.append({
            "id": str(m.get("id") or ""),
            "name": str(m.get("name") or m.get("id") or ""),
            "kind": str(m.get("kind") or kind),
            "installed": bool(m.get("installed")),
            "runnable": bool(m.get("runnable")),
            "size_gb": m.get("size_gb"),
            "vram_gb": m.get("vram_gb"),
            "license": str(m.get("license") or ""),
            "commercial_ok": m.get("commercial_ok"),
        })
    return [m for m in out if m["id"]]


def detect_nvae(base: str, deep: bool = False) -> dict:
    res: dict = {
        "base": base, "port": base_port(base, 8100), "port_open": False,
        "alive": False, "health": None, "version": None, "setup": None,
        "gpus": None, "engine": None, "folders": None, "checkpoints": None,
        "active_models": {}, "hf_token": False, "models_by_kind": {},
        "paths": nvae_paths(), "errors": [],
    }
    res["port_open"] = port_open(res["port"])
    if not res["port_open"]:
        res["errors"].append("端口未监听，NVAI-open 可能未启动")
        return res
    health, err = http_json(base.rstrip("/") + "/api/health")
    if err or not isinstance(health, dict):
        res["errors"].append("健康检查失败：" + (err or "响应不是 JSON"))
        return res
    res["health"] = {
        "comfy_running": bool(health.get("comfy_running")),
        "queue_depth": health.get("queue_depth"),
        "download_queue_depth": health.get("download_queue_depth"),
        "hardware": health.get("hardware"),
        "mesh_workers": health.get("mesh_workers") or {},
        "engine": health.get("engine"),
    }
    res["active_models"] = health.get("active_models") or {}
    res["hf_token"] = bool(health.get("hf_token"))
    res["alive"] = True

    for name, path, key in [
        ("version", "/api/version", "version"),
        ("gpus", "/api/gpus", "gpus"),
        ("engine", "/api/engine", "engine"),
        ("folders", "/api/settings/folders", "folders"),
    ]:
        data, e = http_json(base.rstrip("/") + path)
        if e:
            res["errors"].append("%s 读取失败：%s" % (name, e))
        else:
            res[key] = data
    if deep:
        # /api/setup 默认会跑硬件分析，可能超过 2 秒，只在深度检测时调用。
        data, e = http_json(base.rstrip("/") + "/api/setup", timeout=8)
        res["setup"] = data if not e else {"error": e}
        if e:
            res["errors"].append("setup 读取失败：" + e)
        data, e = http_json(base.rstrip("/") + "/api/models/checkpoints", timeout=8)
        res["checkpoints"] = data if not e else {"error": e}

    kinds = sorted({k for c in CAPABILITY_REQUIREMENTS for k in c["kinds"]})
    for kind in kinds:
        data, e = http_json(base.rstrip("/") + "/api/models?kind=" + kind, timeout=6)
        if e:
            res["errors"].append("模型分类 %s 读取失败：%s" % (kind, e))
            res["models_by_kind"][kind] = []
        else:
            res["models_by_kind"][kind] = _normalize_models(data, kind)
    return res


def detect_strata(base: str) -> dict:
    res: dict = {
        "base": base, "port": base_port(base, 8095), "port_open": False,
        "alive": False, "models": [], "paths": strata_paths(), "errors": [],
    }
    res["port_open"] = port_open(res["port"])
    if not res["port_open"]:
        res["errors"].append("端口未监听，Strata 可选组件未运行")
        return res
    data, err = http_json(base.rstrip("/") + "/v1/models")
    if err:
        res["errors"].append("模型列表读取失败：" + err)
        return res
    if isinstance(data, dict):
        data = data.get("data") or []
    if isinstance(data, list):
        res["models"] = [str(m.get("id")) for m in data if isinstance(m, dict) and m.get("id")]
    res["alive"] = True
    return res


def capability_matrix(nvae: dict, strata: dict, config: dict | None = None) -> dict:
    config = config or {}
    rows = []
    for cap in CAPABILITY_REQUIREMENTS:
        kinds = cap["kinds"]
        installed: list[dict] = []
        for kind in kinds:
            installed += [m for m in nvae.get("models_by_kind", {}).get(kind, [])
                          if m.get("installed") and m.get("runnable")]
        row = {"id": cap["id"], "name": cap["name"], "kinds": kinds,
               "suggested": cap["models"], "note": cap.get("note", ""),
               "installed": installed, "state": "ready", "reason": ""}
        if not nvae.get("alive"):
            row["state"] = "blocked"
            row["reason"] = "NVAI-open 未运行，全部媒体能力不可用"
        elif kinds and not installed:
            row["state"] = "missing_model"
            want = cap["models"][0] if cap["models"] else "/".join(kinds)
            row["reason"] = "缺少可用模型：%s" % want
        elif kinds:
            # 修复/放大类模型由 NVAI 按任务自行装载，health 不返回 active，故不要求激活。
            need_active = [k for k in kinds if k not in ("upscale", "video_upscale")]
            active = nvae.get("active_models") or {}
            if need_active and not any(active.get(k) for k in need_active):
                row["state"] = "need_activate"
                row["reason"] = "模型已安装但未设为当前使用"
        if row["state"] != "blocked" and cap.get("worker"):
            workers = (nvae.get("health") or {}).get("mesh_workers") or {}
            w = workers.get(cap["worker"])
            if not w or not w.get("ready"):
                row["state"] = "missing_model"
                row["reason"] = "3D worker %s 未就绪" % cap["worker"]
        if row["state"] == "ready" and cap["models"] and installed:
            ids = {m["id"] for m in installed}
            if not (set(cap["models"]) & ids):
                row["state"] = "degraded"
                row["reason"] = "可用但非推荐模型，建议 " + cap["models"][0]
        if row["state"] == "ready" and not strata.get("alive") and config.get("prompt_mode", "llm") == "llm":
            row["state"] = "degraded"
            row["reason"] = "Strata 未运行，prompt 将降级为模板"
        rows.append(row)

    summary = {s: sum(1 for r in rows if r["state"] == s)
               for s in ("ready", "degraded", "missing_model", "blocked")}
    return {"rows": rows, "summary": summary}


def _load_config(path: Path | None) -> dict:
    try:
        p = path or (ROOT / "config.json")
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return {}


def build_report(config: dict | None = None, deep: bool = False,
                 config_path: Path | None = None, pids: dict | None = None) -> dict:
    """生成一次完整探测报告。任何单项失败都被降级为错误文案，不抛异常。"""
    cfg = config if config is not None else _load_config(config_path)
    pids = pids if pids is not None else listening_pids()
    nvae_base = str(cfg.get("nvae_base") or "http://127.0.0.1:8100").rstrip("/")
    strata_base = str(cfg.get("strata_base") or "http://127.0.0.1:8095").rstrip("/")
    try:
        nvae = detect_nvae(nvae_base, deep=deep)
    except Exception as e:
        nvae = {"base": nvae_base, "alive": False, "errors": ["探测异常：%s" % e],
                "models_by_kind": {}, "active_models": {}, "paths": nvae_paths()}
    try:
        strata = detect_strata(strata_base)
    except Exception as e:
        strata = {"base": strata_base, "alive": False, "errors": ["探测异常：%s" % e],
                  "models": [], "paths": strata_paths()}
    matrix = capability_matrix(nvae, strata, cfg)

    issues = []
    if not nvae.get("alive"):
        issues.append("NVAI-open 未运行：所有媒体能力不可用")
    if not strata.get("alive") and cfg.get("prompt_mode", "llm") == "llm":
        issues.append("Strata 未运行（可选）：prompt 会降级为模板，不影响出图")
    if not nvae.get("hf_token") and nvae.get("alive"):
        issues.append("未配置 Hugging Face token：部分模型无法下载")
    for row in matrix["rows"]:
        if row["state"] == "missing_model":
            issues.append("%s：%s" % (row["name"], row["reason"]))
        elif row["state"] == "need_activate":
            issues.append("%s：模型已装但未激活" % row["name"])

    actions = []
    if not nvae.get("alive"):
        actions.append({"id": "nvae", "title": "安装并启动 NVAI-open", "kind": "runtime"})
    if not strata.get("alive"):
        actions.append({"id": "strata", "title": "安装 Strata（可选）或改用模板 prompt", "kind": "runtime"})
    if any(r["state"] == "missing_model" for r in matrix["rows"]):
        actions.append({"id": "models", "title": "在 NVAI 的模型页下载缺失模型", "kind": "model"})
    if any(r["state"] == "need_activate" for r in matrix["rows"]):
        actions.append({"id": "activate", "title": "在 NVAI 中设置当前使用的模型", "kind": "model"})

    return {
        "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "probe": {"python": sys.version.split()[0], "platform": platform.platform(),
                  "root": str(ROOT), "deep": bool(deep)},
        "self": {"port": base_port("http://127.0.0.1:%s" % os.environ.get("INK_WORKBENCH_PORT", "8765"), 8765),
                 "pids": pids.get(base_port("http://127.0.0.1:%s" % os.environ.get("INK_WORKBENCH_PORT", "8765"), 8765), [])},
        "pids": {str(k): v for k, v in pids.items() if k in (8095, 8100, 8765)},
        "nvae": nvae, "strata": strata, "capabilities": matrix,
        "issues": issues, "next_actions": actions,
    }
