# -*- coding: utf-8 -*-
"""冒烟：composer「∅ 无强制画风」（style=None）端到端不注入 365 画风文字。

覆盖：
1. generate_prompt_template(style=None, compose)：无 "Style (HIGHEST PRIORITY)"、无 reference/traits，
   含 "No fixed named art style"（画风交给参考图）
2. generate_prompt_template(style=None, none 纯文生图)：走兜底自然画风描述，仍无 365 文字
3. generate_prompt_template(style=dict)：仍注入 365 画风（回归保护，普通出图不变）
4. build_llm_prompt(style=None)：无 "Art style to apply (HIGHEST PRIORITY)"，含 "No fixed named art style"
5. build_llm_prompt(style=dict)：仍注入 "Art style to apply (HIGHEST PRIORITY)"
6. run_prompt_job 用 style=None 不抛错（mock strata_chat），prompt job 落 done
7. /api/prompt 解析：空 style → None；未知编号 → ValueError（HTTP 400）
8. compose 保人换风：style=None + enforce_compose_style_edit 后，prompt 只剩锚点取画风一条指令，
   不再出现 365 文字与锚点打架
"""
import sys
import server

PASS = [0]
FAIL = [0]


def ok(cond, msg):
    if not cond:
        print("FAIL:", msg)
        FAIL[0] += 1
    else:
        print("ok:", msg)
        PASS[0] += 1


STYLE = {"number": "FA-001", "group": "FA", "reference": "Gemma Correll",
         "generation_name": "Playful Deadpan Doodle",
         "traits": "松散黑线、怪萌人物；避免统一的可爱微笑。"}

# 1) 模板 + style=None + compose
p, src = server.generate_prompt_template(None, "路飞在打拳", "", "2:3", True, "compose")
ok("Style (HIGHEST PRIORITY)" not in p, "① 无 365 画风 HIGHEST PRIORITY 文字")
ok("Gemma Correll" not in p, "① 不含 reference 艺术家名")
ok("Core style traits" not in p, "① 不含 traits 行")
ok("No fixed named art style" in p, "① 有「画风交给参考图」声明")
ok("first image" in p, "① compose 参考规则仍在")
ok(src == "template", "① source=template")

# 2) 模板 + style=None + 纯文生图（无参考）
p2, _ = server.generate_prompt_template(None, "寒梅", "", "1:1", False, "none")
ok("Style (HIGHEST PRIORITY)" not in p2, "② 纯文生图也无 365 文字")
ok("No fixed named art style" not in p2 or "hand-crafted" in p2, "② 纯文生图走自然画风兜底")

# 3) 模板 + 具体画风（回归保护）
p3, _ = server.generate_prompt_template(STYLE, "路飞", "", "2:3", True, "compose")
ok("Style (HIGHEST PRIORITY): Playful Deadpan Doodle" in p3, "③ 具体画风仍注入 365 画风")
ok("Gemma Correll" in p3, "③ 具体画风仍含 reference")

# 4) LLM 构造器 + style=None
m = server.build_llm_prompt(None, "路飞打拳", "", "2:3", {}, "compose")
ok("Art style to apply (HIGHEST PRIORITY)" not in m, "④ LLM 构造器无 365 画风指令")
ok("No fixed named art style" in m, "④ LLM 构造器有「画风来自参考图」指令")

# 5) LLM 构造器 + 具体画风（回归保护）
m2 = server.build_llm_prompt(STYLE, "路飞", "", "2:3", {}, "compose")
ok("Art style to apply (HIGHEST PRIORITY): Playful Deadpan Doodle" in m2, "⑤ LLM 具体画风仍注入")

# 6) run_prompt_job 用 style=None（template 模式，不触网）
pid = "smoke_nostyle"
server.PROMPT_JOBS[pid] = {"status": "running", "updated": __import__("time").time(),
                           "prompt": "", "source": ""}
server.reset_workflow(use_llm=False)
server.run_prompt_job(pid, {}, None, {
    "mode": "template", "theme": "路飞在打拳", "extra": "", "ratio": "2:3",
    "reference": True, "ref_mode": "compose", "identity": "", "signature": "",
})
job = server.PROMPT_JOBS[pid]
ok(job["status"] == "done", "⑥ run_prompt_job(style=None) 落 done")
ok("Style (HIGHEST PRIORITY)" not in job.get("prompt", ""), "⑥ 最终 prompt 无 365 画风")

# 7) /api/prompt 解析逻辑（直接复刻路由里的解析片段验证）
styles = {s["number"]: s for s in server.load_styles()}
for raw, want_none in (("", True), ("   ", True)):
    snum = (raw or "").strip()
    st = styles.get(snum) if snum else None
    ok(st is None, f"⑦ 空 style({raw!r}) 解析为 None")
try:
    snum = "ZZ-999".strip()
    st = styles.get(snum) if snum else None
    if snum and not st:
        raise ValueError("未知画风编号")
    ok(False, "⑦ 未知编号应报错")
except ValueError:
    ok(True, "⑦ 未知画风编号抛错（HTTP 400）")

# 8) 合成组：style=None + 保人换风后，全 prompt 只有锚点取画风一条画风指令
p8, _ = server.generate_prompt_template(None, "路飞", "", "2:3", True, "compose")
p8 = server.enforce_compose_style_edit(p8, True)
ok("EDIT MODE" in p8, "⑧ 合成组编辑式指令已钉入")
ok("Gemma Correll" not in p8 and "Style (HIGHEST PRIORITY)" not in p8,
   "⑧ 全 prompt 无 365 文字画风与锚点打架")
ok("No fixed named art style" in p8 and "SECOND image as a STYLE-ONLY" in p8,
   "⑧ 画风来源单一：只从锚点取画风")

print(f"\nRESULT: {PASS[0]} pass, {FAIL[0]} fail")
sys.exit(1 if FAIL[0] else 0)
