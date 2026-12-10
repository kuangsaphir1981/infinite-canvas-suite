# -*- coding: utf-8 -*-
"""冒烟：多媒体无限画布（0.2 骨架）

覆盖：
1. 能力注册表 CAPABILITIES 完整（11 项、字段齐全、id 唯一、needs_input 仅输入型）
2. 画布存取：保存/读回一致；nodes 非列表 400；>2000 节点 400
3. 上传：multipart 解析成功、产物落 output/ 且 m_ 前缀、字节数一致、<100 字节拦截
4. 任务层：未知能力 400；合法能力提交返回 job_id；轮询可拿 done 与 files
5. 静态资源：/media 页面、/media/app.js、/media/style.css 200；目录穿越 404
6. 前端接线：app.js 含 submit/proxy/video/audio/mesh/pollJob 分支
7. 挂载隔离：server.py do_GET/do_POST 均转交 handle_media 且有 media module error 兜底
"""
import io
import json
import shutil
import subprocess
import sys
import tempfile
import time
import types
import uuid
from pathlib import Path
from urllib.parse import urlparse, urlencode

import server
import media_api

PASS = [0]
FAIL = [0]


def ok(cond, msg):
    if not cond:
        print("FAIL:", msg)
        FAIL[0] += 1
    else:
        print("ok:", msg)
        PASS[0] += 1


class FakeHandler:
    def __init__(self, headers=None):
        self.headers = headers or {}
        self.status = None
        self.body = None
        self.ctype = None

    def _json(self, obj, code=200):
        self.status = code
        self.body = obj

    def _send(self, code, data, ct):
        self.status = code
        self.body = data
        self.ctype = ct

    def _file(self, path, ct=None):
        self.status = 200
        self.body = Path(path).read_bytes()
        self.ctype = ct

    def _send_range(self, path, ct=None):
        self.status = 206 if (self.headers.get("Range") or "") else 200
        self.body = Path(path).read_bytes()
        self.ctype = ct


ROOT = Path(__file__).resolve().parent
TMP = tempfile.TemporaryDirectory()
TMPROOT = Path(TMP.name)
OUT = TMPROOT / "output"
OUT.mkdir(parents=True, exist_ok=True)

FAKE_SERVER = types.SimpleNamespace(
    ROOT=str(TMPROOT),
    OUTPUT=str(OUT),
    BUNDLE=str(ROOT),
    NVAI_BASE="http://127.0.0.1:8100",
    nvai_alive=lambda: True,
    load_config=lambda: {},
    parse_upload=server.parse_upload,
    sniff_ext=server.sniff_ext,
)


# ---------------------------------------------------------------- 1. 能力注册表
EXPECTED = {"image", "img2img", "restore", "facefix", "textrestore", "video",
            "img2video", "upscale_video", "speech", "audio", "mesh"}
ids = [c["id"] for c in media_api.CAPABILITIES]
ok(len(media_api.CAPABILITIES) == 11, "① 能力数 = 11")
ok(set(ids) == EXPECTED, "① 能力 id 集合正确")
ok(len(ids) == len(set(ids)), "① 能力 id 无重复")
ok(all(c.get("name") and c.get("kind") and c.get("endpoint") and c.get("timeout") for c in media_api.CAPABILITIES), "① 每项字段齐全")
ok(all(media_api._CAP.get(i) for i in ids), "① _CAP 索引覆盖全部能力")
inputs = {c["id"] for c in media_api.CAPABILITIES if c.get("needs_input")}
ok(inputs == {"img2img", "restore", "facefix", "textrestore", "img2video", "upscale_video", "mesh"}, "① needs_input 仅输入型能力")

# ---------------------------------------------------------------- 2. 画布存取
scene = {"v": 1, "viewport": {"x": 12, "y": 34, "scale": 1.5},
         "nodes": [{"id": "n1", "kind": "image", "x": 10, "y": 20, "w": 260,
                    "label": "测试", "path": "C:/tmp/x.png"}]}
