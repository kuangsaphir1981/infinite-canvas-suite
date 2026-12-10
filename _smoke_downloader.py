"""M2 自动下载安装包通道冒烟测试。

覆盖：纯函数 + 本地 HTTP 真实断点续传 + SHA-256 校验 + 取消 + 生命周期清理 + 路由。
不下载真实安装包，不触碰 8765，不启动 aria2（用内置回退路径测断点续传）。
"""
import hashlib
import json
import os
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

import downloader
import lifecycle
import setup_wizard

PASS = 0
FAIL = 0


def ok(cond, name):
    global PASS, FAIL
    if cond:
        PASS += 1
        print("  PASS", name)
    else:
        FAIL += 1
        print("  FAIL", name)


# ---------- 1. 纯函数 ----------
print("=== 1. 纯函数 ===")
port = downloader.free_rpc_port()
ok(isinstance(port, int) and 1024 <= port <= 65535, "free_rpc_port 返回合法端口")
s1, s2 = downloader.rpc_secret(), downloader.rpc_secret()
ok(s1 != s2 and s1.startswith("canvas-"), "rpc_secret 一次性且带前缀")

args = downloader.build_aria2_args("aria2c.exe", "http://x/a.exe", Path(r"C:\d\a.exe"),
                                   1234, "tok", connections=99)
ok("-c" in args and "-k10M" in args, "aria2 参数含 -c 与 -k10M")
ok(args[args.index("-x") + 1] == "16", "连接数被钳制到 16")
ok("--rpc-listen-port" in args and args[args.index("--rpc-listen-port") + 1] == "1234", "RPC 端口写入参数")
ok("--rpc-listen-all=false" in args, "RPC 只监听 loopback")
ok("--rpc-secret" in args and args[args.index("--rpc-secret") + 1] == "tok", "RPC secret 写入参数")
ok("--file-allocation=none" in args, "稀疏文件分配，RPC 报告真实字节")
ok(args[-1] == "http://x/a.exe" and args[-3] == "-o" and args[-5] == "-d", "URL / 文件名 / 目录位于参数末尾")

ok(downloader.parse_content_range("bytes 100-999/1000") == (100, 1000), "解析 Content-Range")
ok(downloader.parse_content_range("bytes 0-9/*", 777) == (0, 777), "Content-Range 未知总数用回退值")
ok(downloader.parse_content_range(None, 42) == (0, 42), "无 Content-Range 用回退值")
ok(downloader.parse_content_range("garbage", 5) == (0, 5), "非法 Content-Range 容错")

with tempfile.TemporaryDirectory() as td:
    small = Path(td) / "small.bin"
    small.write_bytes(b"abc")
    ok(downloader.detect_zero_holes(small) == (False, 0), "小文件跳过空洞检测")
    sparse = Path(td) / "sparse.bin"
    with open(sparse, "wb") as f:
        f.truncate(2 * 1024 * 1024)  # 全零稀疏文件
    suspicious, holes = downloader.detect_zero_holes(sparse)
    ok(suspicious and holes > downloader.SAMPLE_COUNT // 2, "全零稀疏文件被判可疑")
    normal = Path(td) / "normal.bin"
    normal.write_bytes(bytes((i % 251) + 1 for i in range(2 * 1024 * 1024)))
    ok(downloader.detect_zero_holes(normal) == (False, 0), "正常文件不误报空洞")
    ok(downloader.sha256_file(small) == hashlib.sha256(b"abc").hexdigest(), "sha256_file 计算正确")

# ---------- 2. 本地 HTTP 真实断点续传 ----------
print("=== 2. 本地 HTTP 真实下载 ===")
BLOB = bytes((i % 251) + 1 for i in range(314572))  # 314572 字节，非整块
BLOB_SHA = hashlib.sha256(BLOB).hexdigest()


class FileHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        rng = self.headers.get("Range")
        start = 0
        if rng and rng.startswith("bytes="):
            try:
                start = int(rng.split("=", 1)[1].rstrip("-"))
            except Exception:
                start = 0
            self.send_response(206)
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, len(BLOB) - 1, len(BLOB)))
        else:
            self.send_response(200)
            self.send_header("Content-Range", "bytes 0-%d/%d" % (len(BLOB) - 1, len(BLOB)))
        self.send_header("Content-Length", str(len(BLOB) - start))
        self.end_headers()
        self.wfile.write(BLOB[start:])

    def log_message(self, *a):
        pass


