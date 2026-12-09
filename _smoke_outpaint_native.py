"""验证 NVAI 原生 outpaint 集成：gen 字典须含 image_asset_id + outpaint + FLUX3 + upsampler。"""
import server as s

captured = {}

def fake_http_json(url, method="GET", body=None, headers=None, timeout=20):
    if "/api/generate/image" in url:
        captured["gen"] = body
        return {"job_id": "test_job"}
    if "/api/jobs/" in url:
        # 第一次 running，第二次 done
        n = captured.get("polls", 0)
        captured["polls"] = n + 1
        if n == 0:
            return {"status": "running", "stage": "Step 1/16", "progress": 0.1}
        return {"status": "done", "stage": "done", "progress": 1.0,
                "files": ["out.png"], "asset_ids": ["ast_out"]}
    return {}

orig_http = s.http_json
orig_upload = s.upload_image
orig_workflow = s.ensure_workflow
orig_mark = s.mark_step
orig_finish = s.finish_workflow
s.http_json = fake_http_json
s.upload_image = lambda p, base: "ast_src_123"
s.ensure_workflow = lambda *a, **k: None
s.mark_step = lambda *a, **k: None
s.finish_workflow = lambda *a, **k: None

try:
    s.JOBS["test_job"] = {"status": "queued", "request_snapshot": {"effective_generation": {}}}
    payload = {
        "prompt": "Extend seamlessly beyond all edges, keep center pixel-identical",
        "images": ["src.png"],
        "extra_refs": [],
        "ref_mode": "outpaint",
        "outpaint": [128, 200, 128, 200],
        "model": "flux3-klein-nvfp4",
        "width": 1024, "height": 1024, "batch": 1,
        "denoise": 0.45, "steps": None,
    }
    s.run_nvai_job("test_job", s.load_config(), payload)
    gen = captured["gen"]
    print("gen outpaint:", gen.get("outpaint"))
    print("gen image_asset_id:", gen.get("image_asset_id"))
    print("gen model_id:", gen.get("model_id"))
    print("gen upsample_prompt:", gen.get("upsample_prompt"))
    print("gen has size:", "width" in gen, "height" in gen)

    assert gen.get("image_asset_id") == "ast_src_123", "原图未作底图"
    assert gen.get("outpaint") == [128, 200, 128, 200], "四边扩展量错误"
    assert "flux3" in gen.get("model_id", ""), "模型非 FLUX 3"
    assert gen.get("upsample_prompt") is True, "upsampler 未打开"
    assert "reference_asset_ids" not in gen, "不应走软参考"
    assert "width" not in gen and "height" not in gen, "尺寸应由 NVAI 按原图+四边自动算"
    print("RESULT: ALL-PASS")
finally:
    s.http_json = orig_http
    s.upload_image = orig_upload
    s.ensure_workflow = orig_workflow
    s.mark_step = orig_mark
    s.finish_workflow = orig_finish
