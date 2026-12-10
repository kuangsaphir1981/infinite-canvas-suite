"""多媒体无限画布 - 通用媒体任务层

与「画图无限画布」同进程共存：server.py 只需在 do_GET/do_POST 顶部，把
/media 与 /api/media 前缀的请求转交给本模块，老画图链路完全不受影响。

设计要点：
- 一套通用 MediaJob（提交 -> job_id -> 轮询 -> 产物落盘），承载视频/音频/语音/修复/3D
- 能力注册表 CAPABILITIES：加能力只改表，不改 UI
- 数据隔离：media-canvas.json 独立；多媒体上传产物加 m_ 前缀
- 失败隔离：任何异常由 server.py 的 _media() 兜住，绝不影响老路由
"""
from __future__ import annotations

import json
import mimetypes
import subprocess
import threading
import time
import uuid
import urllib.request
import urllib.error
import lifecycle
from pathlib import Path
from urllib.parse import parse_qs


# 视频能力通用参数表单：前端按此动态渲染，留空则不下发（由 NVAI 用默认值）
_VIDEO_FORM = [
    {"key": "width", "label": "宽 (256-1920)", "type": "number", "min": 256, "max": 1920, "placeholder": "默认 832"},
    {"key": "height", "label": "高 (256-1920)", "type": "number", "min": 256, "max": 1920, "placeholder": "默认 480"},
    {"key": "frames", "label": "帧数 (9-481)", "type": "number", "min": 9, "max": 481, "placeholder": "默认 49"},
    {"key": "fps", "label": "帧率 (1-60)", "type": "number", "min": 1, "max": 60, "placeholder": "默认 16"},
    {"key": "quality", "label": "质量", "type": "select",
     "options": [{"value": "standard", "label": "标准"}, {"value": "full", "label": "完整"}, {"value": "dfr", "label": "DFR"}]},
    {"key": "motion_speed", "label": "运动速度 (≤1.0)", "type": "number", "max": 1.0, "placeholder": "默认 1.0"},
    {"key": "audio_prompt", "label": "音效描述", "type": "text", "placeholder": "可选"},
]

# 语音合成参数表单（对齐 GenerateSpeechRequest）
_SPEECH_LANGS = [{"value": x, "label": x} for x in
                 ("auto", "de", "en", "fr", "es", "it", "pt", "ru", "zh", "ja", "ko")]
_SPEECH_FORM = [
    {"key": "voice", "label": "音色", "type": "text", "placeholder": "留空用默认"},
    {"key": "language", "label": "语言", "type": "select", "options": _SPEECH_LANGS},
    {"key": "voice_text", "label": "声音参考文本", "type": "text", "wide": True, "placeholder": "可选，声音克隆用"},
    {"key": "model_id", "label": "模型", "type": "text", "placeholder": "留空用默认"},
    {"key": "seed", "label": "随机种子", "type": "number", "placeholder": "可选"},
]

# 文生音乐/音效参数表单（对齐 GenerateAudioRequest）
_AUDIO_SIGS = [{"value": x, "label": x + "/4"} for x in ("2", "3", "4", "6")]
_AUDIO_KEYS = [{"value": "%s %s" % (n, m), "label": "%s %s" % (n, m)}
               for n in ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
               for m in ("major", "minor")]
_AUDIO_FORM = [
    {"key": "seconds", "label": "时长(≤300s)", "type": "number", "max": 300, "placeholder": "默认 10"},
    {"key": "bpm", "label": "BPM (40-240)", "type": "number", "min": 40, "max": 240, "placeholder": "可选"},
    {"key": "time_signature", "label": "拍号", "type": "select", "options": _AUDIO_SIGS},
    {"key": "key_scale", "label": "调式", "type": "select", "options": [{"value": "", "label": "默认"}] + _AUDIO_KEYS},
    {"key": "steps", "label": "步数 (1-200)", "type": "number", "min": 1, "max": 200, "placeholder": "可选"},
    {"key": "cfg", "label": "CFG (0-30)", "type": "number", "min": 0, "max": 30, "placeholder": "可选"},
    {"key": "language", "label": "语言", "type": "text", "placeholder": "默认 en"},
    {"key": "lyrics", "label": "歌词", "type": "text", "wide": True, "placeholder": "可选"},
    {"key": "negative_prompt", "label": "负面描述", "type": "text", "wide": True, "placeholder": "可选"},
    {"key": "model_id", "label": "模型", "type": "text", "placeholder": "留空用默认"},
    {"key": "seed", "label": "随机种子", "type": "number", "placeholder": "可选"},
]