srv = ThreadingHTTPServer(("127.0.0.1", 0), FileHandler)
threading.Thread(target=srv.serve_forever, daemon=True).start()
base = "http://127.0.0.1:%d/blob.bin" % srv.server_address[1]

with tempfile.TemporaryDirectory() as td:
    mgr = downloader.DownloadManager(Path(td), use_aria2=False)  # 不取外网 aria2，专测内置续传

    # 2a. 全量下载 + SHA 校验
    mgr.start({"id": "fresh", "url": base, "filename": "fresh.bin", "sha256": BLOB_SHA})
    for _ in range(100):
        st = mgr.status("fresh")
        if st["state"] in ("done", "error"):
            break
        time.sleep(0.05)
    ok(st["state"] == "done", "全新下载完成")
    ok(st["sha256_ok"] is True, "SHA-256 校验通过")
    ok((Path(td) / "fresh.bin").read_bytes() == BLOB, "下载字节与源一致")
    ok(st["downloaded"] == len(BLOB), "下载字节数正确")

    # 2b. 断点续传：预置前半部分，模拟中断
    partial = Path(td) / "resume.bin"
    partial.write_bytes(BLOB[:100000])
    mgr.start({"id": "resume", "url": base, "filename": "resume.bin", "sha256": BLOB_SHA, "size": len(BLOB)})
    seen_range = False
    for _ in range(100):
        st = mgr.status("resume")
        if st["state"] in ("done", "error"):
            break
        time.sleep(0.05)
    ok(st["state"] == "done", "断点续传完成")
    ok(partial.read_bytes() == BLOB, "续传后文件与源一致（没有重复或错位）")

    # 2c. SHA-256 错误必须失败，不落盘为"成功"
    mgr.start({"id": "badsha", "url": base, "filename": "badsha.bin", "sha256": "0" * 64})
    for _ in range(100):
        st = mgr.status("badsha")
        if st["state"] in ("done", "error"):
            break
        time.sleep(0.05)
    ok(st["state"] == "error" and "SHA-256" in (st["error"] or ""), "错误 SHA-256 被拒绝")
    ok(st["sha256_ok"] is not True, "错误校验不标记为通过")
    ok((Path(td) / "badsha.bin").exists(), "校验失败时分片保留")

    # 2d. 清除分片
    r = mgr.forget("badsha")
    ok(r.get("ok") and not (Path(td) / "badsha.bin").exists(), "forget 删除分片")
    ok(mgr.status("badsha")["downloaded"] == 0, "forget 后计数归零")

    # 2e. 停止后保留分片
    mgr.start({"id": "stopme", "url": base, "filename": "stopme.bin", "sha256": BLOB_SHA})
    time.sleep(0.08)
    r = mgr.stop("stopme")
    time.sleep(0.1)
    st = mgr.status("stopme")
    ok(r.get("ok") and st["state"] == "paused", "stop 置为暂停态")
    ok((Path(td) / "stopme.bin").exists(), "暂停后分片保留")
    resumed = mgr.start({"id": "stopme", "url": base, "filename": "stopme.bin", "sha256": BLOB_SHA})
    ok(resumed.get("ok"), "暂停后可续传启动")
    for _ in range(100):
        st = mgr.status("stopme")
        if st["state"] in ("done", "error"):
            break
        time.sleep(0.05)
    ok(st["state"] == "done" and (Path(td) / "stopme.bin").read_bytes() == BLOB, "暂停续传后内容正确")

    # 2f. 重复启动保护
    mgr.start({"id": "dup", "url": base, "filename": "dup.bin", "sha256": BLOB_SHA})
    r2 = mgr.start({"id": "dup", "url": base, "filename": "dup.bin", "sha256": BLOB_SHA})
    ok(r2.get("ok") is False, "同任务重复启动被拒绝")
    mgr.stop("dup")

    # 2g. 生命周期清理
    mgr.shutdown_all()
    ok(True, "shutdown_all 可重复安全调用")
    mgr.shutdown_all()
    # 等待后台线程真正退出，避免占用临时目录
    for _ in range(60):
        alive = [t for t in threading.enumerate() if t.name.startswith("installer-")]
        if not alive:
            break
        time.sleep(0.05)

