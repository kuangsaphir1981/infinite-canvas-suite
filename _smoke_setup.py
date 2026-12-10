"""首启向导冒烟：只读探测、能力矩阵、安装方式选项、内嵌页面路由。"""
from __future__ import annotations

import json
import socket
import sys
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import env_probe
import media_api
import server
import setup_wizard

P = F = 0


def ok(cond, msg):
    global P, F
    if cond:
        P += 1
        print("  OK  " + msg)
    else:
        F += 1
        print(" FAIL " + msg)


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


HEALTH = {
    "comfy_running": False, "queue_depth": 0, "download_queue_depth": 0,
    "hf_token": True,
    "active_models": {"image": "flux3-klein-nvfp4", "audio": "stable-audio-3-medium",
                      "speech": "qwen3-tts-1.7b", "video": "ltx25-distilled-nvfp4", "3d": None},
    "mesh_workers": {"triposg": {"ready": True, "running": False}, "trellis2": {"ready": False}},
    "hardware": {"name": "fake"}, "engine": {"engine": "comfyui", "ready": True},
}
MODELS = {
    "image": [{"id": "flux3-klein-nvfp4", "name": "FLUX 3 Klein", "installed": True,
               "runnable": True, "size_gb": 20.2, "license": "", "commercial_ok": False}],
    "upscale": [{"id": "seedvr2-7b-nvfp4", "name": "SeedVR2 7B", "installed": True, "runnable": True}],
    "video": [{"id": "ltx25-distilled-nvfp4", "name": "LTX 2.5", "installed": True, "runnable": True}],
    "video_upscale": [],
    "speech": [{"id": "qwen3-tts-1.7b", "name": "Qwen3 TTS", "installed": True, "runnable": True}],
    "audio": [{"id": "stable-audio-3-medium", "name": "Stable Audio 3", "installed": True, "runnable": True}],
    "3d": [],
}


def fake_http(url, timeout=None):
    if url.endswith("/api/health"):
        return HEALTH, None
    if "?kind=" in url:
        kind = url.split("?kind=", 1)[1]
        return {"models": MODELS.get(kind, [])}, None
    if url.endswith("/api/version"):
        return {"version": "fake"}, None
    return {}, None


def fake_port(port, host="127.0.0.1", timeout=0.35):
    return port in (8100, 8095, 8765)


# ---------------------------------------------------------------- ① 能力表与注册表一致
api_ids = {c["id"] for c in media_api.CAPABILITIES}
req_ids = {c["id"] for c in env_probe.CAPABILITY_REQUIREMENTS}
ok(api_ids == req_ids, "① 能力探测表覆盖全部 11 项媒体能力")
ok(len(req_ids) == 11, "① 能力数量固定为 11")

# ---------------------------------------------------------------- ② 模型归一化
norm = env_probe._normalize_models({"models": MODELS["image"]}, "image")
ok(len(norm) == 1 and norm[0]["id"] == "flux3-klein-nvfp4", "② dict 包裹的模型列表可归一化")
ok(env_probe._normalize_models([{"id": "x", "installed": False}], "image")[0]["installed"] is False,
   "② 未安装状态被保留")
ok(env_probe._normalize_models([{"name": "无 id"}], "image") == [], "② 无 id 的脏数据被丢弃")

# ---------------------------------------------------------------- ③ 能力矩阵
nvae = {"alive": True, "health": HEALTH, "active_models": HEALTH["active_models"],
        "models_by_kind": MODELS, "hf_token": True}
strata = {"alive": True}
matrix = env_probe.capability_matrix(nvae, strata, {"prompt_mode": "llm"})
states = {r["id"]: r["state"] for r in matrix["rows"]}
ok(states["image"] == "ready", "③ 已装且已激活的图像模型判定为就绪")
ok(states["restore"] == "ready", "③ 修复类模型不要求 active 字段")
ok(states["upscale_video"] == "missing_model", "③ 缺 RelayVSR 判定为缺模型")
ok(states["mesh"] == "missing_model", "③ worker 就绪但无 3D 模型仍判定为缺模型")
ok(states["textrestore"] == "ready", "③ 纯 CPU 能力不依赖模型分类")
ok(matrix["summary"]["ready"] == 9 and matrix["summary"]["missing_model"] == 2,
   "③ 模拟环境与本机实测一致：9 就绪 / 2 待补")

blocked = env_probe.capability_matrix({"alive": False, "models_by_kind": {}}, {"alive": False}, {})
ok(all(r["state"] == "blocked" for r in blocked["rows"]), "③ NVAI 离线时全部能力阻塞")
no_strata = env_probe.capability_matrix(nvae, {"alive": False}, {"prompt_mode": "llm"})
ok(no_strata["rows"][0]["state"] == "degraded", "③ Strata 缺失只降级不阻塞")
no_active = env_probe.capability_matrix(
    {"alive": True, "health": HEALTH, "active_models": {}, "models_by_kind": MODELS},
    {"alive": True}, {})
ok(no_active["rows"][0]["state"] == "need_activate", "③ 已装未激活判定为待激活")

