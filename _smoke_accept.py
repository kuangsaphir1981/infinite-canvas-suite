"""M4 验收放行冒烟测试。

用假 server + mock media_api._run_job 验证：
    - 小图参数、payload 白名单、cap 端点
    - 成功时原子写 setup-state.json（含路径/字节/耗时/能力快照/checks）
    - 失败 / 关闭中止时不写标记
    - reset 清除、重复启动保护、已验收保护
    - 前端与路由接线
不连真实 NVAI，不触碰 8765。
"""
import json
import sys
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import urlparse as up

import acceptance
import media_api
import setup_wizard

PASS = FAIL = 0


def ok(c, n):
    global PASS, FAIL
    if c:
        PASS += 1
        print("  PASS", n)
    else:
        FAIL += 1
        print("  FAIL", n)


def wait_job(srv, statuses, timeout=5):
    end = time.time() + timeout
    while time.time() < end:
        j = acceptance.status(srv)["job"]
        if j and j.get("status") in statuses:
            return j
        time.sleep(0.03)
    return acceptance.status(srv)["job"]


def wait_verified(srv, want, timeout=5):
    end = time.time() + timeout
    while time.time() < end:
        if acceptance.read_state(srv).get("verified") is want:
            return acceptance.read_state(srv)
        time.sleep(0.03)
    return acceptance.read_state(srv)


def drain_threads():
    for _ in range(120):
        alive = [t for t in threading.enumerate() if t.name.startswith("accept-")]
        if not alive:
            return
        time.sleep(0.03)


class FakeServer:
    def __init__(self, root):
        self.ROOT = Path(root)
        self.OUTPUT = self.ROOT / "output"
        self.OUTPUT.mkdir(exist_ok=True)
        self.NVAI_BASE = "http://127.0.0.1:8100"
        self.built = None
        self.run_args = None

    def load_config(self):
        return {"nvae_base": "http://127.0.0.1:8100"}


class H:
    def __init__(self):
        self.code = 200
        self.body = None

    def _json(self, obj, code=200):
        self.body, self.code = obj, code

    def _file(self, *a, **k):
        self.body = "file"


# ---------- 1. 参数与 payload ----------
print("=== 1. 小图参数与 payload ===")
ok(acceptance.SMOKE_PARAMS["width"] == 512 and acceptance.SMOKE_PARAMS["height"] == 512,
   "小图尺寸 512×512")
ok(acceptance.SMOKE_PARAMS["steps"] == 8, "步数 8，快速验收")
ok("apple" in acceptance.SMOKE_PROMPT, "小图 prompt 固定可复现")
ok(acceptance.SMOKE_CAP["endpoint"] == "/api/generate/image", "复用 image 生成端点")
payload = media_api._build_payload("image", acceptance.SMOKE_PARAMS, [])
ok(payload.get("prompt") == acceptance.SMOKE_PROMPT and payload.get("width") == 512,
   "payload 走 image 白名单且含小图参数")
ok("junk" not in payload, "不塞入白名单外字段")

# ---------- 2. mock 成功路径 ----------
print("=== 2. 成功写标记 ===")
orig_run = media_api._run_job
orig_probe = acceptance.env_probe.build_report


def fake_probe(config=None, deep=False):
    return {"capabilities": {
        "summary": {"ready": 9, "degraded": 0, "missing_model": 2, "blocked": 0},
        "rows": [{"id": "image", "name": "文生图", "state": "ready"},
                 {"id": "mesh", "name": "图生 3D", "state": "missing_model"}]}}