srv.shutdown()
srv.server_close()

# ---------- 3. 安装包清单与路由 ----------
print("=== 3. 清单与路由 ===")
inst = setup_wizard.INSTALLERS
ok(set(["nvae", "strata"]).issubset(inst.keys()), "清单含 nvae 与 strata")
for key in ("nvae", "strata"):
    i = inst[key]
    ok(i["url"].startswith("https://github.com/"), key + " 使用 GitHub 官方 URL")
    ok(len(i["sha256"]) == 64 and all(c in "0123456789abcdef" for c in i["sha256"]), key + " SHA-256 格式正确")
    ok(i["filename"].lower().endswith(".exe"), key + " 是 Windows 安装包")
ok(any(o.get("auto", {}).get("available") for o in setup_wizard.RUNTIME_OPTIONS if o["id"] == "nvae"), "nvae 方式二已开放")
ok(any(o.get("auto", {}).get("available") for o in setup_wizard.RUNTIME_OPTIONS if o["id"] == "strata"), "strata 方式二已开放")
hf = next(o for o in setup_wizard.RUNTIME_OPTIONS if o["id"] == "hf")
mesh = next(o for o in setup_wizard.RUNTIME_OPTIONS if o["id"] == "mesh")
ok(hf["auto"]["available"] is False, "HF token 不自动下载")
ok(mesh["auto"]["available"] is False, "3D 脚本不自动执行")

# 用 handler 替身测路由分发
class H:
    def __init__(self):
        self.code = 200
        self.body = None
    def _json(self, obj, code=200):
        self.body = obj
        self.code = code
    def _file(self, *a, **k):
        self.body = "file"

from urllib.parse import urlparse as up

h = H()
setup_wizard.handle_setup(h, up("/api/setup/options"), is_post=False)
ok("installers" in h.body and "download_dir" in h.body, "options 路由返回清单与目录")

h = H()
setup_wizard.handle_setup(h, up("/api/setup/download/status"), is_post=False)
ok("jobs" in h.body and isinstance(h.body["jobs"], list), "status 路由返回任务列表")

h = H()
setup_wizard.handle_setup(h, up("/api/setup/download/start"), is_post=True, raw=b'{"id":"nope"}')
ok(h.code == 404 and h.body.get("ok") is False, "未知安装包 id 返回 404")

h = H()
setup_wizard.handle_setup(h, up("/api/setup/download/stop"), is_post=True, raw=b'{"id":"nope"}')
ok(h.body.get("ok") is False, "未知任务 stop 返回失败")

html = (Path(__file__).resolve().parent / "static_setup" / "app.js").read_text(encoding="utf-8")
ok("data-dl=\"start\"" in html and "data-dl=\"reveal\"" in html, "前端含下载与打开文件夹按钮")
ok("window.confirm" in html, "前端下载前需用户确认")
css = (Path(__file__).resolve().parent / "static_setup" / "style.css").read_text(encoding="utf-8")
ok(".bar .fill" in css, "前端含进度条样式")
bat = (Path(__file__).resolve().parent / "build_exe.bat").read_text(encoding="utf-8")
ok("--hidden-import downloader" in bat, "打包脚本含 downloader 隐藏导入")

srv2 = None
print("\n=== 结果：PASS %d / FAIL %d ===" % (PASS, FAIL))
sys.exit(1 if FAIL else 0)