# ---------------------------------------------------------------- ④ 完整报告（离线与在线）
real_http, real_port, real_pids = env_probe.http_json, env_probe.port_open, env_probe.listening_pids
try:
    env_probe.http_json, env_probe.port_open = fake_http, fake_port
    env_probe.listening_pids = lambda: {8100: ["111"], 8095: ["222"], 8765: ["333"]}
    report = env_probe.build_report({"nvae_base": "http://127.0.0.1:8100",
                                     "strata_base": "http://127.0.0.1:8095",
                                     "prompt_mode": "llm"})
    ok(report["nvae"]["alive"] and report["strata"]["alive"], "④ 在线报告识别两个服务")
    ok(report["nvae"]["hf_token"] is True, "④ HF token 状态来自 health")
    ok(report["self"]["pids"] == ["333"], "④ 本程序 PID 只读采集")
    ok(any("视频放大" in x for x in report["issues"]), "④ 问题清单包含缺失的视频放大模型")
    ok(any(a["id"] == "models" for a in report["next_actions"]), "④ 给出模型下载引导动作")
    ok(not any("Strata 未运行" in x for x in report["issues"]), "④ Strata 在线时无降级提示")

    env_probe.port_open = lambda *a, **k: False
    offline = env_probe.build_report({"prompt_mode": "llm"})
    ok(not offline["nvae"]["alive"] and offline["capabilities"]["summary"]["blocked"] == 11,
       "④ 离线报告不会抛异常且全部能力阻塞")
finally:
    env_probe.http_json, env_probe.port_open, env_probe.listening_pids = real_http, real_port, real_pids

# ---------------------------------------------------------------- ⑤ 安装方式选项
opts = setup_wizard.RUNTIME_OPTIONS
ids = {o["id"] for o in opts}
ok({"nvae", "strata", "hf", "mesh"} <= ids, "⑤ 四类运行时都有引导项")
ok({o["id"] for o in opts if o["auto"]["available"]} == {"nvae", "strata"},
   "⑤ M2：安装包可自动下载，token/3D 脚本仍需手动")
ok(any("install.ps1" in c for o in opts for c in o["commands"]), "⑤ 提供 NVAI 官方 PowerShell 安装命令")
ok(setup_wizard.MODEL_POLICY["owner"] == "全部模型下载委托 NVAI-open", "⑤ 模型下载策略为全委托 NVAI")

# ---------------------------------------------------------------- ⑥ 静态资源与路由
static = ROOT / "static_setup"
for name in ("index.html", "style.css", "app.js"):
    ok((static / name).is_file(), "⑥ 向导静态资源存在：" + name)
html = (static / "index.html").read_text(encoding="utf-8")
js = (static / "app.js").read_text(encoding="utf-8")
ok("引导补齐" in html and "downloadDir" in html, "⑥ 页面包含四步骨架与下载目录")
ok("api/setup/probe" in js and "api/setup/options" in js and "api/setup/download/" in js,
   "⑥ 前端请求探测、选项与下载接口")
ok('href="/setup"' in (ROOT / "static" / "index.html").read_text(encoding="utf-8"),
   "⑥ 主界面有环境向导入口")
ok("--hidden-import env_probe" in (ROOT / "build_exe.bat").read_text(encoding="utf-8"),
   "⑥ 打包脚本包含探测模块")

env_probe.http_json, env_probe.port_open = fake_http, fake_port
env_probe.listening_pids = lambda: {}
srv = ThreadingHTTPServer(("127.0.0.1", free_port()), server.Handler)
th = threading.Thread(target=srv.serve_forever, daemon=True)
th.start()
base = "http://127.0.0.1:%d" % srv.server_address[1]
try:
    for path in ("/setup", "/setup/app.js", "/setup/style.css"):
        with urllib.request.urlopen(base + path, timeout=5) as r:
            ok(r.status == 200 and len(r.read()) > 0, "⑥ 路由返回内容：" + path)
    with urllib.request.urlopen(base + "/api/setup/probe", timeout=5) as r:
        data = json.loads(r.read().decode("utf-8"))
    ok(data["capabilities"]["summary"]["ready"] == 9, "⑥ 探测接口返回能力矩阵")
    with urllib.request.urlopen(base + "/api/setup/options", timeout=5) as r:
        data2 = json.loads(r.read().decode("utf-8"))
    ok(len(data2["runtime_options"]) == 4, "⑥ 选项接口返回四类运行时")
    try:
        urllib.request.urlopen(base + "/api/setup/unknown", timeout=5)
        ok(False, "⑥ 未知向导接口返回 404")
    except urllib.error.HTTPError as e:
        ok(e.code == 404, "⑥ 未知向导接口返回 404")
finally:
    srv.shutdown()
    srv.server_close()
    th.join(timeout=3)
    env_probe.http_json, env_probe.port_open, env_probe.listening_pids = real_http, real_port, real_pids

print("\n结果：%d 通过 / %d 失败" % (P, F))
sys.exit(1 if F else 0)