h = FakeHandler()
media_api._save_canvas(h, json.dumps(scene).encode("utf-8"), FAKE_SERVER)
ok(h.status == 200 and h.body.get("count") == 1, "② 画布保存成功 count=1")
p = TMPROOT / "media-canvas.json"
ok(p.exists(), "② media-canvas.json 已落盘")
h2 = FakeHandler()
media_api._get_canvas(h2, FAKE_SERVER)
ok(h2.status == 200 and h2.body["nodes"][0]["id"] == "n1" and h2.body["viewport"]["scale"] == 1.5, "② 画布读回节点/视口一致")
h3 = FakeHandler()
media_api._save_canvas(h3, json.dumps({"nodes": "bad"}).encode("utf-8"), FAKE_SERVER)
ok(h3.status == 400 and "nodes" in (h3.body or {}).get("error", ""), "② nodes 非列表 400")
h4 = FakeHandler()
media_api._save_canvas(h4, json.dumps({"nodes": [{}] * 2001}).encode("utf-8"), FAKE_SERVER)
ok(h4.status == 400 and "2000" in (h4.body or {}).get("error", ""), "② >2000 节点 400")

# ---------------------------------------------------------------- 3. 上传
from PIL import Image  # noqa: E402

buf = io.BytesIO()
im = Image.new("RGB", (64, 64))
im.putdata([(i * 7 % 256, i * 13 % 256, i * 29 % 256) for i in range(64 * 64)])
im.save(buf, format="PNG")
png = buf.getvalue()
bnd = "----smoke" + uuid.uuid4().hex
mp = (("--%s\r\n" % bnd).encode()
      + b"Content-Disposition: form-data; name=\"file\"; filename=\"t.png\"\r\n"
      + b"Content-Type: image/png\r\n\r\n" + png + b"\r\n"
      + ("--%s--\r\n" % bnd).encode())
hu = FakeHandler({"Content-Type": "multipart/form-data; boundary=%s" % bnd})
media_api._upload(hu, mp, FAKE_SERVER)
ok(hu.status == 200 and hu.body.get("bytes") == len(png), "③ multipart 上传字节数一致")
mfile = Path(hu.body["path"])
ok(mfile.exists() and mfile.name.startswith("m_") and mfile.parent == OUT, "③ 产物落 output 且 m_ 前缀")
ok(mfile.read_bytes() == png, "③ 落盘内容与上传一致")
small = png[:50]
mp2 = (("--%s\r\n" % bnd).encode()
       + b"Content-Disposition: form-data; name=\"file\"; filename=\"s.png\"\r\n"
       + b"Content-Type: image/png\r\n\r\n" + small + b"\r\n"
       + ("--%s--\r\n" % bnd).encode())
hs = FakeHandler({"Content-Type": "multipart/form-data; boundary=%s" % bnd})
media_api._upload(hs, mp2, FAKE_SERVER)
ok(hs.status == 400 and "过小" in (hs.body or {}).get("error", ""), "③ <100 字节拦截")
ha = FakeHandler()
media_api._assets(ha, FAKE_SERVER)
ok(ha.status == 200 and any(a["name"].startswith("m_") for a in ha.body["assets"]), "③ assets 列表含 m_ 产物")

# ---------------------------------------------------------------- 4. 任务层
hbad = FakeHandler()
media_api._submit(hbad, json.dumps({"capability": "nope"}).encode("utf-8"), FAKE_SERVER)
ok(hbad.status == 400 and "未知能力" in (hbad.body or {}).get("error", ""), "④ 未知能力 400")


def _raises(fn):
    try:
        fn()
        return False
    except Exception:
        return True


# 各能力字段名不同，逐条锁定真实 NVAI schema（不能统一硬塞 image_asset_id）
bp = media_api._build_payload
ok(bp("image", {"prompt": "a cat"}, []) == {"prompt": "a cat"}, "④ image → {prompt}")
b = bp("img2img", {"prompt": "x"}, ["A1"])
ok(b.get("image_asset_id") == "A1" and b.get("denoise") == 0.72, "④ img2img → image_asset_id+denoise")
ok(_raises(lambda: bp("img2img", {"prompt": "x"}, [])), "④ img2img 缺图报错")
b = bp("restore", {}, ["A1"])
ok(b.get("image_asset_id") == "A1" and b.get("repair") is True and b.get("scale") == 2.0, "④ restore → image_asset_id")
ok(_raises(lambda: bp("restore", {}, [])), "④ restore 缺图报错")
b = bp("facefix", {}, ["A1", "A2"])
ok(b.get("asset_id") == "A1" and b.get("reference_asset_id") == "A2", "④ facefix → asset_id+reference_asset_id")
ok(_raises(lambda: bp("textrestore", {}, ["A1"])), "④ textrestore 缺参考图报错")
b = bp("textrestore", {}, ["A1", "A2"])
ok(b.get("asset_id") == "A1" and b.get("reference_asset_id") == "A2", "④ textrestore → 双图")
b = bp("video", {"prompt": "clip", "frames": 49}, ["A1"])
ok(b.get("prompt") == "clip" and b.get("image_asset_id") == "A1" and b.get("frames") == 49, "④ video → prompt+首帧")
b = bp("upscale_video", {}, ["A1"])
ok(b.get("asset_id") == "A1", "④ upscale_video → asset_id")
ok(_raises(lambda: bp("speech", {}, [])), "④ speech 缺文本报错")
ok(bp("speech", {"text": "你好"}, []).get("text") == "你好", "④ speech → text")
b = bp("audio", {"prompt": "雨声"}, [])
ok(b.get("prompt") == "雨声" and "seconds" not in b, "④ audio → prompt（其余走 NVAI 默认值，不硬塞）")
ok(_raises(lambda: bp("audio", {"prompt": ""}, [])), "④ audio 缺描述报错")
b = bp("mesh", {}, ["A1"])
ok(b.get("image_asset_id") == "A1", "④ mesh → image_asset_id")