# payload 白名单：只下发 NVAI schema 真实存在的字段，避免 422
_SPEECH_FIELDS = ("voice", "voice_text", "language", "model_id", "seed")
_AUDIO_FIELDS = ("negative_prompt", "lyrics", "model_id", "seconds", "steps",
                 "cfg", "seed", "bpm", "time_signature", "key_scale", "language")


def _nvai_error(d) -> str:
    """把 NVAI 的 422 detail 校验错误转成可读文案，不再笼统报「未返回 job id」。"""
    if not isinstance(d, dict):
        return "提交失败：NVAI 响应异常"
    if d.get("error"):
        return str(d["error"])
    detail = d.get("detail")
    if isinstance(detail, list) and detail:
        parts = []
        for it in detail[:3]:
            if isinstance(it, dict):
                loc = ".".join(str(x) for x in (it.get("loc") or []) if x != "body")
                parts.append(("%s: " % loc if loc else "") + str(it.get("msg") or it.get("type") or "校验失败"))
        return "提交失败：" + "；".join(parts)
    if isinstance(detail, str):
        return "提交失败：" + detail
    return "提交失败：NVAI 未返回 job id"

# 能力注册表：id -> 前端按钮；endpoint 为 NVAI 相对路径；kind 决定结果节点类型
CAPABILITIES = [
    {"id": "image", "name": "文生图", "kind": "image", "endpoint": "/api/generate/image", "timeout": 300},
    {"id": "img2img", "name": "图生图", "kind": "image", "endpoint": "/api/generate/image", "timeout": 300, "needs_input": True},
    {"id": "restore", "name": "老图修复", "kind": "image", "endpoint": "/api/image/restore", "timeout": 300, "needs_input": True},
    {"id": "facefix", "name": "换脸修复", "kind": "image", "endpoint": "/api/generate/face-fix", "timeout": 300, "needs_input": True},
    {"id": "textrestore", "name": "产品文字修复", "kind": "image", "endpoint": "/api/generate/text-restore", "timeout": 300, "needs_input": True},
    {"id": "video", "name": "文生视频", "kind": "video", "endpoint": "/api/generate/video", "timeout": 1200, "form": _VIDEO_FORM},
    {"id": "img2video", "name": "图生视频", "kind": "video", "endpoint": "/api/generate/video", "timeout": 1200, "needs_input": True, "end_image": True, "form": _VIDEO_FORM},
    {"id": "upscale_video", "name": "视频放大", "kind": "video", "endpoint": "/api/video/upscale", "timeout": 1200, "needs_input": True, "accept": "video",
     "form": [{"key": "detail", "label": "放大倍率", "type": "number", "placeholder": "默认 1.0"}]},
    {"id": "speech", "name": "语音合成", "kind": "audio", "endpoint": "/api/generate/speech", "timeout": 600,
     "shared": True, "accept": "audio", "form": _SPEECH_FORM},
    {"id": "audio", "name": "文生音乐/音效", "kind": "audio", "endpoint": "/api/generate/audio", "timeout": 600,
     "shared": True, "form": _AUDIO_FORM},
    {"id": "mesh", "name": "图生 3D", "kind": "mesh", "endpoint": "/api/generate/3d", "timeout": 1200, "needs_input": True},
]
_CAP = {c["id"]: c for c in CAPABILITIES}

MJOBS: dict[str, dict] = {}
_LOCK = threading.Lock()


# ---------------------------------------------------------------- 路径与配置

def _media_static(server) -> Path:
    return Path(server.BUNDLE) / "static_media"


def _media_canvas_path(server) -> Path:
    return Path(server.ROOT) / "media-canvas.json"


def _nvai_base(server) -> str:
    try:
        cfg = server.load_config()
        base = cfg.get("nvae_base") or server.NVAI_BASE
    except Exception:
        base = getattr(server, "NVAI_BASE", "http://127.0.0.1:8100")
    return str(base).rstrip("/")


