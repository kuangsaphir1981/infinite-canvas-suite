"""优雅关闭机制冒烟：真实端口绑定/释放、关闭事件唤醒、watchdog 退出、清理回调隔离。"""
from __future__ import annotations

import signal
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import lifecycle
import media_api
import server

P = F = 0


def ok(cond, msg):
    global P, F
    if cond:
        P += 1
        print("  OK  " + msg)
    else:
        F += 1
        print(" FAIL " + msg)


class Quiet(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *_):
        pass


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


# ---------------------------------------------------------------- ① 关闭事件语义
lifecycle.reset()
ok(not lifecycle.requested(), "① 初始未请求关闭")
ok(lifecycle.wait(0.05) is False, "① wait 超时返回 False（不误退出）")

# ---------------------------------------------------------------- ② 清理回调 LIFO + 异常隔离
order = []


def cb(name, boom=False):
    def f():
        order.append(name)
        if boom:
            raise RuntimeError("intentional")
    return f


lifecycle.register_cleanup("first", cb("first"))
lifecycle.register_cleanup("boom", cb("boom", True))
lifecycle.register_cleanup("last", cb("last"))
done = lifecycle.cleanup_all()
ok(order == ["last", "boom", "first"], "② 清理回调按 LIFO 执行")
ok(done == ["last", "first"], "② 异常回调被隔离不影响其它")
ok(lifecycle.cleanup_all() == [] and len(order) == 3, "② 清理幂等不重复执行")

# ---------------------------------------------------------------- ③ 真实端口释放
lifecycle.reset()
port = free_port()
srv = ThreadingHTTPServer(("127.0.0.1", port), Quiet)
srv.daemon_threads = True
lifecycle.attach_server(srv)
ok(lifecycle.close_server() is True, "③ close_server 返回 True")
ok(srv.socket.fileno() == -1, "③ 监听 socket 已关闭（fileno=-1）")
probe = socket.socket()
try:
    probe.bind(("127.0.0.1", port))
    ok(True, "③ 端口可立即重新绑定（无 TIME_WAIT/占用）")
except OSError as e:
    ok(False, "③ 端口仍被占用：%s" % e)
finally:
    probe.close()

# ---------------------------------------------------------------- ④ 关闭信号唤醒 serve_forever
lifecycle.reset()
srv2 = ThreadingHTTPServer(("127.0.0.1", 0), Quiet)
srv2.daemon_threads = True
lifecycle.attach_server(srv2)
t = threading.Thread(target=srv2.serve_forever, kwargs={"poll_interval": 0.2}, daemon=True)
t.start()
time.sleep(0.25)
ok(t.is_alive(), "④ serve_forever 正常存活")
lifecycle.request_shutdown("冒烟测试")
t.join(3)
ok(not t.is_alive(), "④ 关闭信号在 3s 内唤醒并退出主循环")
ok(srv2.socket.fileno() == -1, "④ waker 线程关闭信号路径已释放端口（server_close）")
probe2 = socket.socket()
try:
    probe2.bind(("127.0.0.1", srv2.server_address[1]))
    ok(True, "④ 关闭信号后端口可立即重绑")
except OSError as e:
    ok(False, "④ 关闭信号后端口仍占用：%s" % e)
finally:
    probe2.close()

# ---------------------------------------------------------------- ⑤ 信号处理幂等
lifecycle.install_handlers()
old_sigint = signal.getsignal(signal.SIGINT)
lifecycle.install_handlers()
ok(signal.getsignal(signal.SIGINT) is old_sigint, "⑤ install_handlers 幂等不重复注册")

# ---------------------------------------------------------------- ⑥ watchdog 响应关闭
lifecycle.reset()
w = threading.Thread(target=server.watchdog_loop, daemon=True)
w.start()
time.sleep(0.25)
ok(w.is_alive(), "⑥ watchdog 平时存活")
lifecycle.request_shutdown("watchdog 冒烟")
w.join(3)
ok(not w.is_alive(), "⑥ watchdog 收到关闭信号后退出（不再 while True 强杀）")

# ---------------------------------------------------------------- ⑦ 媒体轮询任务响应关闭
lifecycle.reset()
orig_http = media_api._http_json


def fake_http(url, method="GET", body=None, timeout=30):
    if method == "POST":
        return {"job_id": "fake"}
    return {"status": "running", "progress": 0}


media_api._http_json = fake_http


class FakeServer:
    NVAI_BASE = "http://127.0.0.1:8100"

    @staticmethod
    def load_config():
        return {}

    @staticmethod
    def nvai_alive():
        return True


jid = "lc" + str(int(time.time() * 1000))
media_api.MJOBS[jid] = {"status": "queued", "stage": "queued", "progress": 0,
                        "capability": "video", "kind": "video", "created": time.time()}
jt = threading.Thread(target=media_api._run_job,
                      args=(FakeServer(), jid, media_api._CAP["video"], {"prompt": "x"}),
                      daemon=True)
jt.start()
time.sleep(0.4)
lifecycle.request_shutdown("任务中止冒烟")
jt.join(3)
j = media_api.MJOBS[jid]
ok(j.get("status") == "cancelled" and "关闭" in (j.get("error") or ""),
   "⑦ 关闭信号中止媒体轮询任务（status=cancelled）")
ok(not jt.is_alive(), "⑦ 媒体任务线程已退出")
media_api._http_json = orig_http
lifecycle.reset()

# ---------------------------------------------------------------- ⑧ 静态接线断言
srv_src = (ROOT / "server.py").read_text(encoding="utf-8")
for token in ("import lifecycle", "lifecycle.install_handlers()",
              "lifecycle.attach_server(srv)",
              "lifecycle.register_cleanup(\"监听端口\", lifecycle.close_server)",
              "srv.serve_forever(poll_interval=0.5)", "lifecycle.set_closed()",
              "lifecycle.cleanup_all()", "端口 {PORT} 无法绑定",
              "srv.daemon_threads = True", "srv.allow_reuse_address = True",
              "while not lifecycle.requested()"):
    ok(token in srv_src, "⑧ server.py 含 %s" % token)

media_src = (ROOT / "media_api.py").read_text(encoding="utf-8")
for token in ("import lifecycle", "lifecycle.requested()", "lifecycle.wait(2)"):
    ok(token in media_src, "⑨ media_api.py 含 %s" % token)

print("\n%d passed, %d failed" % (P, F))
sys.exit(1 if F else 0)
