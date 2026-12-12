"""Build the static 三国杀 DIY 武将图鉴 site.

    python build.py                      # characters/ -> site/
    python build.py --src ../characters --out site --force

Input : sgsshap card exports, one ``*.json`` + same-named ``*.png`` per card.
Output: a dependency-free static site (any static host / GitHub Pages / Vercel):
    site/index.html                      list page (client-side search + filters)
    site/generals/<slug>/index.html      one pre-rendered page per card
    site/data/generals.json              data used by the list page
    site/table/index.html                live table; --api is the server it talks to
    site/data/lines.json                 voice lines for the live table (from lines/lines.json, optional)
    site/data/bgm.json                   background music for the live table (from bgm/bgm.json, optional)
    site/img/{thumb,card}/<slug>.webp    resized card images
"""
from __future__ import annotations

import argparse
import hashlib
import html
import json
import re
import shutil
import sys
from collections import defaultdict
from pathlib import Path

from PIL import Image
from pypinyin import Style, lazy_pinyin, pinyin

ROOT = Path(__file__).resolve().parent
TEMPLATES = ROOT / "templates"
STATIC = ROOT / "static"
TOOLS = ROOT / "tools"
LINES = ROOT / "lines" / "lines.json"
BGM = ROOT / "bgm" / "bgm.json"

KINGDOMS = {
    "WEI": ("wei", "魏"),
    "SHU": ("shu", "蜀"),
    "WU": ("wu", "吴"),
    "QUN": ("qun", "群"),
    "JIN": ("jin", "晋"),
    "SHEN": ("shen", "神"),
}
KINGDOM_ORDER = ["wei", "shu", "wu", "qun", "jin", "shen"]
SKILLCARD_MARKERS = ("技能卡", "技能池")
THUMB_W, CARD_W = 480, 900


# --------------------------------------------------------------------------- text

def esc(s: str) -> str:
    return html.escape(s or "", quote=True)


def render_desc(raw: str) -> str:
    """sgsshap skill text -> safe HTML. Only <b>, <i> and <full> survive; 【牌名】 is styled."""
    s = html.escape(raw or "", quote=False)
    s = re.sub(r"&lt;(/?)(b|i)&gt;", r"<\1\2>", s)
    s = re.sub(r"&lt;full&gt;(.*?)&lt;/full&gt;", r'<span class="fw">\1</span>', s)
    s = re.sub(r"&lt;/?[a-zA-Z][^&]*?&gt;", "", s)          # any other tag: drop
    s = re.sub(r"(【[^】\n]{1,12}】)", r'<span class="card-ref">\1</span>', s)
    s = re.sub(r"(「[^」\n]{1,12}」)", r'<span class="mark-ref">\1</span>', s)
    return s.replace("\n", "<br>")


def plain(raw: str) -> str:
    return re.sub(r"<[^>]+>", "", raw or "").replace("\n", " ").strip()


def skill_tags(raw: str) -> list[str]:
    """Leading bold keywords that end in 技 (锁定技, 限定技, 阵法技，锁定技 ...)."""
    tags: list[str] = []
    for chunk in re.findall(r"<b>(.*?)</b>", raw or ""):
        for part in re.split(r"[，,、\s]+", chunk):
            if part.endswith("技") and 2 <= len(part) <= 4 and part not in tags:
                tags.append(part)
    return tags


def py_full(s: str) -> list[str]:
    return [p for p in lazy_pinyin(s, errors="ignore") if p.isalpha()]


def py_initials(s: str) -> str:
    return "".join(p[0] for p in lazy_pinyin(s, style=Style.FIRST_LETTER, errors="ignore") if p and p[0].isalpha())


def clean_name(s: str) -> str:
    return re.sub(r"\d+$", "", (s or "").strip())


def glob_escape(s: str) -> str:
    return re.sub(r"([\[\]*?])", r"[\1]", s)


# --------------------------------------------------------------------------- load

def parse_filename(stem: str) -> dict:
    """老UI.QUN004.率盟伐董.袁绍技能池 -> template, code, title, tail."""
    parts = stem.split(".")
    tail = parts[-1] if parts else stem
    code = parts[1] if len(parts) > 2 else ""
    title = parts[2] if len(parts) > 3 else ""
    return {"code": code, "title": title, "tail": tail}


def load_overrides() -> dict:
    p = ROOT / "overrides.json"
    if not p.exists():
        return {}
    return {k: v for k, v in json.loads(p.read_text(encoding="utf-8")).items() if not k.startswith("_")}


def load_cards(src: Path) -> list[dict]:
    overrides = load_overrides()
    cards = []
    for jf in sorted(src.glob("*.json")):
        # an override key may be folder-qualified to target one copy of a duplicated card
        if (overrides.get(f"{src.name}/{jf.stem}", {}).get("skip")
                or overrides.get(jf.stem, {}).get("skip")):
            continue
        try:
            d = json.loads(jf.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError) as e:
            print(f"  ! skip {jf.name}: {e}", file=sys.stderr)
            continue
        b = d.get("baseInfo") or {}
        fn = parse_filename(jf.stem)
        tail = fn["tail"]

        is_skillcard = any(m in tail for m in SKILLCARD_MARKERS)
        if is_skillcard:
            # 李傕郭汜技能卡飞熊军 -> owner 李傕郭汜, label 飞熊军 ; 袁绍技能池 -> 袁绍, 技能池
            m = re.match(r"(.*?)(技能卡|技能池)(.*)", tail)
            owner = clean_name(m.group(1)) if m else clean_name(b.get("name"))
            label = (m.group(3) or m.group(2)) if m else "技能卡"
            name = clean_name(b.get("name")) or owner
            display = owner if name in (owner, "") else f"{owner}·{name}"
        else:
            owner, label = "", ""
            name = clean_name(b.get("name")) or clean_name(tail)
            display = name

        kingdom_key, kingdom_name = KINGDOMS.get((b.get("kingdom") or "").upper(), ("qun", "群"))
        code = fn["code"] or (b.get("legendId") or "").replace(" ", "")
        title = (b.get("title") or fn["title"] or "").strip()
        m = re.search(r"Illustration[:：]\s*(.+)$", b.get("copyright") or "")
        illustrator = m.group(1).strip() if m else ""

        skills = []
        for s in b.get("skills") or []:
            raw = s.get("desc") or ""
            skills.append({
                "name": (s.get("name") or "").strip(),
                "html": render_desc(raw),
                "text": plain(raw),
                "tags": skill_tags(raw),
                "derived": bool(s.get("derivedFlag")),
            })
        tags = []
        for s in skills:
            tags += [t for t in s["tags"] if t not in tags]
        ov = overrides.get(jf.stem, {})
        # a 技能卡 can print 主公技 (袁绍技能池, 界荀彧·匡祚) but is not itself a lord to pick
        lord = not is_skillcard and (bool(b.get("masterFlag")) or "主公技" in tags or bool(ov.get("lord")))

        png = jf.with_suffix(".png")
        if not png.exists():
            # the image may carry a version prefix the JSON lacks: 恤下媲子.吴懿.json + 恤下媲子.谋吴懿.png
            # match on the bare name so a prefix on either side still pairs up:
            # 恤下媲子.吴懿.json + 恤下媲子.谋吴懿.png, and 君临即位.谋孙休.json + 君临即位.孙休.png
            head = jf.stem[: len(jf.stem) - len(tail)]
            alts = [p for p in src.glob(f"{glob_escape(head)}*.png")
                    if name and clean_name(p.stem[len(head):]).endswith(name)]
            if len(alts) == 1:
                png = alts[0]
                prefix = png.stem[len(head):-len(tail)]
                if not is_skillcard and prefix:
                    display = prefix + name   # name stays bare so versions still group together
        # 鸿谋翼远.谋鲁肃.json whose JSON name is just 鲁肃 -> prefix 谋
        tail_name = clean_name(tail)
        file_prefix = (tail_name[: -len(name)]
                       if not is_skillcard and name and tail_name.endswith(name) else "")
        prefix = (ov.get("prefix") or (b.get("namePrefix") or "") or file_prefix).strip()
        if prefix and not is_skillcard and not display.startswith(prefix):
            display = prefix + name
        cards.append({
            "file": jf.name,
            "png": png if png.exists() else None,
            "kind": "skillcard" if is_skillcard else "general",
            "name": name,
            "display": display,
            "owner": owner,
            "label": label,
            "title": title,
            "code": code,
            "kingdom": kingdom_key,
            "kingdomName": kingdom_name,
            "hp": int(b.get("hp") or 0),
            "maxHp": int(b.get("maxHp") or 0),
            "shield": int(b.get("shield") or 0),
            "lord": lord,
            "illustrator": illustrator,
            "quote": (b.get("quote") or "").strip(),
            "skills": skills,
            "tags": tags,
        })
    return cards