_orig_run = media_api._run_job


def _fake_run(server_mod, jid, cap, payload):
    j = media_api.MJOBS.get(jid)
    if j:
        j["status"] = "done"
        j["stage"] = "done"
        j["files"] = ["/tmp/fake_out.png"]


media_api._run_job = _fake_run
try:
    hsub = FakeHandler()
    media_api._submit(hsub, json.dumps({"capability": "image", "params": {"prompt": "a cat"}, "inputs": []}).encode("utf-8"), FAKE_SERVER)
    ok(hsub.status == 200 and hsub.body.get("job_id"), "④ 合法能力提交返回 job_id")
    jid = hsub.body["job_id"]
    time.sleep(0.2)
    hj = FakeHandler()
    media_api.handle_media(hj, urlparse("/api/media/job?" + urlencode({"id": jid})), is_post=False, server=FAKE_SERVER)
    ok(hj.status == 200 and hj.body.get("status") == "done" and hj.body.get("files") == ["/tmp/fake_out.png"], "④ 轮询拿到 done + files")
finally:
    media_api._run_job = _orig_run

# ---------------------------------------------------------------- 5. 静态资源
hpage = FakeHandler()
media_api.handle_media(hpage, urlparse("/media"), is_post=False, server=FAKE_SERVER)
ok(hpage.status == 200 and b"<html" in hpage.body.lower(), "⑤ /media 页面 200")
hjs = FakeHandler()
media_api.handle_media(hjs, urlparse("/media/app.js"), is_post=False, server=FAKE_SERVER)
ok(hjs.status == 200 and b"/api/media/submit" in hjs.body, "⑤ /media/app.js 200 且内容正确")
hcss = FakeHandler()
media_api.handle_media(hcss, urlparse("/media/style.css"), is_post=False, server=FAKE_SERVER)
ok(hcss.status == 200 and hcss.body, "⑤ /media/style.css 200")
htrav = FakeHandler()
media_api.handle_media(htrav, urlparse("/media/../server.py"), is_post=False, server=FAKE_SERVER)
ok(htrav.status == 404, "⑤ 目录穿越 404")

# ---------------------------------------------------------------- 6. 前端接线
appjs = (ROOT / "static_media" / "app.js").read_text(encoding="utf-8")
for token in ("'/api/media/submit'", "'/api/media/proxy?url='", "kind === 'video'",
              "kind === 'audio'", "kind === 'mesh'", "function pollJob", "function saveSoon"):
    ok(token in appjs, "⑥ app.js 含 %s" % token)

# ---------------------------------------------------------------- 7. 挂载隔离
srv = (ROOT / "server.py").read_text(encoding="utf-8")
ok(srv.count("handle_media") >= 2, "⑦ server.py 两处转交 handle_media")
ok(srv.count("media module error") >= 2, "⑦ 两处均有 media module error 兜底")
ok('path.startswith("/api/media")' in srv and '"/media"' in srv, "⑦ 转发前缀正确")

# ---------------------------------------------------------------- 8. P2 视频
vform = {f["key"] for f in media_api._CAP["video"]["form"]}
ok({"width", "height", "frames", "fps", "quality", "motion_speed", "audio_prompt"} <= vform,
   "⑧ 文生视频参数表单含 7 项")
