"""断点续传下载器（自动下载安装包通道，M2）。

参考 basalt desktop-app 分支 src-tauri/src/downloader.rs 的机制：
    - aria2 优先：随机 loopback RPC 端口 + 一次性 secret + -x/-s/-k10M/-c
      分段续传；进度只取 aria2.tellActive 的 completedLength，不读稀疏文件大小。
    - aria2 不可用时回退：HTTP Range: bytes=N- 追加写，接受 200/206。
    - 完整性失败不做 fallback，不删除分片，保留给用户断点续传。

比 basalt 增加两处（因为两个安装包官方都给了校验值）：
    - 下载完成后 SHA-256 校验，失败即报错，绝不降级的"成功"。
    - 无 SHA-256 时用零空洞采样检测兜底。

安全边界：
    - 本模块只下载安装包到暂存目录，绝不运行、不解压安装包。
    - 只有用户点了"开始下载"才会启动；进程重启需再次点击，分片自动续传。
    - aria2 子进程 PID 交给 lifecycle.cleanup_all()，程序退出必杀，不留孤儿写手。
"""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import socket
import struct
import subprocess
import sys
import threading
import time
import zipfile
from datetime import datetime
from pathlib import Path
from urllib import error, parse, request

import lifecycle

ROOT = Path(__file__).resolve().parent
DEFAULT_DIR = Path.home() / ".canvas-setup" / "downloads"
ARIA2_URL = ("https://github.com/aria2/aria2/releases/download/release-1.37.0/"
             "aria2-1.37.0-win-64bit-build1.zip")
CHUNK = 64 * 1024
SAMPLE_WINDOW = 64 * 1024
SAMPLE_COUNT = 24

# 状态机：idle -> downloading -> (paused|verifying) -> done|error|cancelled
ACTIVE_STATES = ("downloading", "verifying")


def _now() -> str:
    return datetime.now().strftime("%H:%M:%S")


def _loopback_opener():
    """本机 RPC 必须绕过系统代理，与 env_probe / media_api 保持一致。"""
    return request.build_opener(request.ProxyHandler({}))


def _external_opener():
    """外网下载尊重系统代理（用户网络环境），不强制直连。"""
    return request.build_opener()


def free_rpc_port() -> int:
    """绑定 127.0.0.1:0 让 OS 分配空闲端口，失败兜底 16801。"""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            return s.getsockname()[1]
    except Exception:
        return 16801


def rpc_secret() -> str:
    return "canvas-%d-%d-%s" % (os.getpid(), time.time_ns(), secrets.token_hex(4))


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            b = f.read(1024 * 1024)
            if not b:
                break
            h.update(b)
    return h.hexdigest().lower()


def detect_zero_holes(path: Path) -> tuple[bool, int]:
    """采样若干 64KiB 窗口，检测稀疏空洞损坏。返回 (可疑, 全零窗口数)。

    下载中的 aria2 稀疏文件会有空洞，但完成后不应如此。安装包是可执行文件，
    大段连续 0x00 通常意味着并发写坏。只有过半采样窗口全零才判可疑。
    """
    try:
        size = path.stat().st_size
        if size < 1024 * 1024:
            return False, 0
        zeros = 0
        with open(path, "rb") as f:
            for i in range(SAMPLE_COUNT):
                offset = size * i // SAMPLE_COUNT
                f.seek(offset)
                buf = f.read(SAMPLE_WINDOW)
                if buf and not any(buf):
                    zeros += 1
        return zeros > SAMPLE_COUNT // 2, zeros
    except Exception:
        return False, 0


def build_aria2_args(exe: str, url: str, target: Path, port: int,
                     secret: str, connections: int = 8) -> list[str]:
    """与 basalt 一致的 aria2 参数（-c 断点续传 + 稀疏文件 + 本机 RPC）。"""
    connections = max(1, min(16, int(connections or 8)))
    return [
        exe,
        "-x", str(connections),
        "-s", str(connections),
        "-k10M",
        "-c",
        "--max-tries=20",
        "--retry-wait=5",
        "--timeout=60",
        "--console-log-level=warn",
        "--summary-interval=1",
        "--file-allocation=none",
        "--enable-rpc=true",
        "--rpc-listen-all=false",
        "--rpc-listen-port", str(port),
        "--rpc-secret", secret,
        "-d", str(target.parent),
        "-o", target.name,
        url,
    ]


def parse_content_range(header: str | None, fallback_total: int = 0) -> tuple[int, int]:
    """解析 Content-Range: bytes 100-999/1000 -> (100, 1000)。"""
    if not header:
        return 0, fallback_total
    try:
        unit, rest = header.strip().split(" ", 1)
        if unit.lower() != "bytes":
            return 0, fallback_total
        range_part, total_part = rest.split("/", 1)
        start = int(range_part.split("-", 1)[0])
        total = int(total_part) if total_part.isdigit() else fallback_total
        return start, total
    except Exception:
        return 0, fallback_total