# --------------------------------------------------------------------------- link

def assign_slugs(cards: list[dict]) -> None:
    seen: dict[str, int] = defaultdict(int)
    for c in cards:
        base = "-".join(py_full(c["owner"] or c["name"])) or "wu-jiang"
        # 袁绍技能池 -> yuan-shao-jnc ; 李傕郭汜技能卡飞熊军 -> li-jue-guo-si-fxj
        suffix = py_initials(c["label"] if c["kind"] == "skillcard" else c["title"])
        slug = f"{base}-{suffix}" if suffix else base
        seen[slug] += 1
        c["slug"] = slug if seen[slug] == 1 else f"{slug}-{seen[slug]}"


def link_cards(cards: list[dict]) -> None:
    """variants = other generals sharing code+name; skill cards hang off their owner."""
    by_code_name: dict[tuple, list[dict]] = defaultdict(list)
    by_name: dict[str, list[dict]] = defaultdict(list)
    for c in cards:
        if c["kind"] == "general":
            by_code_name[(c["code"], c["name"])].append(c)
            by_name[c["name"]].append(c)
    by_code: dict[str, list[dict]] = defaultdict(list)
    for c in cards:
        if c["kind"] == "general":
            by_code[c["code"]].append(c)
    for c in cards:
        c["variants"], c["skillcards"], c["parents"] = [], [], []
        c["derived"], c["derived_of"] = [], []
    for c in cards:
        if c["kind"] == "general":
            c["variants"] = [o["slug"] for o in by_code_name[(c["code"], c["name"])] if o is not c]
            # QUN005A / QUN005B are 颜良 and 文丑 derived from QUN005 颜良&文丑
            m = re.match(r"^([A-Za-z]+\d+)[A-Za-z]$", c["code"])
            if m:
                for o in by_code.get(m.group(1), []):
                    c["derived_of"].append(o["slug"])
                    o["derived"].append(c["slug"])
        else:
            same_code = [o for o in cards if o["kind"] == "general" and o["code"] == c["code"]]
            owners = [o for o in same_code if o["name"] == c["owner"]] or by_name.get(c["owner"], []) or same_code
            c["parents"] = [o["slug"] for o in owners]
            for o in owners:
                o["skillcards"].append(c["slug"])


def search_fields(c: dict) -> dict:
    names = [c["display"], c["name"], c["owner"], c["title"]]
    py = " ".join("".join(py_full(n)) for n in names if n)
    ini = " ".join(py_initials(n) for n in names if n)
    skill_py = " ".join("".join(py_full(s["name"])) + " " + py_initials(s["name"]) for s in c["skills"])
    # voice input aligns the transcript syllable by syllable, so it needs the boundaries
    # the concatenated "py" throws away; the full display name comes first, bare name next
    syl: list[str] = []
    for n in (c["display"], c["name"], c["owner"]):
        s = " ".join(py_full(n or ""))
        if s and s not in syl:
            syl.append(s)
    return {"py": py, "ini": ini, "spy": skill_py,
            "sy": "|".join(syl), "ty": " ".join(py_full(c["title"]))}


# --------------------------------------------------------------------------- output