vfield = {f["key"]: f for f in media_api._CAP["video"]["form"]}
ok(vfield["width"]["min"] == 256 and vfield["height"]["min"] == 256
   and vfield["frames"]["min"] == 9 and vfield["fps"]["min"] == 1, "⑧ 尺寸/帧数/帧率下限与 NVAI 一致")
ok(vfield["quality"]["type"] == "select"
   and {o["value"] for o in vfield["quality"]["options"]} == {"standard", "full", "dfr"}, "⑧ quality 为字符串枚举(standard/full/dfr)")
# NVAI 422 校验错误必须透传具体字段，不能笼统报「未返回 job id」
err422 = {"detail": [{"loc": ["body", "height"], "msg": "Input should be greater than or equal to 256", "type": "greater_than_equal"}]}
emsg = media_api._nvai_error(err422)
ok("height" in emsg and "256" in emsg and "未返回" not in emsg, "⑧ 422 校验错误透传字段+阈值")
ok(media_api._nvai_error({"error": "boom"}) == "boom", "⑧ error 字段透传")
ok(media_api._CAP["img2video"].get("end_image") is True, "⑧ 图生视频标记首尾帧")
ok(media_api._CAP["upscale_video"].get("accept") == "video", "⑧ 视频放大接受视频输入")
ok(media_api._CAP["speech"].get("shared") and media_api._CAP["audio"].get("shared"), "⑧ 语音/音频共享节点形态")

# 视频参数下发：所有表单字段进 payload，文生视频不带首帧
b = bp("video", {"prompt": "海浪", "width": 640, "height": 384, "frames": 49,
                 "fps": 12, "quality": 0.8, "motion_speed": 1.2, "audio_prompt": "海风"}, [])
ok(all(b.get(k) == v for k, v in {"width": 640, "height": 384, "frames": 49, "fps": 12,
                                  "quality": 0.8, "motion_speed": 1.2, "audio_prompt": "海风"}.items())
   and "image_asset_id" not in b, "⑧ 文生视频参数全下发且无首帧")
ok(_raises(lambda: bp("img2video", {"prompt": "x"}, [])), "⑧ 图生视频缺首帧报错")
b = bp("img2video", {"prompt": "x"}, ["A1", "A2"])
ok(b.get("image_asset_id") == "A1" and b.get("end_image_asset_id") == "A2", "⑧ 图生视频双图→首/尾帧")

# Range 代理：本地产物走 _send_range（可拖进度），服务端含 206 响应实现
hprox = FakeHandler()
media_api._proxy(hprox, FAKE_SERVER, str(mfile))
ok(hprox.status == 200 and hprox.body == png, "⑧ 本地产物代理走 Range 分块方法")
ok("_send_range" in srv and "Content-Range" in srv and "bytes */" in srv, "⑧ server.py 含 206/416 Range 响应")

# 直接调用真实 Handler._send_range（不起服务），验证 206/416 与分块字节精确
class FakeRangeHandler:
    def __init__(self, headers=None):
        self.headers = headers or {}
        self.wfile = io.BytesIO()
        self.sent = []

    def send_response(self, code):
        self.sent.append(("code", code))

    def send_header(self, k, v):
        self.sent.append((k, v))

    def end_headers(self):
        pass

    def _json(self, obj, code=200):
        self.sent.append(("error", code, obj))

rh = FakeRangeHandler({"Range": "bytes=4-9"})
server.Handler._send_range(rh, mfile, "video/mp4")
ok(("code", 206) in rh.sent, "⑧ Range 请求返回 206")
ok(any(k == "Content-Range" and v == "bytes 4-9/%d" % mfile.stat().st_size
       for k, v in rh.sent if isinstance(k, str)), "⑧ Content-Range 头精确")
ok(rh.wfile.getvalue() == png[4:10], "⑧ 分块字节与原文件一致")
rh2 = FakeRangeHandler({"Range": "bytes=999999-"})
server.Handler._send_range(rh2, mfile, "video/mp4")
ok(("code", 416) in rh2.sent, "⑧ 越界 Range 返回 416")
rh3 = FakeRangeHandler({})
server.Handler._send_range(rh3, mfile, "video/mp4")
ok(("code", 200) in rh3.sent and rh3.wfile.getvalue() == png, "⑧ 无 Range 退化为 200 全量")

