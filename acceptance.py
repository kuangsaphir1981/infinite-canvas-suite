"""第 4 步验收放行：生成小图 + 写就绪标记（M4）。

设计：
    - 直接复用 media_api._run_job（提交 -> job_id -> 轮询 -> 产物落盘 -> 关闭中止），
      不重复实现 NVAI 任务链路；验收任务只是"capability=image 的一次小图生成"。
    - 生成成功后原子写 setup-state.json：记录小图路径、耗时、NVAI 地址与能力快照。
    - 标记只在本机，写入 .gitignore；用户可随时清除重测。
    - 关闭程序时 _run_job 会把任务置为 cancelled，本模块据此不写标记。

安全边界：
    - 只生成一张小图，不自动安装、不改 config、不放开任何画布能力开关。
    - 就绪标记是"验收记录"，供向导展示与后续阶段读取，不擅自锁死/解锁功能。
"""
from __future__ import annotations

import json
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path

import env_probe
import lifecycle
import media_api

ROOT = Path(__file__).resolve().parent
STATE_PATH = ROOT / "setup-state.json"

# 小图参数：512×512、8 步，几乎所有图像模型都支持的通用尺寸；
# 只走 media_api._build_payload 的 image 白名单，避免塞入 NVAI 不接受字段。
SMOKE_PROMPT = "a small simple test image: one red apple on a clean white background"
SMOKE_PARAMS = {"prompt": SMOKE_PROMPT, "width": 512, "height": 512, "steps": 8}
SMOKE_CAP = {"id": "image_smoke", "kind": "image",
             "endpoint": "/api/generate/image", "timeout": 180}

AJOB: dict[str, dict] = {}
_LOCK = threading.RLock()
_STARTED: dict = {}   # 缓存最近的 server 引用，供线程结束后写标记


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def state_path(server=None) -> Path:
    return (Path(server.ROOT) / "setup-state.json") if server else STATE_PATH


def read_state(server=None) -> dict:
    p = state_path(server)
    try:
        if p.exists():
            return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        pass
    return {"verified": False, "generated_at": None, "smoke": None,
            "capabilities": None, "summary": None}


def reset(server=None) -> dict:
    """清除就绪标记，允许重新验收。"""
    p = state_path(server)
    removed = False
    try:
        if p.exists():
            p.unlink()
            removed = True
    except Exception:
        pass
    with _LOCK:
        AJOB.clear()
        _STARTED.clear()
    return {"ok": True, "removed": removed, "state": read_state(server)}


def status(server=None) -> dict:
    """返回最近一次验收任务与当前就绪标记。"""
    with _LOCK:
        job = dict(AJOB["job"]) if "job" in AJOB else None
    return {"job": job, "state": read_state(server)}


def start(server, force: bool = False) -> dict:
    """启动一次验收小图生成。force=True 时忽略已存在的就绪标记。"""
    with _LOCK:
        cur = AJOB.get("job")
        if cur and cur.get("status") in ("queued", "running"):
            return {"ok": False, "error": "已有验收任务在进行中"}
        if not force and read_state(server).get("verified"):
            return {"ok": False, "error": "已通过验收；如需重测请先清除就绪标记"}
        jid = "verify_" + uuid.uuid4().hex[:10]
        job = {"status": "queued", "stage": "queued", "progress": 0,
               "capability": "image_smoke", "kind": "image",
               "job_id": jid, "created": _now(), "finished": None,
               "files": [], "error": None, "elapsed_ms": None,
               "prompt": SMOKE_PROMPT, "params": dict(SMOKE_PARAMS)}
        AJOB["job"] = job
        # 让 _run_job 直接写同一个 dict，状态实时可见
        media_api.MJOBS[jid] = job
        _STARTED["server"] = server
        _STARTED["job_id"] = jid

    payload = media_api._build_payload("image", SMOKE_PARAMS, [])
    t0 = time.time()

    def runner():
        try:
            media_api._run_job(server, jid, SMOKE_CAP, payload)
        except Exception as e:
            job["status"] = "error"
            job["error"] = str(e)
        finally:
            job["elapsed_ms"] = int((time.time() - t0) * 1000)
            job["finished"] = _now()
            if job.get("status") == "done" and job.get("files"):
                try:
                    write_state(server, job)
                except Exception as e:
                    job["state_error"] = "就绪标记写入失败：%s" % e

    threading.Thread(target=runner, daemon=True, name="accept-" + jid).start()
    return {"ok": True, "job_id": jid}


def _capability_snapshot(server) -> tuple[list, dict | None]:
    """尽力抓一次能力快照；NVAI 此时若离线也不影响已生成的标记。"""
    try:
        cfg = server.load_config() if hasattr(server, "load_config") else None
        report = env_probe.build_report(config=cfg, deep=False)
        caps = (report.get("capabilities") or {}).get("rows") or []
        rows = [{"id": r.get("id"), "name": r.get("name"), "state": r.get("state")}
                for r in caps]
        return rows, (report.get("capabilities") or {}).get("summary")
    except Exception:
        return [], None


def _base(server) -> str:
    try:
        cfg = server.load_config()
        return str(cfg.get("nvae_base") or getattr(server, "NVAI_BASE", "")).rstrip("/")
    except Exception:
        return str(getattr(server, "NVAI_BASE", "")).rstrip("/")


def write_state(server, job: dict) -> dict:
    """原子写就绪标记。"""
    rows, summary = _capability_snapshot(server)
    files = job.get("files") or []
    state = {
        "v": 1,
        "verified": True,
        "generated_at": _now(),
        "nvai_base": _base(server),
        "smoke": {
            "job_id": job.get("job_id"),
            "prompt": job.get("prompt"),
            "params": job.get("params"),
            "files": files,
            "bytes": _first_size(files),
            "elapsed_ms": job.get("elapsed_ms"),
        },
        "capabilities": rows,
        "summary": summary,
        "checks": {
            "nvai_online": True,
            "image_generated": bool(files),
            "image_saved": _first_exists(files),
            "marker_written": True,
        },
    }
    p = state_path(server)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + ".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(p)      # 原子替换，避免半写文件被读到
    return state


def _first_size(files: list) -> int:
    try:
        return Path(files[0]).stat().st_size if files else 0
    except Exception:
        return 0


def _first_exists(files: list) -> bool:
    try:
        return bool(files) and Path(files[0]).exists()
    except Exception:
        return False
