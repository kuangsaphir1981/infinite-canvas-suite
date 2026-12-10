"""首启向导：内嵌网页 + 只读探测 + 安装方式引导 + 自动下载安装包（M2）。

M1：探测、缺口判定、官方链接/命令引导；全程只读。
M2：自动下载安装包通道。只下载到暂存目录，由用户逐项点击确认；
    绝不自动运行、不自动安装。模型下载仍全部委托 NVAI-open。
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from urllib.parse import parse_qs

import acceptance
import downloader
import env_probe

# 真实安装包清单：URL 已在 2026-12-10 用 Range: bytes=0-0 验证返回 206。
# SHA-256 来自各官方发布页 / SHA256SUMS.txt；校验失败绝不落盘为"成功"。
INSTALLERS = {
    "nvae": {
        "id": "nvae",
        "version": "1.9.1",
        "filename": "NVAI-open-Setup-1.9.1.exe",
        "url": "https://github.com/Mantux775/NVAI-open/releases/download/v1.9.1/"
               "NVAI-open-Setup-1.9.1.exe",
        "sha256": "c333e30fb71b586f1034c78eb61cb12d37fec2ffa2f9343ce628630b8a12a780",
        "size": 0,
        "note": "Windows 10/11 安装包，覆盖安装可保留设置、模型与 LoRA。未签名，"
                "Windows 提示时点「更多信息 → 仍要运行」。下载后需你亲自双击安装。",
        "release": "https://github.com/Mantux775/NVAI-open/releases/tag/v1.9.1",
    },
    "strata": {
        "id": "strata",
        "version": "0.2.29",
        "filename": "Strata-0.2.29-windows-x64-setup.exe",
        "url": "https://github.com/Niko1221/Strata/releases/download/v0.2.29/"
               "Strata-0.2.29-windows-x64-setup.exe",
        "sha256": "ee51b93df5ef0d445b1226ab2429ac0eabbe085385381bc356b684cd36c72d29",
        "size": 104398241,
        "note": "Strata 是可选组件，只为 prompt 扩写。下载后需你亲自双击安装。"
                "SHA-256 来自该版本官方 SHA256SUMS.txt。",
        "release": "https://github.com/Niko1221/Strata/releases/tag/v0.2.29",
    },
}

RUNTIME_OPTIONS = [
    {
        "id": "nvae", "name": "NVAI-open", "required": True,
        "why": "文生图、图生图、视频、音频、语音、修复、3D 全部由本机 8100 服务提供",
        "links": [
            {"label": "官方安装包（GitHub Releases）", "url": "https://github.com/Mantux775/NVAI-open/releases"},
            {"label": "源码安装文档", "url": "https://github.com/Mantux775/NVAI-open/blob/main/docs/INSTALL.md"},
        ],
        "commands": [
            "git clone https://github.com/Mantux775/NVAI-open.git",
            "cd NVAI-open",
            "powershell -ExecutionPolicy Bypass -File scripts\\install.ps1",
            "scripts\\start.ps1",
        ],
        "auto": {"available": True, "installer": "nvae"},
    },
    {
        "id": "strata", "name": "Strata", "required": False,
        "why": "只用于本地大模型扩写 prompt。未安装时可降级为模板 prompt，出图不受影响",
        "links": [
            {"label": "官方安装包（GitHub Releases）", "url": "https://github.com/Niko1221/Strata/releases/latest"},
            {"label": "安装说明", "url": "https://github.com/Niko1221/Strata#install"},
        ],
        "commands": [
            "irm -TimeoutSec 120 https://github.com/Niko1221/Strata/releases/latest/download/install.ps1 | iex",
            "strata launch",
        ],
        "auto": {"available": True, "installer": "strata"},
    },
    {
        "id": "hf", "name": "Hugging Face token", "required": False,
        "why": "FLUX 3、LTX-2.5 等模型需要先接受许可并在 NVAI 的 Models 中填入只读 token",
        "links": [
            {"label": "NVAI 的 Hugging Face 说明", "url": "https://github.com/Mantux775/NVAI-open/blob/main/docs/HUGGINGFACE.md"},
        ],
        "commands": [],
        "auto": {"available": False,
                 "note": "token 只保存在 NVAI 侧，本程序不收集、不落盘、不代填"},
    },
    {
        "id": "mesh", "name": "3D worker", "required": False,
        "why": "图生 3D 需要 TripoSG 或 TRELLIS.2 组件；仅 TripoSG 随完整安装包提供",
        "links": [
            {"label": "NVAI 源码安装说明", "url": "https://github.com/Mantux775/NVAI-open/blob/main/docs/INSTALL.md#optional-3d-workers"},
        ],
        "commands": ["scripts\\setup_triposg.ps1", "scripts\\setup_trellis2.ps1"],
        "auto": {"available": False,
                 "note": "这是可选脚本不是独立安装包，请按官方命令手动执行；本程序不代跑脚本"},
    },
]

MODEL_POLICY = {
    "owner": "全部模型下载委托 NVAI-open",
    "reason": "NVAI 掌握模型目录、许可证确认、text encoder/VAE 依赖与取消续传语义；本程序不直连 Hugging Face 下载模型",
    "steps": [
        "打开 NVAI-open 网页（默认 http://127.0.0.1:8100）",
        "进入 Models / 模型页，勾选本页列出的缺失模型",
        "下载可随时取消，NVAI 会保留已下载分片并从断点继续",
        "下载完成后在本页重新探测，确认状态变为就绪",
    ],
    "entry": "http://127.0.0.1:8100/",
}


def _body(raw: bytes) -> dict:
    try:
        return json.loads(raw.decode("utf-8")) if raw else {}
    except Exception:
        return {}


def _reveal(path: str) -> dict:
    """只打开安装包所在文件夹，不运行任何程序。"""
    p = Path(path)
    if not p.exists():
        return {"ok": False, "error": "文件不存在"}
    try:
        if os.name == "nt":
            subprocess.Popen(["explorer", "/select,", str(p)])
        elif sys.platform == "darwin":
            subprocess.Popen(["open", "-R", str(p)])
        else:
            subprocess.Popen(["xdg-open", str(p.parent)])
        return {"ok": True}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def handle_setup(handler, u, is_post: bool = False, server=None, raw: bytes = b"") -> None:
    """与 media_api.handle_media 同样的挂载方式：异常由 server.py 兜住。"""
    path = u.path
    q = parse_qs(u.query)

    if is_post:
        if path == "/api/setup/download/start":
            data = _body(raw)
            spec = INSTALLERS.get(str(data.get("id") or ""))
            if not spec:
                handler._json({"ok": False, "error": "未知安装包 id"}, 404)
                return
            handler._json(downloader.MANAGER.start(spec))
            return
        if path == "/api/setup/download/stop":
            handler._json(downloader.MANAGER.stop(str(_body(raw).get("id") or "")))
            return
        if path == "/api/setup/download/forget":
            handler._json(downloader.MANAGER.forget(str(_body(raw).get("id") or "")))
            return
        if path == "/api/setup/download/reveal":
            handler._json(_reveal(str(_body(raw).get("path") or "")))
            return
        # M4：验收放行（生成小图 + 就绪标记）
        if path == "/api/setup/accept/start":
            handler._json(acceptance.start(server, force=bool(_body(raw).get("force"))))
            return
        if path == "/api/setup/accept/reset":
            handler._json(acceptance.reset(server))
            return
        handler._json({"error": "not found"}, 404)
        return

    static = (Path(server.BUNDLE) / "static_setup") if server else (Path(__file__).resolve().parent / "static_setup")
    if path in ("/setup", "/setup/"):
        handler._file(static / "index.html", "text/html")
        return
    if path in ("/setup/app.js", "/setup/style.css"):
        handler._file(static / Path(path).name)
        return
    if path == "/api/setup/probe":
        cfg = server.load_config() if server and hasattr(server, "load_config") else None
        deep = str(q.get("deep", ["0"])[0]).lower() in ("1", "true", "yes")
        handler._json(env_probe.build_report(config=cfg, deep=deep))
        return
    if path == "/api/setup/options":
        handler._json({
            "runtime_options": RUNTIME_OPTIONS,
            "model_policy": MODEL_POLICY,
            "installers": INSTALLERS,
            "download_dir": str(downloader.MANAGER.base_dir),
        })
        return
    if path == "/api/setup/download/status":
        job_id = q.get("id", [None])[0]
        handler._json({"jobs": downloader.MANAGER.status(job_id),
                       "download_dir": str(downloader.MANAGER.base_dir)})
        return
    if path == "/api/setup/accept/status":
        handler._json(acceptance.status(server))
        return
    if path == "/api/setup/state":
        handler._json(acceptance.read_state(server))
        return
    handler._json({"error": "not found"}, 404)