# 抽帧路由 + 真实 ffmpeg 端到端（生成 2 秒测试视频→抽帧→落盘 m_frame_*.png）
hframe_bad = FakeHandler()
media_api.handle_media(hframe_bad, urlparse("/api/media/frame"), is_post=False, server=FAKE_SERVER)
ok(hframe_bad.status == 400, "⑧ 抽帧缺 path 400")
ffmpeg = shutil.which("ffmpeg")
if ffmpeg:
    test_vid = OUT / "smoke_clip.mp4"
    rr = subprocess.run([ffmpeg, "-y", "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=10",
                         "-c:v", "libx264", "-pix_fmt", "yuv420p", str(test_vid)],
                        capture_output=True, timeout=60)
    ok(rr.returncode == 0 and test_vid.exists(), "⑧ ffmpeg 生成 2 秒测试视频")
    hf = FakeHandler()
    media_api.handle_media(hf, urlparse("/api/media/frame?" + urlencode({"path": str(test_vid), "t": "1"})),
                           is_post=False, server=FAKE_SERVER)
    ok(hf.status == 200 and hf.body.get("ok"), "⑧ 抽帧接口 200")
    fp = Path(hf.body.get("path", "")) if hf.body.get("path") else Path("none")
    ok(fp.exists() and fp.name.startswith("m_frame_") and fp.stat().st_size > 500, "⑧ 抽帧 PNG 落盘且非空")
else:
    ok(False, "⑧ 系统 ffmpeg 可用（抽帧前置条件）")

# ---------------------------------------------------------------- 9. P3 语音/音频
sf = {f["key"]: f for f in media_api._CAP["speech"]["form"]}
af = {f["key"]: f for f in media_api._CAP["audio"]["form"]}
ok({"voice", "voice_text", "language", "model_id", "seed"} <= set(sf), "⑨ 语音表单含 5 项(对齐 GenerateSpeechRequest)")
ok(sf["language"]["type"] == "select" and
   {o["value"] for o in sf["language"]["options"]} == {"auto", "de", "en", "fr", "es", "it", "pt", "ru", "zh", "ja", "ko"},
   "⑨ 语音语言枚举与 NVAI 一致")
ok(media_api._CAP["speech"].get("accept") == "audio", "⑨ 语音支持上传声音参考")
ok({"seconds", "bpm", "time_signature", "key_scale", "lyrics", "negative_prompt", "steps", "cfg"} <= set(af),
   "⑨ 音频表单含核心字段(对齐 GenerateAudioRequest)")
ok(af["seconds"]["max"] == 300 and af["bpm"]["min"] == 40 and af["bpm"]["max"] == 240, "⑨ 音频参数范围与 NVAI 一致")
# payload 白名单：合法字段透传；非法字段不下发；声音克隆 asset 落 voice_asset_id
b = bp("speech", {"text": "你好", "language": "zh", "voice": "alloy", "seed": 7, "bogus": "x"}, ["V1"])
ok(b.get("text") == "你好" and b.get("voice_asset_id") == "V1" and b.get("language") == "zh"
   and b.get("seed") == 7 and "bogus" not in b, "⑨ 语音 payload 白名单+声音克隆")
b = bp("audio", {"prompt": "雨声", "seconds": 30, "bpm": 120, "time_signature": "4", "key_scale": "C major", "junk": 1}, [])
ok(b.get("seconds") == 30 and b.get("bpm") == 120 and b.get("key_scale") == "C major"
   and "junk" not in b, "⑨ 音频 payload 白名单")
ok(all(bp("audio", {"prompt": "x", "seconds": s}, [])["seconds"] == s for s in (1, 300)), "⑨ 音频时长上下限可用")

# 前端接线：动态表单 + 抽帧按钮 + 音频波形
for token in ("compParams", "dataset.key", "frame-btn", "/api/media/frame", "currentTime",
              "drawWave", "decodeAudioData", "canvas.wave" if False else "className = 'wave'", "accept"):
    ok(token in appjs, "⑧ app.js 含 %s" % token)
ok("f.wide" in appjs and "c.accept === 'audio'" in appjs, "⑨ 前端支持 wide 字段与音频上传")
html = (ROOT / "static_media" / "index.html").read_text(encoding="utf-8")
ok('id="compParams"' in html and 'id="compFileLabel"' in html, "⑧ index.html 含动态表单容器")

TMP.cleanup()
print("\n==== _smoke_media: %d passed, %d failed ====" % (PASS[0], FAIL[0]))
sys.exit(1 if FAIL[0] else 0)