class DownloadManager:
    """管理多个安装包下载任务，线程安全。"""

    def __init__(self, base_dir: Path | None = None, use_aria2: bool | None = None):
        self.base_dir = Path(base_dir or DEFAULT_DIR)
        # None = 自动判断（非 Windows 强制关闭）；False = 只用内置 Range 下载，
        # 供冒烟测试与受限网络环境使用，绝不访问外网取 aria2。
        self.use_aria2 = (os.name == "nt") if use_aria2 is None else bool(use_aria2)
        self._jobs: dict[str, dict] = {}
        self._lock = threading.RLock()
        self._cleanup_registered = False

    # ---------- 对外状态 ----------
    def status(self, job_id: str | None = None) -> dict | list[dict]:
        with self._lock:
            jobs = [self._public(j) for j in self._jobs.values()]
        if job_id is not None:
            for j in jobs:
                if j["id"] == job_id:
                    return j
            return {"id": job_id, "state": "idle", "error": "未知任务"}
        return jobs

    @staticmethod
    def _public(j: dict) -> dict:
        keys = ("id", "state", "downloaded", "total", "speed_bps", "connections",
                "engine", "path", "sha256", "sha256_ok", "error", "started_at",
                "finished_at", "logs", "resumable")
        return {k: j.get(k) for k in keys}

    # ---------- 生命周期 ----------
    def install_cleanup(self) -> None:
        """注册一次全局退出清理：杀掉所有 aria2 子进程，防止孤儿写手。"""
        with self._lock:
            if self._cleanup_registered:
                return
            self._cleanup_registered = True
        lifecycle.register_cleanup("installer-downloads", self.shutdown_all)

    def shutdown_all(self) -> None:
        with self._lock:
            jobs = list(self._jobs.values())
        for j in jobs:
            j["stop"].set()
            proc = j.get("proc")
            if proc is not None and proc.poll() is None:
                try:
                    proc.terminate()
                    proc.wait(timeout=2)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass

    # ---------- 任务控制 ----------
    def start(self, spec: dict) -> dict:
        """启动或续传一个下载。spec: {id,url,filename,sha256,size}。"""
        job_id = str(spec.get("id") or "")
        if not job_id:
            return {"ok": False, "error": "缺少任务 id"}
        with self._lock:
            old = self._jobs.get(job_id)
            if old and old.get("state") in ACTIVE_STATES:
                return {"ok": False, "error": "该安装包正在下载中，请勿重复点击"}
            if old:
                old["stop"].set()
                proc = old.get("proc")
                if proc is not None and proc.poll() is None:
                    try:
                        proc.terminate()
                    except Exception:
                        pass
            self.base_dir.mkdir(parents=True, exist_ok=True)
            target = self.base_dir / str(spec.get("filename") or (job_id + ".bin"))
            j = {
                "id": job_id,
                "spec": dict(spec),
                "target": target,
                "state": "downloading",
                "downloaded": target.stat().st_size if target.exists() else 0,
                "total": int(spec.get("size") or 0),
                "speed_bps": 0,
                "connections": 0,
                "engine": "starting",
                "path": str(target),
                "sha256": (spec.get("sha256") or "").lower() or None,
                "sha256_ok": None,
                "error": None,
                "started_at": _now(),
                "finished_at": None,
                "logs": [],
                "resumable": target.exists(),
                "stop": threading.Event(),
                "proc": None,
            }
            self._log(j, "开始下载：%s" % target.name)
            self._jobs[job_id] = j
        self.install_cleanup()
        t = threading.Thread(target=self._run, args=(j,), daemon=True,
                             name="installer-%s" % job_id)
        t.start()
        return {"ok": True, "job": self._public(j)}

    def stop(self, job_id: str) -> dict:
        """停止下载，保留分片供下次续传。"""
        with self._lock:
            j = self._jobs.get(job_id)
            if not j:
                return {"ok": False, "error": "未知任务"}
            j["stop"].set()
            proc = j.get("proc")
            if proc is not None and proc.poll() is None:
                try:
                    proc.terminate()
                except Exception:
                    pass
            j["state"] = "paused"
            j["engine"] = "stopped"
            j["finished_at"] = _now()
            self._log(j, "已暂停，分片保留，可随时继续")
            return {"ok": True, "job": self._public(j)}

    def forget(self, job_id: str) -> dict:
        """删除分片，下次从头下载。"""
        with self._lock:
            j = self._jobs.get(job_id)
            if not j:
                return {"ok": False, "error": "未知任务"}
            j["stop"].set()
            target = j["target"]
            removed = False
            for p in (target, Path(str(target) + ".aria2")):
                try:
                    if p.exists():
                        p.unlink()
                        removed = True
                except Exception:
                    pass
            j.update(state="idle", downloaded=0, total=0, engine="none",
                     sha256_ok=None, error=None, resumable=False)
            self._log(j, "已清除分片，下次从头下载" if removed else "无分片可清除")
            return {"ok": True, "removed": removed, "job": self._public(j)}

    @staticmethod
    def _log(j: dict, line: str) -> None:
        j.setdefault("logs", []).append("[%s] %s" % (_now(), line))
        j["logs"] = j["logs"][-40:]

    # ---------- 下载执行 ----------
    def _run(self, j: dict) -> None:
        spec = j["spec"]
        url = str(spec.get("url") or "")
        target = j["target"]
        try:
            if not url.startswith(("http://", "https://")):
                raise ValueError("下载地址不合法")
            exe = self._ensure_aria2(j) if self.use_aria2 else None
            if exe:
                self._download_aria2(j, exe, url, target)
            else:
                self._log(j, "aria2 不可用，改用内置单线程下载（支持断点续传）")
                self._download_http(j, url, target)
            if j["stop"].is_set():
                return
            j["state"] = "verifying"
            j["engine"] = "verifying"
            self._verify(j, target)
        except Exception as e:
            if j["stop"].is_set():
                return
            j["state"] = "error"
            j["error"] = str(e)[:300]
            j["finished_at"] = _now()
            self._log(j, "失败：" + str(e)[:200])

    def _ensure_aria2(self, j: dict) -> str | None:
        """解析本机 aria2c；没有就用内置下载器取官方 zip 并解出 aria2c.exe。"""
        exe_dir = self.base_dir / "bin"
        exe_name = "aria2c.exe" if os.name == "nt" else "aria2c"
        exe = exe_dir / exe_name
        if exe.exists():
            return str(exe)
        try:
            from shutil import which
            found = which(exe_name)
            if found:
                return found
        except Exception:
            pass
        if os.name != "nt":
            return None
        try:
            exe_dir.mkdir(parents=True, exist_ok=True)
            zip_path = self.base_dir / "aria2-build.zip"
            self._log(j, "首次使用，正在获取 aria2 下载加速组件…")
            # 用独立临时状态下载组件，避免污染主任务的进度/字节计数
            aux = {"stop": j["stop"], "downloaded": 0, "total": 0,
                   "speed_bps": 0, "engine": "http"}
            self._download_http(aux, ARIA2_URL, zip_path, silent=True)
            if j["stop"].is_set():
                return None
            with zipfile.ZipFile(zip_path) as zf:
                names = [n for n in zf.namelist() if n.lower().endswith("aria2c.exe")]
                if not names:
                    return None
                with zf.open(names[0]) as src, open(exe, "wb") as dst:
                    while True:
                        b = src.read(1024 * 1024)
                        if not b:
                            break
                        dst.write(b)
            self._log(j, "aria2 已就绪")
            return str(exe)
        except Exception as e:
            self._log(j, "aria2 获取失败（%s），使用内置下载" % str(e)[:80])
            return None

    def _download_aria2(self, j: dict, exe: str, url: str, target: Path) -> None:
        port = free_rpc_port()
        secret = rpc_secret()
        args = build_aria2_args(exe, url, target, port, secret)
        creationflags = 0
        startupinfo = None
        if os.name == "nt":
            creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            startupinfo = subprocess.STARTUPINFO()
            startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        proc = subprocess.Popen(
            args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, errors="replace", bufsize=1,
            creationflags=creationflags, startupinfo=startupinfo,
        )
        with self._lock:
            j["proc"] = proc
        j["engine"] = "aria2/starting"
        rpc_url = "http://127.0.0.1:%d/jsonrpc" % port
        gid = None
        last_log = 0.0
        try:
            while proc.poll() is None and not j["stop"].is_set():
                if time.time() - last_log >= 0.8:
                    last_log = time.time()
                    st = self._rpc_tell_active(rpc_url, secret)
                    if st:
                        gid = st.get("gid") or gid
                        completed = int(st.get("completedLength") or 0)
                        total = int(st.get("totalLength") or 0)
                        j["downloaded"] = completed
                        if total > 0:
                            j["total"] = total
                        j["speed_bps"] = int(st.get("downloadSpeed") or 0)
                        j["connections"] = int(st.get("connections") or 0)
                        j["engine"] = "aria2/%s" % st.get("status", "active")
                        if st.get("status") == "error":
                            msg = st.get("errorMessage") or st.get("errorCode") or "unknown"
                            self._log(j, "aria2 报错：%s" % str(msg)[:120])
                time.sleep(0.25)
            if j["stop"].is_set():
                try:
                    if gid:
                        self._rpc(rpc_url, secret, "aria2.forceRemove", [gid])
                    self._rpc(rpc_url, secret, "aria2.shutdown", [])
                except Exception:
                    pass
                try:
                    proc.wait(timeout=3)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass
                return
            rc = proc.wait()
            if rc != 0:
                raise RuntimeError("aria2 退出码 %s" % rc)
        finally:
            with self._lock:
                if j.get("proc") is proc:
                    j["proc"] = None
            try:
                if proc.stdout:
                    proc.stdout.close()
            except Exception:
                pass
        if not target.exists():
            raise RuntimeError("aria2 结束但文件不存在")

    @staticmethod
    def _rpc(url: str, secret: str, method: str, params: list | None = None) -> dict:
        body = json.dumps({
            "jsonrpc": "2.0", "id": str(time.time_ns()),
            "method": method, "params": ["token:" + secret] + (params or []),
        }).encode("utf-8")
        req = request.Request(url, data=body,
                              headers={"Content-Type": "application/json"})
        with _loopback_opener().open(req, timeout=3) as r:
            return json.loads(r.read().decode("utf-8", "replace"))

    @classmethod
    def _rpc_tell_active(cls, url: str, secret: str) -> dict | None:
        try:
            data = cls._rpc(url, secret, "aria2.tellActive")
            items = (data.get("result") or [])
            return items[0] if items else None
        except Exception:
            return None

    def _download_http(self, j: dict, url: str, target: Path,
                       silent: bool = False, expect_sha256: str | None = "") -> None:
        """内置回退：Range: bytes=N- 追加写，接受 200/206。"""
        downloaded = target.stat().st_size if target.exists() else 0
        req = request.Request(url, headers={"User-Agent": "canvas-setup-downloader/2.0"})
        if downloaded > 0:
            req.add_header("Range", "bytes=%d-" % downloaded)
            if not silent:
                self._log(j, "从 %d 字节处续传" % downloaded)
        with _external_opener().open(req, timeout=60) as resp:
            status = getattr(resp, "status", 200) or 200
            if status not in (200, 206):
                raise RuntimeError("下载失败，HTTP %s" % status)
            total_header = resp.headers.get("Content-Range")
            start, total = parse_content_range(total_header, j.get("total") or 0)
            if status == 200 and downloaded > 0:
                # 服务端忽略 Range：从头覆盖，重置计数
                downloaded = 0
            if total > 0:
                j["total"] = total
            mode = "ab" if (downloaded > 0 and status == 206) else "wb"
            target.parent.mkdir(parents=True, exist_ok=True)
            last_t = time.time()
            last_n = downloaded
            with open(target, mode) as f:
                while True:
                    if j["stop"].is_set():
                        f.flush()
                        return
                    b = resp.read(CHUNK)
                    if not b:
                        break
                    f.write(b)
                    downloaded += len(b)
                    now = time.time()
                    if now - last_t >= 0.8:
                        j["speed_bps"] = int((downloaded - last_n) / (now - last_t))
                        last_t, last_n = now, downloaded
                    j["downloaded"] = downloaded
                    if not silent:
                        j["engine"] = "http"
                f.flush()

    def _verify(self, j: dict, target: Path) -> None:
        if not target.exists() or target.stat().st_size == 0:
            raise RuntimeError("下载完成但文件为空")
        expected = j.get("sha256")
        actual = sha256_file(target)
        j["sha256_ok"] = None
        if expected:
            if actual != expected:
                j["state"] = "error"
                j["error"] = "SHA-256 校验失败：期望 %s… / 实际 %s…；分片已保留，请清除后重下" % (
                    expected[:16], actual[:16])
                j["finished_at"] = _now()
                self._log(j, j["error"])
                return
            j["sha256_ok"] = True
            self._log(j, "SHA-256 校验通过")
        else:
            suspicious, holes = detect_zero_holes(target)
            if suspicious:
                j["state"] = "error"
                j["error"] = "完整性校验失败：%d/%d 采样窗口为空洞，请清除分片后重下" % (
                    holes, SAMPLE_COUNT)
                j["finished_at"] = _now()
                self._log(j, j["error"])
                return
            self._log(j, "零空洞采样校验通过（%d 个采样点）" % SAMPLE_COUNT)
        j["state"] = "done"
        j["downloaded"] = target.stat().st_size
        j["speed_bps"] = 0
        j["engine"] = "done"
        j["finished_at"] = _now()
        j["resumable"] = False
        self._log(j, "下载完成：%s（%d 字节）" % (target.name, j["downloaded"]))


MANAGER = DownloadManager()


def install_cleanup() -> None:
    MANAGER.install_cleanup()