def make_images(cards: list[dict], out: Path, force: bool) -> None:
    live = {c["slug"] for c in cards}
    for sub in ("thumb", "card"):
        (out / "img" / sub).mkdir(parents=True, exist_ok=True)
        for f in (out / "img" / sub).glob("*.webp"):
            if f.stem not in live:
                f.unlink()

    # remember which file each image came from: switching a card to a same-named PNG in
    # another source folder changes nothing about mtimes, but must still re-encode
    mpath = out / "img" / "manifest.json"
    try:
        manifest = json.loads(mpath.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        manifest = {}
    fresh: dict[str, list] = {}
    for i, c in enumerate(cards, 1):
        if not c["png"]:
            c["img"] = None
            continue
        c["img"] = True
        targets = [(out / "img" / "thumb" / f"{c['slug']}.webp", THUMB_W, 78),
                   (out / "img" / "card" / f"{c['slug']}.webp", CARD_W, 85)]
        st = c["png"].stat()
        stamp = [str(c["png"]), int(st.st_mtime), st.st_size]
        fresh[c["slug"]] = stamp
        if not force and manifest.get(c["slug"]) == stamp and all(t.exists() for t, _, _ in targets):
            continue
        with Image.open(c["png"]) as im:
            im = im.convert("RGB")
            for path, w, q in targets:
                h = round(im.height * w / im.width)
                im.resize((w, h), Image.LANCZOS).save(path, "WEBP", quality=q, method=6)
        print(f"  img {i}/{len(cards)} {c['slug']}")
    mpath.write_text(json.dumps(fresh, ensure_ascii=False, indent=0), encoding="utf-8")


def load_signature_cards(idx_by_name: dict) -> list[dict]:
    """武将专属牌 from cards.json, resolved to the generals that own them."""
    p = ROOT / "cards.json"
    if not p.exists():
        return []
    out = []
    for c in json.loads(p.read_text(encoding="utf-8")).get("cards", []):
        c["slugs"] = [idx_by_name[o]["slug"] for o in c.get("owners", []) if o in idx_by_name]
        missing = [o for o in c.get("owners", []) if o not in idx_by_name]
        if missing:
            print(f"  ! cards.json: 专属牌「{c['name']}」找不到武将 {missing}", file=sys.stderr)
        out.append(c)
    return out


SIG_W = 560


def make_sig_images(cards: list[dict], out: Path) -> None:
    d = out / "img" / "sig"
    d.mkdir(parents=True, exist_ok=True)
    live = set()
    for c in cards:
        name = c.get("img")
        src = ROOT / "cardimg" / f"{name}.png" if name else None
        dest = d / f"{name}.webp" if name else None
        if name and not src.exists() and dest.exists():
            live.add(name)  # no source here, but an already published picture: keep it
            continue
        if not name or not src.exists():
            c["img"] = ""
            continue
        live.add(name)
        if dest.exists() and dest.stat().st_mtime >= src.stat().st_mtime:
            continue
        with Image.open(src) as im:
            im = im.convert("RGB")
            h = round(im.height * SIG_W / im.width)
            im.resize((SIG_W, h), Image.LANCZOS).save(dest, "WEBP", quality=82, method=6)
    for f in d.glob("*.webp"):
        if f.stem not in live:
            f.unlink()


# --------------------------------------------------------------------------- 更新 page

UPDATE_DAYS = 31        # window shown on the 更新 page
MAJOR_RATIO = 0.9       # a skill whose text similarity falls below this counts as a major rework
DATA_PATH = "site/data/generals.json"


def _git(*args: str) -> str:
    import subprocess
    r = subprocess.run(["git", *args], cwd=ROOT, capture_output=True)
    return r.stdout.decode("utf-8") if r.returncode == 0 else ""


def _skill_map(data: dict) -> dict:
    return {c["slug"]: c for c in data.get("cards", []) if c.get("kind", "general") == "general"}


def _plain(t: str) -> str:
    """skill text without markup, whitespace and punctuation -- what decides whether a change is real"""
    t = re.sub(r"<[^>]+>", "", t or "")
    return re.sub(r"[\s，,。.；;：:、“”\"'「」〖〗【】()（）！!？?]", "", t)


def collect_updates(now: dict, days: int = UPDATE_DAYS) -> list[dict]:
    """New generals and skill reworks in the last `days` days, read from the git history of the
    published data file; `now` is the data being built (may be ahead of the last commit)."""
    import difflib
    from datetime import date
    head = _git("log", "-1", f"--before={days} days ago", "--format=%H", "--", DATA_PATH).strip()
    revs = [l.split() for l in _git("log", f"--since={days} days ago", "--format=%H %ad",
                                     "--date=short", "--", DATA_PATH).splitlines() if l.strip()][::-1]
    if not head:
        return []
    def load(rev):
        try:
            return _skill_map(json.loads(_git("show", f"{rev}:{DATA_PATH}")))
        except ValueError:
            return {}
    base = load(head)
    base_keys = {(c["name"], c["title"]) for c in base.values()}
    today = date.today().isoformat()
    # date of the last real change of each general (and of its first appearance)
    last_change: dict[str, str] = {}
    first_seen: dict[str, str] = {}
    prev = base
    for rev, d in revs + [("now", today)]:
        cur = _skill_map(now) if rev == "now" else load(rev)
        if not cur:
            continue
        for slug, c in cur.items():
            p = prev.get(slug)
            if p is None and slug not in base:
                first_seen.setdefault(slug, d)
            if p is None or {k["n"]: _plain(k["t"]) for k in p["skills"]} != {k["n"]: _plain(k["t"]) for k in c["skills"]}:
                last_change[slug] = d
        prev = cur
    out = []
    for slug, c in _skill_map(now).items():
        if slug not in last_change:
            continue
        b = base.get(slug)
        if b is None:
            if (c["name"], c["title"]) in base_keys:
                continue  # only the slug changed
            out.append({"slug": slug, "date": first_seen.get(slug, last_change[slug]), "kind": "new", "card": c, "skills": []})
            continue
        old = {k["n"]: k["t"] for k in b["skills"]}
        new = {k["n"]: k["t"] for k in c["skills"]}
        diffs, major = [], False
        for n, t in new.items():
            if n not in old:
                diffs.append({"n": n, "state": "added", "old": "", "new": t, "ratio": 0.0})
                major = True
            elif _plain(old[n]) != _plain(t):
                r = difflib.SequenceMatcher(None, _plain(old[n]), _plain(t)).ratio()
                diffs.append({"n": n, "state": "changed", "old": old[n], "new": t, "ratio": r})
                major |= r < MAJOR_RATIO
        for n, t in old.items():
            if n not in new:
                diffs.append({"n": n, "state": "removed", "old": t, "new": "", "ratio": 0.0})
                major = True
        if diffs:
            out.append({"slug": slug, "date": last_change[slug], "kind": "major" if major else "minor",
                        "card": c, "skills": diffs})
    out.sort(key=lambda u: (u["date"], u["kind"] == "new"), reverse=True)
    return out


def _inline_diff(old: str, new: str) -> str:
    import difflib
    a, b = re.sub(r"<[^>]+>", "", old), re.sub(r"<[^>]+>", "", new)
    parts = []
    for op, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if op == "equal":
            parts.append(esc(a[i1:i2]))
        else:
            if i2 > i1:
                parts.append(f"<del>{esc(a[i1:i2])}</del>")
            if j2 > j1:
                parts.append(f"<ins>{esc(b[j1:j2])}</ins>")
    return "".join(parts)


def render_updates_page(updates: list[dict], idx: dict, out: Path) -> tuple[str, str]:
    def head(u):
        c = u["card"]
        s = u["slug"]
        disp = idx.get(s, {}).get("display", c["name"])
        pic = (f'<a class="sig-pic" href="../generals/{s}/"><img src="../img/thumb/{s}.webp" alt="{esc(disp)}" '
               f'loading="lazy" decoding="async"></a>' if (out / "img" / "thumb" / f"{s}.webp").exists() else "")
        badge = {"new": ("upd-new", "新武将"), "major": ("upd-major", "技能重做"), "minor": ("upd-minor", "小改")}[u["kind"]]
        h = (f'<h3><a href="../generals/{s}/">{esc(disp)}</a><small>「{esc(c["title"])}」 · {u["date"]}</small>'
             f'<span class="upd-badge {badge[0]}">{badge[1]}</span></h3>')
        return pic, h

    rows = []
    for u in [u for u in updates if u["kind"] != "minor"]:
        pic, h = head(u)
        if u["kind"] == "new":
            body = "".join(f'<p><b class="upd-skill">【{esc(k["n"])}】</b>{render_desc(k["t"])}</p>' for k in u["card"]["skills"])
        else:
            items = []
            for k in u["skills"]:
                if k["state"] == "added":
                    items.append(f'<p><b class="upd-skill">【{esc(k["n"])}】</b><span class="upd-tag">新增</span>{render_desc(k["new"])}</p>')
                elif k["state"] == "removed":
                    items.append(f'<p class="upd-removed"><b class="upd-skill">【{esc(k["n"])}】</b><span class="upd-tag">移除</span>{esc(re.sub(r"<[^>]+>", "", k["old"]))}</p>')
                else:
                    items.append(f'<p><b class="upd-skill">【{esc(k["n"])}】</b>{_inline_diff(k["old"], k["new"])}</p>')
            body = "".join(items)
        rows.append(f'<article class="sig upd">{pic}<div class="sig-body">{h}{body}</div></article>')
    minor = [u for u in updates if u["kind"] == "minor"]
    minor_html = ""
    if minor:
        lis = []
        for u in minor:
            s = u["slug"]
            disp = idx.get(s, {}).get("display", u["card"]["name"])
            ks = "".join(f'<li><b class="upd-skill">【{esc(k["n"])}】</b>{_inline_diff(k["old"], k["new"])}</li>' for k in u["skills"])
            lis.append(f'<li><a href="../generals/{s}/">{esc(disp)}「{esc(u["card"]["title"])}」</a> <small>{u["date"]}</small><ul>{ks}</ul></li>')
        minor_html = (f'<details class="upd-minor-list"><summary>文字微调 {len(minor)} 个武将（措辞、标点、个别字词）</summary>'
                      f'<ul>{"".join(lis)}</ul></details>')
    n_new = sum(u["kind"] == "new" for u in updates)
    n_major = sum(u["kind"] == "major" for u in updates)
    summary = f"最近 {UPDATE_DAYS} 天：新武将 {n_new} 个，技能重做 {n_major} 个。改动处<ins>绿色</ins>为新增、<del>红色</del>为删去。"
    body = f'<div class="sigs">{"".join(rows)}</div>{minor_html}' if rows or minor else '<p class="muted">最近没有更新。</p>'
    return body, summary


def render_cards_page(cards: list[dict], idx: dict) -> str:
    groups = [("trick", "专属锦囊"), ("equip", "专属装备"), ("rule", "专属规则")]
    html_parts = []
    for kind, label in groups:
        items = [c for c in cards if c.get("kind") == kind]
        if not items:
            continue
        rows = []
        for c in items:
            owners = "".join(
                f'<a class="tool-owner" href="../generals/{s}/">{esc(idx[s]["display"])}'
                f'<small>{esc(idx[s]["title"])}</small></a>' for s in c["slugs"])
            text = (f'<p>{esc(c["text"])}</p>' if c.get("text")
                    else '<p class="muted">牌面效果尚未收录</p>')
            note = f'<p class="sig-note">{esc(c["note"])}</p>' if c.get("note") else ""
            pic = (f'<a class="sig-pic" href="../img/sig/{c["img"]}.webp" target="_blank" rel="noopener">'
                   f'<img src="../img/sig/{c["img"]}.webp" alt="{esc(c["name"])}" loading="lazy" decoding="async"></a>'
                   if c.get("img") else "")
            meta = " · ".join(x for x in (c.get("suit"), c.get("slot")) if x)
            head = (f'<h3>{esc(c["name"])}'
                    f'{f"<small>{esc(meta)}</small>" if meta else ""}</h3>')
            rows.append(f'<article class="sig">{pic}<div class="sig-body">{head}{text}{note}'
                        f'{"<div class=sig-owners>" + owners + "</div>" if owners else ""}</div></article>')
        html_parts.append(f'<h2 class="sig-group">{label}</h2><div class="sigs">{"".join(rows)}</div>')
    return "".join(html_parts)


def render_deck_page(game_cards: list[dict] = ()) -> tuple[str, str]:
    """牌堆一览 from deck.json: one row per rank, one column per suit.

    game_cards (kind=game entries of cards.json) are shown below the table as
    card faces, and their names in the table link down to them."""
    p = ROOT / "deck.json"
    if not p.exists():
        return "", ""
    d = json.loads(p.read_text(encoding="utf-8"))
    suits, ranks, deck = d["suits"], d["ranks"], d["deck"]
    anchor = {c["deck"]: f'card-{i}' for i, c in enumerate(game_cards) if c.get("deck")}

    def cell(name: str) -> str:
        return (f'<a href="#{anchor[name]}">{esc(name)}</a>' if name in anchor else esc(name))

    head = "".join(f'<th class="k-{s["color"]}">{esc(s["name"])} {s["symbol"]}</th>' for s in suits)
    rows = []
    for rank in ranks:
        cells = "".join(
            f'<td class="deck-{s["color"]}">'
            + "<br>".join(cell(c) for c in deck.get(s["name"], {}).get(rank, []))
            + "</td>" for s in suits)
        rows.append(f'<tr><th class="deck-rank">{esc(rank)}</th>{cells}</tr>')
    if d.get("jokers"):
        half = len(suits) // 2
        rows.append('<tr><th class="deck-rank">JOKER</th>'
                    + "".join(f'<td class="deck-black" colspan="{half}">{esc(j)}</td>' for j in d["jokers"])
                    + "</tr>")
    counts = [sum(len(v) for v in deck.get(s["name"], {}).values()) for s in suits]
    summary = (" + ".join(map(str, counts)) + f' + {len(d.get("jokers", []))} = '
               f'{sum(counts) + len(d.get("jokers", []))} 张 · 依据《{esc(d.get("source", ""))}》')
    table = (f'<div class="deck-wrap"><table class="deck"><thead><tr><th class="deck-rank">点数</th>{head}</tr>'
             f'</thead><tbody>{"".join(rows)}</tbody></table></div>')
    return table + render_game_cards(game_cards, d, anchor), summary


def render_game_cards(game_cards: list[dict], d: dict, anchor: dict) -> str:
    """Card faces for kind=game entries, with where each sits in the deck."""
    if not game_cards:
        return ""
    sym = {s["name"]: s["symbol"] for s in d["suits"]}
    rows = []
    for c in game_cards:
        spots = [f'{sym[s]}{r}' for s, rs in d["deck"].items() for r, names in rs.items()
                 for n in names if n == c.get("deck")]
        where = ("牌堆中 " + "、".join(spots) if spots else "不在当前牌堆中")
        pic = (f'<a class="sig-pic" href="../img/sig/{c["img"]}.webp" target="_blank" rel="noopener">'
               f'<img src="../img/sig/{c["img"]}.webp" alt="{esc(c["name"])}" loading="lazy" decoding="async"></a>'
               if c.get("img") else "")
        meta = " · ".join(x for x in (c.get("type"), where) if x)
        aid = f' id="{anchor[c["deck"]]}"' if c.get("deck") in anchor else ""
        rows.append(f'<article class="sig"{aid}>{pic}<div class="sig-body">'
                    f'<h3>{esc(c["name"])}<small>{esc(meta)}</small></h3>'
                    f'<p>{esc(c.get("text", ""))}</p></div></article>')
    return f'<h2 class="sig-group">牌面</h2><div class="sigs">{"".join(rows)}</div>'


def load_tools() -> list[dict]:
    p = TOOLS / "tools.json"
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else []


def link_tools(cards: list[dict], tools: list[dict]) -> None:
    """A simulator attaches to every card that has one of its skills."""
    by_skill = defaultdict(list)
    for t in tools:
        t["cards"] = []
        for s in t.get("skills", []):
            by_skill[s].append(t)
    for c in cards:
        c["tools"] = {}
        for s in c["skills"]:
            for t in by_skill.get(s["name"], []):
                c["tools"][s["name"]] = t
                if c["slug"] not in t["cards"]:
                    t["cards"].append(c["slug"])


# Fixed pill so it never disturbs a simulator's own layout (some centre <body> with flexbox).
BACKBAR = (
    '<nav id="sgs-backbar" style="position:fixed;top:10px;left:10px;z-index:2147483000;display:flex;gap:2px;'
    'font:13px/1 \'PingFang SC\',\'Microsoft YaHei\',sans-serif;background:rgba(18,16,21,.82);'
    'backdrop-filter:blur(6px);border:1px solid rgba(214,170,85,.45);border-radius:999px;padding:3px;'
    'box-shadow:0 4px 14px rgba(0,0,0,.25)">'
    '<a href="../../" style="color:#f0cf85;text-decoration:none;padding:6px 10px;border-radius:999px">← 图鉴</a>'
    '<a href="../" style="color:#ece6da;text-decoration:none;padding:6px 10px;border-radius:999px">模拟器</a>'
    '</nav>'
    # below this width a simulator's own title starts under the pill, so push the page down
    '<style>@media (max-width:1000px){body{padding-top:52px !important}}</style>')


def publish_tools(tools: list[dict], idx: dict, out: Path, build_id: str) -> None:
    tdir = out / "tools"
    if tdir.exists():
        shutil.rmtree(tdir)
    tdir.mkdir(parents=True)
    for t in tools:
        src = (TOOLS / t["file"]).read_text(encoding="utf-8")
        page = re.sub(r"(<body[^>]*>)", lambda m: m.group(1) + BACKBAR, src, count=1, flags=re.I)
        if "sgs-backbar" not in page:
            raise SystemExit(f"tools/{t['file']}: no <body> tag to attach the back link to")
        d = tdir / t["slug"]
        d.mkdir()
        (d / "index.html").write_text(page, encoding="utf-8")

    items = []
    for t in tools:
        owners = "".join(
            f'<a class="tool-owner" href="../generals/{s}/">{esc(idx[s]["display"])}'
            f'<small>{esc(idx[s]["title"])}</small></a>' for s in t["cards"])
        skill = "".join(f'<span class="tag">{esc(s)}</span>' for s in t.get("skills", []))
        items.append(
            f'<article class="tool"><a class="tool-main" href="{t["slug"]}/">'
            f'<h2>{esc(t["name"])}<small>{esc(t["title"])}</small></h2>'
            f'<p>{esc(t["desc"])}</p><span class="tool-go">打开模拟器 →</span></a>'
            f'{"<div class=tool-meta>" + skill + owners + "</div>" if skill or owners else ""}</article>')
    page = ((TEMPLATES / "tools.html").read_text(encoding="utf-8")
            .replace("{{TOOLS}}", "".join(items)).replace("{{BUILD}}", build_id))
    (tdir / "index.html").write_text(page, encoding="utf-8")


def list_record(c: dict) -> dict:
    return {
        "slug": c["slug"], "kind": c["kind"], "name": c["display"], "title": c["title"],
        "code": c["code"], "kingdom": c["kingdom"], "hp": c["hp"], "maxHp": c["maxHp"],
        "shield": c["shield"], "lord": c["lord"], "tags": c["tags"], "img": bool(c["img"]),
        "sim": bool(c["tools"]),
        "skills": [{"n": s["name"], "t": s["text"]} for s in c["skills"]],
        **search_fields(c),
    }


def hp_html(c: dict) -> str:
    if c["maxHp"] <= 0:
        return '<span class="muted">—</span>'
    val = f"{c['hp']}" if c["hp"] == c["maxHp"] else f"{c['hp']}/{c['maxHp']}"
    shield = f' <span class="shield" title="护甲">⛨{c["shield"]}</span>' if c["shield"] else ""
    return f'<span class="hp"><span class="heart">♥</span>{val}</span>{shield}'


def related_links(slugs: list[str], idx: dict[str, dict], prefix: str) -> str:
    out = []
    for s in slugs:
        o = idx[s]
        img = (f'<img src="{prefix}img/thumb/{s}.webp" alt="" loading="lazy">' if o["img"] else "")
        sub = (o["label"] if o["kind"] == "skillcard" else "") or o["title"]
        out.append(
            f'<a class="rel" href="{prefix}generals/{s}/">{img}'
            f'<span><b>{esc(o["display"])}</b><small>{esc(sub)}</small></span></a>')
    return "".join(out)


def render_detail(c: dict, idx: dict, order: list[str], tpl: str) -> str:
    p = "../../"
    i = order.index(c["slug"])
    prev_s, next_s = order[i - 1], order[(i + 1) % len(order)]

    skills = []
    for s in c["skills"]:
        badges = "".join(f'<span class="tag">{esc(t)}</span>' for t in s["tags"])
        derived = '<span class="tag tag-derived">衍生</span>' if s["derived"] else ""
        tool = c["tools"].get(s["name"])
        sim = (f'<a class="sim-btn" href="{p}tools/{tool["slug"]}/">▶ 模拟器</a>' if tool else "")
        skills.append(
            f'<section class="skill"><h3><span class="skill-name">{esc(s["name"])}</span>{badges}{derived}{sim}</h3>'
            f'<p>{s["html"]}</p></section>')

    meta = [("势力", f'<span class="kb k-{c["kingdom"]}">{c["kingdomName"]}</span>'),
            ("体力", hp_html(c))]
    if c["code"]:
        meta.append(("编号", esc(c["code"])))
    if c["title"]:
        meta.append(("称号", esc(c["title"])))
    meta.append(("类型", "技能卡" if c["kind"] == "skillcard" else "武将"))
    if c["lord"]:
        meta.append(("主公", "可选主公"))
    if c["illustrator"]:
        meta.append(("画师", esc(c["illustrator"])))
    meta_html = "".join(f"<dt>{k}</dt><dd>{v}</dd>" for k, v in meta)

    rel = []
    if c["parents"]:
        rel.append(f'<h2>所属武将</h2><div class="rels">{related_links(c["parents"], idx, p)}</div>')
    if c["skillcards"]:
        rel.append(f'<h2>技能卡</h2><div class="rels">{related_links(c["skillcards"], idx, p)}</div>')
    if c.get("sig"):
        names = "、".join(esc(n) for n in c["sig"])
        rel.append(f'<h2>专属牌</h2><p class="muted" style="margin:0">{names}'
                   f'　<a href="{p}cards/" style="color:var(--gold)">查看规则 →</a></p>')
    if c["derived_of"]:
        rel.append(f'<h2>衍生自</h2><div class="rels">{related_links(c["derived_of"], idx, p)}</div>')
    if c["derived"]:
        rel.append(f'<h2>衍生武将</h2><div class="rels">{related_links(c["derived"], idx, p)}</div>')
    if c["variants"]:
        rel.append(f'<h2>其他版本</h2><div class="rels">{related_links(c["variants"], idx, p)}</div>')

    image = (f'<a class="card-img" href="{p}img/card/{c["slug"]}.webp" target="_blank" rel="noopener">'
             f'<img src="{p}img/card/{c["slug"]}.webp" alt="{esc(c["display"])} 卡面" width="{CARD_W}" '
             f'height="{round(CARD_W * 1542 / 1098)}"></a>' if c["img"] else '<div class="card-img noimg">无卡面</div>')

    kind_label = "技能卡" if c["kind"] == "skillcard" else "武将"
    summary = "、".join(s["name"] for s in c["skills"] if s["name"])
    return (tpl
            .replace("{{ROOT}}", p)
            .replace("{{PAGE_TITLE}}", esc(f'{c["display"]}' + (f'「{c["title"]}」' if c["title"] else "")))
            .replace("{{DESCRIPTION}}", esc(f'{c["kingdomName"]}势力{kind_label}{c["display"]}，技能：{summary}'))
            .replace("{{NAME}}", esc(c["display"]))
            .replace("{{TITLE}}", esc(c["title"]))
            .replace("{{KINGDOM}}", c["kingdom"])
            .replace("{{KINGDOM_NAME}}", c["kingdomName"])
            .replace("{{KIND_BADGE}}", '<span class="tag tag-kind">技能卡</span>' if c["kind"] == "skillcard" else "")
            .replace("{{HP}}", hp_html(c))
            .replace("{{IMAGE}}", image)
            .replace("{{META}}", meta_html)
            .replace("{{SKILLS}}", "".join(skills) or '<p class="muted">无技能</p>')
            .replace("{{RELATED}}", "".join(rel))
            .replace("{{QUOTE}}", f'<blockquote>{esc(c["quote"])}</blockquote>' if c["quote"] else "")
            .replace("{{PREV}}", f'{p}generals/{prev_s}/')
            .replace("{{PREV_NAME}}", esc(idx[prev_s]["display"]))
            .replace("{{NEXT}}", f'{p}generals/{next_s}/')
            .replace("{{NEXT_NAME}}", esc(idx[next_s]["display"])))


def publish_lines(out: Path, src: Path = LINES) -> None:
    """Slim lines/lines.json down to what the /table/ page needs: site/data/lines.json.

    Shape (the contract is in docs/superpowers/specs/2026-12-09-live-table-protocol.md):
    {slug: {"skills": {skill name: [{"text", "audio"}]}, "death": [{"text", "audio"}]}}.
    Skills without a line and generals without any line are left out, as are skill
    cards, which can never sit at the table. Needs nothing but the standard library,
    so `--lines-only` can run it on a machine that has no card sources.
    """
    if not src.exists():
        print(f"lines: {src} not found, skipping (the table page works without voice lines)")
        return

    def slim(lines) -> list[dict]:
        res = []
        for ln in lines if isinstance(lines, list) else []:
            text = str(ln.get("text") or "").strip() if isinstance(ln, dict) else ""
            if not text:
                continue
            audio = ln.get("audio")
            ok = isinstance(audio, str) and audio.startswith("https://") and ln.get("audio_ok") is not False
            res.append({"text": text, "audio": audio if ok else None})  # known-dead links are published as text only
        return res

    raw = json.loads(src.read_text(encoding="utf-8"))
    res: dict[str, dict] = {}
    n_audio = n_text = 0
    for slug, g in sorted((raw.get("generals") or {}).items()):
        if not isinstance(g, dict) or g.get("kind") == "skillcard":
            continue
        skills = {name: lines for name, lines in
                  ((name, slim(lines)) for name, lines in (g.get("skills") or {}).items()) if lines}
        death = slim(g.get("death"))
        if not skills and not death:
            continue
        res[slug] = {"skills": skills, "death": death}
        for ln in [x for lines in skills.values() for x in lines] + death:
            if ln["audio"]:
                n_audio += 1
            else:
                n_text += 1
    # Overlays, weakest first. Each is {slug: {"skills": {skill: [...]}}}; keys starting with "_" are notes.
    #   lines/skins.json        other skins' voiced lines, replacing a skill's line set (items are dicts)
    #   lines/drafts/part-*.json  drafted text for home-made skills (no official line exists); marked "draft"
    #   lines/custom.json       corrections exported from the /lines/ review page; these win over everything
    def overlay(path: Path, draft: bool, only_missing: bool) -> int:
        if not path.exists():
            return 0
        n = 0
        for slug, g in json.loads(path.read_text(encoding="utf-8")).items():
            if slug.startswith("_") or not isinstance(g, dict):
                continue
            death = slim([{"text": x} if isinstance(x, str) else x for x in (g.get("death") or [])
                          if isinstance(x, (str, dict))])
            if death and not only_missing:
                res.setdefault(slug, {"skills": {}, "death": []})["death"] = death
            elif death and not res.get(slug, {}).get("death"):  # drafted death line, only where none exists
                if draft:
                    for ln in death:
                        ln["draft"] = True
                res.setdefault(slug, {"skills": {}, "death": []})["death"] = death
            for name, lines in (g.get("skills") or {}).items():
                lines = slim([{"text": x} if isinstance(x, str) else x for x in lines if isinstance(x, (str, dict))])
                if not lines:
                    continue
                entry = res.setdefault(slug, {"skills": {}, "death": []})
                if only_missing and entry["skills"].get(name):
                    continue
                if draft:
                    for ln in lines:
                        ln["draft"] = True
                entry["skills"][name] = lines
                n += 1
        return n

    n_ol = overlay(src.parent / "ol_audio.json", False, False)    # OL-server audio for dead or shared links
    n_skin = overlay(src.parent / "skins.json", False, False)
    n_draft = sum(overlay(f, True, True) for f in sorted((src.parent / "drafts").glob("part-*.json")))
    n_manual = overlay(src.parent / "manual.json", False, False)   # lines the site owner asked for by name
    n_custom = overlay(src.parent / "custom.json", False, False)
    print(f"lines: overlays applied to {n_ol} skills from OL audio, {n_skin} skills from skins, {n_draft} drafted, {n_manual} named by hand, {n_custom} corrected")
    review = ROOT / "templates" / "lines_review.html"
    if review.exists():
        (out / "lines").mkdir(parents=True, exist_ok=True)
        (out / "lines" / "index.html").write_bytes(review.read_bytes())

    (out / "data").mkdir(parents=True, exist_ok=True)
    blob = json.dumps(res, ensure_ascii=False, separators=(",", ":"))
    (out / "data" / "lines.json").write_text(blob, encoding="utf-8")
    print(f"lines: {len(res)} generals, {n_audio + n_text} lines ({n_audio} with audio, {n_text} text only), "
          f"{len(blob.encode('utf-8')) / 1024:.0f} KB -> {out / 'data' / 'lines.json'}")


VIDEO_EMBEDS = {"bilibili", "youtube"}   # providers whose embed is a video player


def publish_bgm(out: Path, src: Path = BGM) -> None:
    """Slim bgm/bgm.json down to what the /table/ music bar can play: site/data/bgm.json.

    A list, in playing order: [{"id", "group": "cdn"|"song"|"link", "title", "credits",
    "year", "audio", "page"}]. "cdn" and "song" are what a browser can play straight from
    an https address: every `cdn_tracks` file (they carry no name, so they are titled
    BGM 1 ... and the player renames them on the device) and the `tracks` whose audio_ok
    is true. The other `tracks` that have a page become "link": no audio, but `note`,
    `embed` and `embed_provider`: the address of a provider's own iframe player for an
    official upload of the song, exactly as the catalogue gives it (https only; nothing is
    made up from an id), and the provider's key ("bilibili", "spotify"); with them
    `embed_full`, true only when the catalogue says the player gives the whole song to a
    visitor who is not signed in (false: a preview). All are null unless the
    catalogue marks the entry embed_ok (it played in a real browser) AND embed_official
    (the uploader is an official or credited account). "song" and "link"
    also carry `general`, the general a song belongs to, as a string or null. Links only,
    no audio is copied. Standard library only, so `--bgm-only` runs without card sources,
    like `--lines-only`.
    """
    if not src.exists():
        print(f"bgm: {src} not found, skipping (the table page works without music)")
        return

    def https(v) -> str | None:
        return v if isinstance(v, str) and v.startswith("https://") else None

    raw = json.loads(src.read_text(encoding="utf-8"))
    res: list[dict] = []
    seen: set[str] = set()

    def general(t) -> str | None:
        g = t.get("general")
        return g.strip() or None if isinstance(g, str) else None

    def add(t, group: str, title: str, credits, year) -> None:
        audio = https(t.get("audio"))
        tid = str(t.get("id") or "").strip()
        if not audio or not tid or tid in seen or t.get("audio_ok") is not True:
            return
        seen.add(tid)
        res.append({"id": tid, "group": group, "title": title, "credits": credits,
                    "year": year if isinstance(year, int) else None,
                    "audio": audio, "page": https(t.get("page"))})
        if group == "song":
            res[-1]["general"] = general(t)

    for i, t in enumerate(raw.get("cdn_tracks") or [], 1):
        if not isinstance(t, dict):
            continue
        m = re.search(r"(\d+)", str(t.get("file") or ""))
        add(t, "cdn", str(t.get("title") or "").strip() or f"BGM {m.group(1) if m else i}", None, t.get("year"))
    # player-made remixes the site owner asked for by name: playable, but labelled as not official
    for t in raw.get("fan_tracks") or []:
        if isinstance(t, dict) and str(t.get("title") or "").strip():
            add(t, "fan", str(t["title"]).strip(), str(t.get("uploader") or "").strip() or None, None)
            if res and res[-1]["id"] == str(t.get("id") or "").strip():
                res[-1]["general"] = str(t.get("general") or "").strip() or None
    for t in raw.get("tracks") or []:
        if not isinstance(t, dict) or not str(t.get("title") or "").strip():
            continue
        who = (t.get("credits") or {}).get("performers") if isinstance(t.get("credits"), dict) else None
        credits = " / ".join(str(x) for x in who if x) if isinstance(who, list) else ""
        add(t, "song", str(t["title"]).strip(), credits or None, t.get("year"))
        tid, page = str(t.get("id") or "").strip(), https(t.get("page"))
        if tid and tid not in seen and page:
            # the audio element cannot play it (the outer link is refused): listed with a link
            # to its page and, when the catalogue has one, the provider's embedded player
            seen.add(tid)
            res.append({"id": tid, "group": "link", "title": str(t["title"]).strip(), "credits": credits or None,
                        "year": t.get("year") if isinstance(t.get("year"), int) else None,
                        "audio": None, "page": page, "note": str(t.get("context") or "").strip() or None,
                        "general": general(t), "embed": None, "embed_provider": None, "embed_full": None})
            # the player is only offered when it was seen to play (embed_ok) and the upload is
            # an official one (embed_official); a string provider key goes with it
            embed, prov = https(t.get("embed")), t.get("embed_provider")
            # the user wants music only: video players (e.g. Bilibili) are never published
            if isinstance(prov, str) and prov.strip() in VIDEO_EMBEDS:
                embed = None
            if embed and t.get("embed_ok") is True and t.get("embed_official") is True \
                    and isinstance(prov, str) and prov.strip():
                res[-1]["embed"], res[-1]["embed_provider"] = embed, prov.strip()
                res[-1]["embed_full"] = t.get("embed_full") is True

    (out / "data").mkdir(parents=True, exist_ok=True)
    blob = json.dumps(res, ensure_ascii=False, separators=(",", ":"))
    (out / "data" / "bgm.json").write_text(blob, encoding="utf-8")
    n_cdn = sum(t["group"] == "cdn" for t in res)
    n_link = sum(t["group"] == "link" for t in res)
    n_embed = sum(bool(t.get("embed")) for t in res)
    print(f"bgm: {len(res)} tracks ({n_cdn} game files, {len(res) - n_cdn - n_link} songs, "
          f"{n_link} link-only of which {n_embed} with an embedded player), "
          f"{len(blob.encode('utf-8')) / 1024:.1f} KB -> {out / 'data' / 'bgm.json'}")


def sort_key(c: dict):
    k = KINGDOM_ORDER.index(c["kingdom"]) if c["kingdom"] in KINGDOM_ORDER else 99
    num = int(re.sub(r"\D", "", c["code"]) or 9999)
    return (k, num, c["kind"] != "general", c["title"])


def build(srcs: list[Path], out: Path, force: bool, api: str = "https://sgs-table.sgs-table-server.workers.dev") -> None:
    cards: dict[str, dict] = {}          # by source filename; a later --src wins
    for src in srcs:
        found = load_cards(src)
        dupes = [c["file"] for c in found if c["file"] in cards]
        print(f"reading {src}: {len(found)} cards" + (f", {len(dupes)} replacing earlier ones ({', '.join(dupes[:3])})" if dupes else ""))
        cards.update({c["file"]: c for c in found})
    cards = sorted(cards.values(), key=sort_key)
    assign_slugs(cards)
    link_cards(cards)
    tools = load_tools()
    link_tools(cards, tools)
    idx = {c["slug"]: c for c in cards}
    order = [c["slug"] for c in cards]
    by_display = {c["display"]: c for c in cards}
    sig_cards = load_signature_cards(by_display)
    make_sig_images(sig_cards, out)
    for c in cards:
        c["sig"] = []
    for sc in sig_cards:
        for slug in sc["slugs"]:
            idx[slug]["sig"].append(sc["name"])
    print(f"  {len(cards)} cards "
          f"({sum(c['kind'] == 'general' for c in cards)} generals, "
          f"{sum(c['kind'] == 'skillcard' for c in cards)} skill cards)")

    out.mkdir(parents=True, exist_ok=True)
    make_images(cards, out, force)

    # static assets
    shutil.copytree(STATIC, out / "assets", dirs_exist_ok=True)

    # data
    (out / "data").mkdir(exist_ok=True)
    data = {"generated": __import__("datetime").date.today().isoformat(),
            "cards": [list_record(c) for c in cards]}
    blob = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    (out / "data" / "generals.json").write_text(blob, encoding="utf-8")

    # pinyin -> every character read that way, for the voice input. Speech recognition
    # writes homophones of names it has never seen ("真机" for 甄姬), so matching happens
    # on syllables and needs a reading for any character it may return -- a table built
    # from the cards' own characters cannot read the wrong guess at all.
    # grouped by how common the reading is -- pypinyin lists the usual one first. Rare
    # third readings have to be kept (單 is shan as a surname) but must not weigh as much
    # as the usual one, or 角 reading "lu" makes 张角 an exact match for 张鲁.
    groups: list[dict[str, list[str]]] = [{}, {}, {}]
    for cp in range(0x4E00, 0xA000):
        ch = chr(cp)
        for alts in pinyin(ch, heteronym=True, style=Style.NORMAL, errors="ignore"):
            for rank, p in enumerate([q for q in alts if q.isalpha()][:len(groups)]):
                groups[rank].setdefault(p, []).append(ch)
    (out / "data" / "hanzi.json").write_text(
        json.dumps([{k: "".join(v) for k, v in sorted(g.items())} for g in groups],
                   ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    (out / "data" / "pinyin.json").unlink(missing_ok=True)
    # GitHub Pages caches for 10 minutes; stamping the asset/data URLs means a new
    # build is picked up at once instead of serving yesterday's cards
    # scripts and styles are stamped too, so a code-only change is not served stale
    stamp = hashlib.sha1(blob.encode("utf-8"))
    for f in sorted(STATIC.iterdir()):
        if f.is_file():
            stamp.update(f.read_bytes())
    build_id = stamp.hexdigest()[:10]

    # detail pages (stale ones removed so renamed slugs don't linger)
    gdir = out / "generals"
    if gdir.exists():
        for d in gdir.iterdir():
            if d.is_dir() and d.name not in idx:
                shutil.rmtree(d)
    tpl = (TEMPLATES / "general.html").read_text(encoding="utf-8")
    for c in cards:
        d = gdir / c["slug"]
        d.mkdir(parents=True, exist_ok=True)
        (d / "index.html").write_text(
            render_detail(c, idx, order, tpl).replace("{{BUILD}}", build_id), encoding="utf-8")

    deck_html, deck_summary = render_deck_page([c for c in sig_cards if c.get("kind") == "game"])
    if deck_html:
        ddir = out / "deck"
        ddir.mkdir(parents=True, exist_ok=True)
        (ddir / "index.html").write_text(
            (TEMPLATES / "deck.html").read_text(encoding="utf-8")
            .replace("{{DECK}}", deck_html).replace("{{SUMMARY}}", deck_summary)
            .replace("{{BUILD}}", build_id), encoding="utf-8")

    cdir = out / "cards"
    cdir.mkdir(parents=True, exist_ok=True)
    (cdir / "index.html").write_text(
        (TEMPLATES / "cards.html").read_text(encoding="utf-8")
        .replace("{{CARDS}}", render_cards_page(sig_cards, idx)).replace("{{BUILD}}", build_id),
        encoding="utf-8")

    upd_html, upd_summary = render_updates_page(collect_updates(json.loads(blob)), idx, out)
    udir = out / "updates"
    udir.mkdir(parents=True, exist_ok=True)
    (udir / "index.html").write_text(
        (TEMPLATES / "updates.html").read_text(encoding="utf-8")
        .replace("{{UPDATES}}", upd_html).replace("{{SUMMARY}}", upd_summary)
        .replace("{{BUILD}}", build_id), encoding="utf-8")

    for page in ("session", "draft"):
        d = out / page
        d.mkdir(parents=True, exist_ok=True)
        (d / "index.html").write_text(
            (TEMPLATES / (page + ".html")).read_text(encoding="utf-8").replace("{{BUILD}}", build_id),
            encoding="utf-8")

    # 牌桌 is the one page that talks to a server, so its address is baked in here
    tdir = out / "table"
    tdir.mkdir(parents=True, exist_ok=True)
    (tdir / "index.html").write_text(
        (TEMPLATES / "table.html").read_text(encoding="utf-8")
        .replace("{{API}}", esc(api.rstrip("/"))).replace("{{BUILD}}", build_id), encoding="utf-8")

    publish_tools(tools, idx, out, build_id)
    publish_lines(out)
    publish_bgm(out)
    print(f"  {len(tools)} simulators")

    # list page, with a crawlable <noscript> index
    links = "".join(f'<li><a href="generals/{c["slug"]}/">{esc(c["display"])}'
                    f'{"「" + esc(c["title"]) + "」" if c["title"] else ""}</a></li>' for c in cards)
    index = ((TEMPLATES / "index.html").read_text(encoding="utf-8")
             .replace("{{NOSCRIPT_LINKS}}", links).replace("{{BUILD}}", build_id))
    (out / "index.html").write_text(index, encoding="utf-8")
    (out / "404.html").write_text(
        (TEMPLATES / "404.html").read_text(encoding="utf-8"), encoding="utf-8")
    (out / ".nojekyll").write_text("", encoding="utf-8")
    print(f"done -> {out}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--src", type=Path, nargs="+", default=[ROOT.parent / "characters", ROOT.parent / "character2"],
                    help="card folders, later ones win on duplicate file names")
    ap.add_argument("--out", type=Path, default=ROOT / "site")
    ap.add_argument("--force", action="store_true", help="re-encode every image")
    ap.add_argument("--api", default="https://sgs-table.sgs-table-server.workers.dev",
                    help="base URL of the live-table server (see server/), written into the /table/ page")
    ap.add_argument("--lines-only", action="store_true",
                    help="only rewrite data/lines.json from lines/lines.json; needs no card sources")
    ap.add_argument("--bgm-only", action="store_true",
                    help="only rewrite data/bgm.json from bgm/bgm.json; needs no card sources")
    a = ap.parse_args()
    if a.lines_only or a.bgm_only:
        if a.lines_only:
            publish_lines(a.out.resolve())
        if a.bgm_only:
            publish_bgm(a.out.resolve())
        sys.exit(0)
    build([s.resolve() for s in a.src if s.exists()], a.out.resolve(), a.force, a.api)