# ---------------------------------------------------------------- HTTP 辅助

def _open(url_or_req, timeout: float = 30):
    """本机 NVAI 必须绕过系统代理，否则部分环境会返回 502（与 server.http_json 保持一致）。"""
    from urllib.parse import urlparse as _up
    u = url_or_req.full_url if hasattr(url_or_req, "full_url") else str(url_or_req)
    host = (_up(u).hostname or "")
    opener = (urllib.request.build_opener(urllib.request.ProxyHandler({}))
              if host in ("127.0.0.1", "localhost", "::1") else urllib.request.build_opener())
    return opener.open(url_or_req, timeout=timeout)


def _http_json(url: str, method: str = "GET", body=None, timeout: float = 30):
    data = None
    headers = {}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with _open(req, timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            return json.loads(e.read().decode("utf-8"))
        except Exception:
            raise RuntimeError("HTTP %s" % e.code)


def _nvai_upload_asset(base: str, file_path: str):
    """把本地文件上传到 NVAI，返回 asset_id（不同版本字段名不同，做兜底）。"""
    p = Path(file_path)
    if not p.exists():
        return None
    boundary = "----mediaboundary" + uuid.uuid4().hex
    ctype = mimetypes.guess_type(p.name)[0] or "application/octet-stream"
    body = b""
    body += ("--%s\r\n" % boundary).encode()
    body += ("Content-Disposition: form-data; name=\"file\"; filename=\"%s\"\r\n" % p.name).encode("utf-8")
    body += ("Content-Type: %s\r\n\r\n" % ctype).encode()
    body += p.read_bytes() + b"\r\n"
    body += ("--%s--\r\n" % boundary).encode()
    req = urllib.request.Request(
        base + "/api/upload", data=body, method="POST",
        headers={"Content-Type": "multipart/form-data; boundary=%s" % boundary})
    with _open(req, timeout=180) as r:
        d = json.loads(r.read().decode("utf-8"))
    return d.get("asset_id") or d.get("assetId") or d.get("id")


def _download(server, base: str, u: str) -> str:
    """把结果地址抓到 output/（m_ 前缀）；支持 http、/files/、绝对/相对本地路径。"""
    if u.startswith("http") or u.startswith("/"):
        url = u if u.startswith("http") else base + u
        with _open(url, timeout=180) as r:
            data = r.read()
            ct = r.headers.get("Content-Type") or ""
        ext = mimetypes.guess_extension((ct or "").split(";")[0]) or Path(u).suffix or ".bin"
    else:
        src = Path(u)
        if not src.exists():
            raise RuntimeError("结果文件不存在：%s" % u)
        data = src.read_bytes()
        ext = src.suffix or ".bin"
    if ext == ".jpe":
        ext = ".jpg"
    dst = Path(server.OUTPUT) / ("m_" + uuid.uuid4().hex[:12] + ext)
    dst.write_bytes(data)
    return str(dst)


def _collect_outputs(server, base: str, st: dict) -> list:
    cand, seen = [], set()

    def add(v):
        if isinstance(v, str) and v and v not in seen:
            seen.add(v)
            cand.append(v)
        elif isinstance(v, dict):
            for k in ("url", "path", "file", "file_path", "src", "name"):
                if isinstance(v.get(k), str) and v[k]:
                    add(v[k])

    # NVAI 完成后常只给 asset_ids：先换取真实 url（与画图链路一致），再统一下载
    for aid in st.get("asset_ids") or []:
        try:
            a = _http_json(base + "/api/assets/" + str(aid), timeout=20)
            u = a.get("url") or a.get("thumb_url") or a.get("path")
            if u:
                add(u)
        except Exception:
            continue

    for key in ("files", "outputs", "assets", "results", "result", "videos", "audios", "images"):
        v = st.get(key)
        if isinstance(v, list):
            for it in v:
                add(it)
        elif v is not None:
            add(v)

    files = []
    for u in cand:
        try:
            files.append(_download(server, base, u))
        except Exception:
            files.append(u)  # 回退：保留原地址，前端走代理显示
    return files


# ---------------------------------------------------------------- 任务引擎

def _run_job(server, jid: str, cap: dict, payload: dict) -> None:
    j = MJOBS.get(jid)
    if not j:
        return
    base = _nvai_base(server)
    try:
        j["status"] = "running"
        j["stage"] = "submit"
        d = _http_json(base + cap["endpoint"], "POST", payload, timeout=180)
        rid = d.get("job_id") or d.get("id") or d.get("task_id")
        if not rid:
            raise RuntimeError(_nvai_error(d))
        j["remote_job"] = str(rid)
        j["stage"] = "generate"
        deadline = time.time() + float(cap.get("timeout", 900))
        while time.time() < deadline:
            if lifecycle.requested():
                j["status"] = "cancelled"
                j["error"] = "服务关闭，任务已中止"
                j["stage"] = "cancelled"
                return
            st = _http_json(base + "/api/jobs/" + str(rid), timeout=20)
            status = str(st.get("status", "")).lower()
            if st.get("progress") is not None:
                j["progress"] = st.get("progress")
            if status in ("done", "completed", "succeeded", "success", "finished"):
                j["files"] = _collect_outputs(server, base, st)
                j["status"] = "done"
                j["stage"] = "done"
                return
            if status in ("failed", "error", "cancelled", "canceled", "cancel"):
                raise RuntimeError(st.get("error") or ("任务" + status))
            if lifecycle.wait(2):
                j["status"] = "cancelled"
                j["error"] = "服务关闭，任务已中止"
                j["stage"] = "cancelled"
                return
        raise RuntimeError("任务超时")
    except Exception as e:
        j["status"] = "error"
        j["error"] = str(e)
        j["stage"] = "error"


# ---------------------------------------------------------------- 路由处理

def handle_media(h, u, raw=None, is_post: bool = False, server=None) -> None:
    path = u.path
    q = parse_qs(u.query)

    if not is_post:
        # 静态页与资源
        if path in ("/media", "/media/", "/media/index.html"):
            return h._file(_media_static(server) / "index.html", "text/html; charset=utf-8")
        if path.startswith("/media/"):
            base = _media_static(server).resolve()
            fp = (base / path[len("/media/"):]).resolve()
            if base in fp.parents and fp.exists():
                return h._file(fp)
            return h._json({"error": "not found"}, 404)
        # API GET
        if path == "/api/media/status":
            return h._json(_status(server))
        if path == "/api/media/capabilities":
            return h._json({"capabilities": CAPABILITIES})
        if path == "/api/media/canvas":
            return _get_canvas(h, server)
        if path == "/api/media/job":
            jid = (q.get("id") or [None])[0]
            return h._json(MJOBS.get(jid, {"status": "unknown"}) if jid else {"status": "unknown"})
        if path == "/api/media/proxy":
            return _proxy(h, server, (q.get("url") or [""])[0])
        if path == "/api/media/frame":
            return _frame(h, server, q)
        if path == "/api/media/assets":
            return _assets(h, server)
        return h._json({"error": "not found"}, 404)

    # POST
    if path == "/api/media/canvas":
        return _save_canvas(h, raw, server)
    if path == "/api/media/upload":
        return _upload(h, raw, server)
    if path == "/api/media/submit":
        return _submit(h, raw, server)
    return h._json({"error": "not found"}, 404)


def _status(server) -> dict:
    base = _nvai_base(server)
    nv = False
    try:
        nv = bool(server.nvai_alive())
    except Exception:
        try:
            _http_json(base + "/api/health", timeout=4)
            nv = True
        except Exception:
            nv = False
    return {"nvai": nv, "nvai_base": base, "jobs": len(MJOBS),
            "canvas_file": str(_media_canvas_path(server))}


def _get_canvas(h, server) -> None:
    p = _media_canvas_path(server)
    try:
        if p.exists():
            return h._json(json.loads(p.read_text(encoding="utf-8")))
        return h._json({"v": 1, "viewport": None, "nodes": []})
    except Exception as e:
        return h._json({"error": str(e), "nodes": []}, 500)


def _save_canvas(h, raw, server) -> None:
    try:
        data = json.loads(raw.decode("utf-8")) if raw else {}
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
        _media_canvas_path(server).write_text(json.dumps(slim, ensure_ascii=False), encoding="utf-8")
        return h._json({"ok": True, "count": len(slim["nodes"])})
    except Exception as e:
        return h._json({"error": str(e)}, 400)


def _upload(h, raw, server) -> None:
    try:
        ctype = h.headers.get("Content-Type", "")
        data, name = server.parse_upload(raw, ctype)
        ext = server.sniff_ext(data, name)
        if len(data) < 100:
            raise ValueError("图片数据过小，上传可能被破坏")
        dst = Path(server.OUTPUT) / ("m_" + uuid.uuid4().hex[:12] + ext)
        dst.write_bytes(data)
        return h._json({"path": str(dst), "name": name, "bytes": len(data), "ext": ext})
    except Exception as e:
        return h._json({"error": str(e)}, 400)


def _build_payload(cap_id: str, params: dict, asset_ids: list) -> dict:
    """按 NVAI 各接口真实字段适配请求体（各能力字段名不同，不能统一硬塞）。"""
    p = dict(params or {})
    prompt = (p.get("prompt") or "").strip()
    first = asset_ids[0] if asset_ids else None

    if cap_id == "image":
        body = {"prompt": prompt}
        for k in ("negative_prompt", "model_id", "width", "height", "steps", "cfg",
                  "seed", "batch_size", "sampler", "scheduler"):
            if k in p:
                body[k] = p[k]
        return body

    if cap_id == "img2img":
        if not first:
            raise ValueError("图生图需要一张参考图")
        body = {"prompt": prompt, "image_asset_id": first,
                "denoise": p.get("denoise", 0.72)}
        for k in ("negative_prompt", "model_id", "width", "height", "steps"):
            if k in p:
                body[k] = p[k]
        return body

    if cap_id == "restore":
        if not first:
            raise ValueError("老图修复需要一张输入图")
        return {"image_asset_id": first,
                "repair": p.get("repair", True),
                "repair_mode": p.get("repair_mode", "auto"),
                "colorize": p.get("colorize", False),
                "sharpen": p.get("sharpen", False),
                "scale": p.get("scale", 2.0),
                "notes": p.get("notes", "")}

    if cap_id == "facefix":
        if not first:
            raise ValueError("换脸修复需要一张输入图")
        body = {"asset_id": first, "face_index": int(p.get("face_index", 0))}
        if len(asset_ids) > 1:
            body["reference_asset_id"] = asset_ids[1]
        return body

    if cap_id == "textrestore":
        if len(asset_ids) < 2:
            raise ValueError("产品文字修复需要「原图 + 参考图」两张")
        return {"asset_id": first, "reference_asset_id": asset_ids[1],
                "replace": p.get("replace", "label"),
                "soften": p.get("soften", 1.0)}

    if cap_id in ("video", "img2video"):
        if cap_id == "img2video" and not first:
            raise ValueError("图生视频需要一张起始图")
        body = {"prompt": prompt}
        if first:
            body["image_asset_id"] = first
        if len(asset_ids) > 1:
            body["end_image_asset_id"] = asset_ids[1]
        for k in ("width", "height", "frames", "fps", "audio_prompt",
                  "audio_asset_id", "quality", "loop", "motion_speed"):
            if k in p:
                body[k] = p[k]
        return body

    if cap_id == "upscale_video":
        if not first:
            raise ValueError("视频放大需要一个视频输入")
        return {"asset_id": first, "detail": p.get("detail", 1.0)}

    if cap_id == "speech":
        text = p.get("text") or prompt
        if not text:
            raise ValueError("语音合成需要文本")
        body = {"text": text}
        # 上传的音频文件作为声音克隆参考（voice_asset_id）
        if first:
            body["voice_asset_id"] = first
        for k in _SPEECH_FIELDS:
            if k in p and p[k] not in (None, ""):
                body[k] = p[k]
        return body

    if cap_id == "audio":
        if not prompt:
            raise ValueError("音乐/音效需要描述")
        body = {"prompt": prompt}
        for k in _AUDIO_FIELDS:
            if k in p and p[k] not in (None, ""):
                body[k] = p[k]
        return body

    if cap_id == "mesh":
        if not first:
            raise ValueError("图生 3D 需要一张输入图")
        return {"image_asset_id": first}

    raise ValueError("不支持的能力：%s" % cap_id)


def _submit(h, raw, server) -> None:
    try:
        body = json.loads(raw.decode("utf-8")) if raw else {}
        cap = _CAP.get(body.get("capability") or "")
        if not cap:
            raise ValueError("未知能力：%s" % body.get("capability"))
        params = body.get("params") or {}
        inputs = body.get("inputs") or []
        base = _nvai_base(server)
        asset_ids = []
        for pth in inputs:
            aid = _nvai_upload_asset(base, pth)
            if aid:
                asset_ids.append(aid)
        payload = _build_payload(cap["id"], params, asset_ids)
        jid = uuid.uuid4().hex[:12]
        MJOBS[jid] = {"status": "queued", "stage": "queued", "progress": 0,
                      "capability": cap["id"], "kind": cap["kind"], "created": time.time()}
        threading.Thread(target=_run_job, args=(server, jid, cap, payload), daemon=True).start()
        return h._json({"job_id": jid})
    except Exception as e:
        return h._json({"error": str(e)}, 400)


def _proxy(h, server, u: str) -> None:
    if not u:
        return h._json({"error": "missing url"}, 400)
    base = _nvai_base(server)
    try:
        if u.startswith("http") or u.startswith("/"):
            url = u if u.startswith("http") else base + u
            with _open(url, timeout=180) as r:
                data = r.read()
                ct = r.headers.get("Content-Type") or "application/octet-stream"
            return h._send(200, data, ct)
        p = Path(u)
        if not p.exists():
            return h._json({"error": "not found"}, 404)
        ct = mimetypes.guess_type(str(p))[0] or "application/octet-stream"
        # 视频/音频走 Range 分块响应（可拖进度、不全量读入内存）；老 Handler 无该方法时退化为全量
        if hasattr(h, "_send_range"):
            return h._send_range(p, ct)
        return h._send(200, p.read_bytes(), ct)
    except Exception as e:
        return h._json({"error": str(e)}, 502)


def _ffmpeg_exe() -> str:
    """优先系统 ffmpeg，其次 imageio_ffmpeg 内置版本。"""
    import shutil
    exe = shutil.which("ffmpeg")
    if exe:
        return exe
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return ""


def _frame(h, server, q: dict) -> None:
    """本地 ffmpeg 抽帧成 PNG 落 output/（NVAI 无独立抽帧接口）。"""
    src = (q.get("path") or [""])[0]
    if not src:
        return h._json({"error": "缺少视频路径"}, 400)
    p = Path(src)
    if not p.exists():
        return h._json({"error": "视频文件不存在"}, 404)
    exe = _ffmpeg_exe()
    if not exe:
        return h._json({"error": "未找到 ffmpeg，无法抽帧"}, 500)
    try:
        t = max(0.0, float((q.get("t") or ["0"])[0]))
    except (ValueError, TypeError):
        t = 0.0
    dst = Path(server.OUTPUT) / ("m_frame_" + uuid.uuid4().hex[:12] + ".png")
    cmd = [exe, "-y", "-ss", str(t), "-i", str(p), "-frames:v", "1",
           "-vf", "scale='min(1280,iw)':-2", str(dst)]
    try:
        r = subprocess.run(cmd, capture_output=True, timeout=60)
    except Exception as e:
        return h._json({"error": "抽帧失败：" + str(e)}, 500)
    if r.returncode != 0 or not dst.exists():
        err = (r.stderr or b"").decode("utf-8", "ignore")[-300:]
        return h._json({"error": "抽帧失败：" + (err or "未知错误")}, 500)
    return h._json({"ok": True, "path": str(dst), "t": t, "bytes": dst.stat().st_size})


def _assets(h, server) -> None:
    exts = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".webm", ".mov",
            ".mp3", ".wav", ".m4a", ".ogg", ".flac", ".glb", ".gltf"}
    items = []
    try:
        out = Path(server.OUTPUT)
        if out.exists():
            for p in out.iterdir():
                if p.suffix.lower() in exts:
                    st = p.stat()
                    items.append({"name": p.name, "path": str(p),
                                  "size": st.st_size, "mtime": int(st.st_mtime)})
        items.sort(key=lambda x: x["mtime"], reverse=True)
        return h._json({"assets": items[:400]})
    except Exception as e:
        return h._json({"error": str(e), "assets": []}, 500)
