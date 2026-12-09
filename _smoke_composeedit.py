"""合成组 FLUX 3 双参考编辑式端到端冒烟：mock 网络，验证 run_nvai_job 提交的 gen。"""
import sys, types, threading, time
import server as s

captured = {}
state = {"poll": 0}

class FakeResp:
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def read(self): return b'{"job_id":"remote_1"}'

def fake_http_json(url, method="GET", body=None, timeout=10):
    if "/api/generate/image" in url and method == "POST":
        captured["gen"] = dict(body)
        return {"job_id": "remote_1"}
    if "/api/jobs/" in url:
        state["poll"] += 1
        if state["poll"] > 1:
            return {"status": "done", "asset_ids": ["a1"], "files": [], "progress": 100}
        return {"status": "running", "progress": 60, "state": "generating"}
    if "/api/assets/" in url:
        return {"url": "http://x/fake.png"}
    return {}

s.http_json = fake_http_json
s.ensure_workflow = lambda *a, **k: None
s.mark_step = lambda *a, **k: None
s.finish_workflow = lambda *a, **k: None
s.upload_image = lambda p, b: "asset_" + str(p).split("\\")[-1][:6]
s._save_result = lambda url, base, prefix="": "/fake/output.png"
s.strata_alive = lambda: False
s.append_snapshot_log = lambda *a, **k: None

cfg = {"nvae_base": "http://127.0.0.1:8100"}
jid = "testjob1"
s.JOBS[jid] = {"status": "queued", "request_snapshot": {"compose_style_edit": True}}
payload = {
    "prompt": "soft watercolor style, keep the first image character",
    "images": ["/fake/luffy.png"],
    "extra_refs": ["/fake/anchor.png"],
    "model": "flux3-klein-nvfp4",
    "width": 832, "height": 1216, "batch": 1,
    "negative": "", "ref_mode": "compose", "denoise": 0.7, "steps": None,
}
s.run_nvai_job(jid, cfg, payload)

g = captured["gen"]
print("gen reference_asset_ids:", g.get("reference_asset_ids"))
print("gen upsample_prompt:", g.get("upsample_prompt"))
print("gen model_id:", g.get("model_id"))
assert len(g.get("reference_asset_ids", [])) >= 2, "双参考未注入"
assert g.get("upsample_prompt") is True, "合成组编辑式必须开 upsampler"
assert g.get("model_id") == "flux3-klein-nvfp4"
assert "image_asset_id" not in g, "compose 不应走 img2img 单图路径"
print("run_nvai_job 合成组链路: PASS")