with tempfile.TemporaryDirectory() as td:
    srv = FakeServer(td)
    img = srv.OUTPUT / "m_smoke.png"
    img.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 4096)
    done = {"called": False}

    def fake_run(server, jid, cap, payload_arg):
        done["called"] = True
        srv.run_args = (server, jid, cap, payload_arg)
        j = media_api.MJOBS[jid]
        j["status"] = "running"
        j["stage"] = "generate"
        j["status"] = "done"
        j["stage"] = "done"
        j["files"] = [str(img)]

    media_api._run_job = fake_run
    acceptance.env_probe.build_report = fake_probe

    r = acceptance.start(srv)
    ok(r.get("ok") and r.get("job_id", "").startswith("verify_"), "start 返回验收 job_id")
    job = wait_job(srv, ("done", "error"))
    state = wait_verified(srv, True)
    ok(done["called"], "_run_job 被复用调用")
    ok(srv.run_args[2] is acceptance.SMOKE_CAP, "传入的 cap 是验收小图 cap")
    ok(state["verified"] is True, "成功后 state.verified=True")
    ok(state["smoke"]["files"] == [str(img)], "标记记录小图路径")
    ok(state["smoke"]["bytes"] == img.stat().st_size, "标记记录字节数")
    ok(isinstance(state["smoke"]["elapsed_ms"], int), "标记记录耗时")
    ok(state["nvai_base"] == "http://127.0.0.1:8100", "标记记录 NVAI 地址")
    ok(len(state["capabilities"]) == 2 and state["summary"]["ready"] == 9, "标记含能力快照")
    ok(all(state["checks"].values()), "四项 checks 全通过")
    ok(acceptance.state_path(srv).exists(), "setup-state.json 落盘")
    raw = json.loads(acceptance.state_path(srv).read_text(encoding="utf-8"))
    ok(raw["verified"] is True, "落盘 JSON 内容正确")

    # 已验收保护
    r2 = acceptance.start(srv)
    ok(r2.get("ok") is False and "验收" in r2.get("error", ""), "已验收时拒绝重复启动")
    r3 = acceptance.start(srv, force=True)
    ok(r3.get("ok") is True, "force=True 允许重测")
    wait_job(srv, ("done", "error"))
    drain_threads()   # 等 force 重测线程写完标记，避免污染后续场景

    # reset
    rr = acceptance.reset(srv)
    ok(rr.get("ok") and rr.get("removed") is True, "reset 删除标记")
    ok(not acceptance.state_path(srv).exists(), "reset 后文件不存在")
    ok(acceptance.read_state(srv)["verified"] is False, "reset 后 state 为未验收")

    # ---------- 3. 失败不写标记 ----------
    print("=== 3. 失败与中止不写标记 ===")
    def fail_run(server, jid, cap, payload_arg):
        j = media_api.MJOBS[jid]
        j["status"] = "error"
        j["error"] = "模拟 NVAI 失败"

    media_api._run_job = fail_run
    acceptance.reset(srv)
    acceptance.start(srv)
    stj = wait_job(srv, ("done", "error"))
    drain_threads()
    ok(stj["status"] == "error" and "失败" in stj["error"], "失败任务状态正确")
    ok(acceptance.read_state(srv)["verified"] is False, "失败时不写就绪标记")

    # 关闭中止：_run_job 置 cancelled
    def cancel_run(server, jid, cap, payload_arg):
        j = media_api.MJOBS[jid]
        j["status"] = "cancelled"
        j["stage"] = "cancelled"
        j["error"] = "服务关闭，任务已中止"

    media_api._run_job = cancel_run
    acceptance.reset(srv)
    acceptance.start(srv)
    stj = wait_job(srv, ("cancelled", "done", "error"))
    drain_threads()
    ok(stj["status"] == "cancelled", "关闭中止任务状态正确")
    ok(acceptance.read_state(srv)["verified"] is False, "关闭中止不写就绪标记")

    # 重复启动保护（进行中）
    def slow_run(server, jid, cap, payload_arg):
        j = media_api.MJOBS[jid]
        j["status"] = "running"
        time.sleep(0.4)
        j["status"] = "done"
        j["files"] = [str(img)]

    media_api._run_job = slow_run
    acceptance.reset(srv)
    acceptance.start(srv)
    time.sleep(0.05)
    dup = acceptance.start(srv)
    ok(dup.get("ok") is False and "进行中" in dup.get("error", ""), "进行中拒绝重复启动")
    wait_job(srv, ("done", "error"))
    drain_threads()   # slow_run 结束前不能退出临时目录

# 恢复
media_api._run_job = orig_run
acceptance.env_probe.build_report = orig_probe

# 等待后台线程退出，避免占用临时目录
for _ in range(60):
    alive = [t for t in threading.enumerate() if t.name.startswith("accept-")]
    if not alive:
        break
    time.sleep(0.05)

# ---------- 4. 路由与前端接线 ----------
print("=== 4. 路由与前端 ===")
h = H()
setup_wizard.handle_setup(h, up("/api/setup/accept/status"), is_post=False)
ok("job" in h.body and "state" in h.body, "GET accept/status 可达")

h = H()
setup_wizard.handle_setup(h, up("/api/setup/state"), is_post=False)
ok("verified" in h.body, "GET state 可达")

with tempfile.TemporaryDirectory() as td:
    srv = FakeServer(td)
    # 用 monkeypatch 让 handle_setup 使用假 server 的 state 路径
    h = H()
    orig_state_path = acceptance.state_path
    acceptance.state_path = lambda server=None: srv.ROOT / "setup-state.json"
    setup_wizard.handle_setup(h, up("/api/setup/accept/reset"), is_post=True, raw=b"{}", server=srv)
    ok(h.body.get("ok") is True, "POST accept/reset 可达")
    acceptance.state_path = orig_state_path

js = (Path(__file__).resolve().parent / "static_setup" / "app.js").read_text(encoding="utf-8")
ok("api/setup/accept/start" in js and "api/setup/accept/status" in js, "前端接线验收接口")
ok("btnAccept" in js and "btnAcceptReset" in js, "前端含验收按钮")
ok("api/media/proxy" in js, "前端用现有代理显示小图")
html = (Path(__file__).resolve().parent / "static_setup" / "index.html").read_text(encoding="utf-8")
ok("acceptResult" in html and "acceptBadge" in html, "第 4 步含验收 UI 容器")
css = (Path(__file__).resolve().parent / "static_setup" / "style.css").read_text(encoding="utf-8")
ok(".acceptresult .thumb img" in css, "含小图缩略图样式")
bat = (Path(__file__).resolve().parent / "build_exe.bat").read_text(encoding="utf-8")
ok("--hidden-import acceptance" in bat, "打包脚本含 acceptance 隐藏导入")
gi = (Path(__file__).resolve().parent / ".gitignore").read_text(encoding="utf-8")
ok("setup-state.json" in gi, "就绪标记已被 gitignore")

print("\n=== 结果：PASS %d / FAIL %d ===" % (PASS, FAIL))
sys.exit(1 if FAIL else 0)
