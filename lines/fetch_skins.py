#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""皮肤台词再分配（skin-line redistribution）：生成 skins.json 提案文件。

要解决三件事：
  1. 站内多张卡牌（card）共用维基上同一个技能的同一组默认皮肤台词，点出来的声音一样；
  2. 有的技能默认皮肤的音频地址是死链（dead link），点了没声音；
  3. 有的技能只有一句台词。
办法：维基每个皮肤（skin）页面里有该皮肤自己的技能台词，把它们取回来，
分给上面这些卡，音频地址逐个用 HEAD 请求确认存在。

只用 Python 标准库（stdlib）。用法（建议加 -I 以隔离模式运行）::

    python -I -B lines/fetch_skins.py \
        --generals site/data/generals.json --lines lines/lines.json \
        --cache <仓库外的缓存目录，与 fetch_lines.py 共用> \
        --out lines/skins.json

规矩：
  * 请求严格串行；维基两次请求间隔默认 3 秒，每次最多取 10 个页面；HEAD 间隔默认 1.1 秒；
  * 原始响应落盘缓存（cache），重跑不重复请求；
  * 维基返回 HTTP 错误（403 / 412 / 429 / 567 …）时：整次运行只有一次机会，等 5 分钟后
    把同一个请求重发一遍；再失败（或之后任何一次失败）就停止，不做任何规避；
  * 音频只发 HEAD 请求（只取响应头，不下载内容），200 / 404 以外的状态立即停止；
  * 本脚本只写 --out 指定的文件和缓存目录，不改 lines.json。
"""
from __future__ import annotations

import argparse
import datetime
import glob
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://wiki.biligame.com/sgs/api.php"
USER_AGENT = "sgs-lines-fetcher/0.1"
AUDIO_BASE = "https://web.sanguosha.com/10/pc/res/assets/runtime/voice/skin/"
DEFAULT_SKIN = "默认"
PREFIXES = ("界", "谋", "威", "魔", "武", "合", "星", "军", "乐", "族", "势", "起",
            "魏", "蜀", "吴", "群", "神", "冥", "SP", "sp")
# 拼音兜底表：lines.json 里推不出来的技能名 / 武将名拼音（各字首字母大写）。
# 推算结果一律要过 HEAD 检查，写错了只会得到 404，不会混进输出。
SKILL_PINYIN_EXTRA: dict[str, str] = {
    "劫营": "JieYing",
    "筹策": "ChouCe",
    "鸡肋": "JiLei",
}
NAME_PINYIN_EXTRA: dict[str, str] = {
    "神甘宁": "ShenGanNing",
    "戏志才": "XiZhiCai",
    "杨修": "YangXiu",
}
# 默认地址是死链时，人工找到的“可能是它”的另一个位置：目录/文件名前缀（不含 _0N.mp3）。
# 台词和文件的对应关系是猜的，只进 _url_fixes_uncertain，不参与分配。
UNCERTAIN_ALT: dict[str, str] = {
    "machao01/MaChao_TieJi": "machaopo01/MaChaoPo_TieJiPo",   # 马超界限突破版的目录
}


# 不处理的站内卡（slug）：整张卡要重做，台词到时候另配。
EXCLUDE_SLUGS: set[str] = {
    "bao-san-niang-dxjq",   # 鲍三娘：技能组已整体更换，卡牌稍后重做
}


class Blocked(SystemExit):
    pass


class Fetcher:
    """串行、限速、带磁盘缓存的 api.php 客户端。缓存键与 fetch_lines.py 一致，可共用目录。"""

    def __init__(self, cache_dir: str, delay: float, offline: bool, cap: int,
                 retry_wait: float = 300.0):
        self.cache_dir, self.delay, self.offline, self.cap = cache_dir, delay, offline, cap
        self.retry_wait = retry_wait
        self.second_chance = 1       # 整次运行只允许“等一会儿再试”一次
        self.network = self.cached = self.refused = 0
        self._last = 0.0
        os.makedirs(cache_dir, exist_ok=True)

    def get(self, params: dict[str, str]) -> dict | None:
        """返回解析后的 JSON；离线且无缓存、或额度用完时返回 None。"""
        qs = urllib.parse.urlencode(sorted(params.items()))
        path = os.path.join(self.cache_dir, hashlib.sha1(qs.encode("utf-8")).hexdigest() + ".json")
        if os.path.exists(path):
            self.cached += 1
            with open(path, "rb") as f:
                return json.loads(f.read().decode("utf-8"))
        url = API + "?" + qs
        while True:
            if self.offline or self.network + self.refused >= self.cap:
                return None
            wait = self.delay - (time.monotonic() - self._last)
            if wait > 0:
                time.sleep(wait)
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            try:
                with urllib.request.urlopen(req, timeout=60) as resp:
                    status, ctype, body = resp.status, resp.headers.get("Content-Type", ""), resp.read()
                break
            except urllib.error.HTTPError as e:
                self._log(qs, e.code)
                self.refused += 1
                if self.second_chance <= 0:
                    raise Blocked(f"停止：维基返回 HTTP {e.code}（{e.reason}），已经重试过一次。"
                                  f"不做规避，请人工确认。\n{url}")
                self.second_chance -= 1
                print(f"维基返回 HTTP {e.code}，等 {self.retry_wait:.0f} 秒后重试最后一次……",
                      file=sys.stderr, flush=True)
                time.sleep(self.retry_wait)
            finally:
                self._last = time.monotonic()
        self.network += 1
        self._log(qs, status)
        text = body.decode("utf-8", errors="replace")
        if status != 200 or "json" not in ctype or not text.lstrip().startswith("{"):
            raise Blocked(f"停止：响应不是预期的 JSON（HTTP {status}，{ctype!r}）。不做规避。\n{url}")
        data = json.loads(text)
        if "error" in data:
            raise SystemExit(f"API 报错：{data['error']}\n{url}")
        with open(path, "wb") as f:
            f.write(body)
        return data

    def _log(self, qs: str, status: int) -> None:
        with open(os.path.join(self.cache_dir, "requests.log"), "a", encoding="utf-8") as f:
            f.write(f"{datetime.datetime.now().isoformat(timespec='seconds')}\t{status}\t{qs}\n")

    def ask_skins(self, owners: list[str]) -> bool:
        """SMW 查询：这些武将名下的全部皮肤页（结果只进缓存，由 scan_cache 统一读）。"""
        offset = 0
        while True:
            q = "|".join(["[[分类:皮肤]][[所属武将::" + "||".join(owners) + "]]",
                          "?所属武将", "?皮肤名", "?品质", "?形态", "limit=500", f"offset={offset}"])
            data = self.get({"action": "ask", "format": "json", "query": q})
            if data is None:
                return False
            nxt = data.get("query-continue-offset")
            if not nxt or not data.get("query", {}).get("results"):
                return True
            offset = int(nxt)

    def fetch_wikitext(self, titles: list[str]) -> bool:
        return self.get({"action": "query", "format": "json", "prop": "revisions",
                         "rvprop": "content|ids", "rvslots": "main",
                         "titles": "|".join(titles)}) is not None


def _first(values, default=""):
    for v in values or []:
        if isinstance(v, dict):
            v = v.get("fulltext", "")
        if v not in ("", None):
            return v
    return default


def scan_cache(cache_dir: str) -> tuple[dict[str, dict], dict[str, str], set[str]]:
    """从缓存目录还原已知信息（不联网）：
    皮肤页清单 {页面名: {owner, skin}}、皮肤页源码 {页面名: 源码}、已经查询过皮肤清单的武将名。
    前两项来自缓存的原始响应，第三项来自 requests.log 里成功的查询串。"""
    pages: dict[str, dict] = {}
    texts: dict[str, str] = {}
    for fn in sorted(glob.glob(os.path.join(cache_dir, "*.json"))):
        if not re.fullmatch(r"[0-9a-f]{40}\.json", os.path.basename(fn)):
            continue
        try:
            with open(fn, "rb") as f:
                data = json.loads(f.read().decode("utf-8"))
        except (OSError, ValueError):
            continue
        q = data.get("query") if isinstance(data, dict) else None
        if not isinstance(q, dict):
            continue
        res = q.get("results")
        if isinstance(res, dict):
            for title, row in res.items():
                po = row.get("printouts", {})
                if "皮肤名" in po and "所属武将" in po:
                    pages[title] = {"owner": _first(po["所属武将"]), "skin": _first(po["皮肤名"])}
        for pg in (q.get("pages") or {}).values():
            rev = (pg.get("revisions") or [None])[0]
            if rev and "*" in pg.get("title", ""):
                texts[pg["title"]] = rev.get("slots", {}).get("main", {}).get("*", "")
    asked: set[str] = set()
    log = os.path.join(cache_dir, "requests.log")
    if os.path.exists(log):
        with open(log, encoding="utf-8") as f:
            for row in f:
                cols = row.rstrip("\n").split("\t")
                if len(cols) < 3 or cols[1] != "200" or "action=ask" not in cols[2]:
                    continue
                # 只有响应通过检查、进了缓存的查询才算数（API 报错的那次也记成 200）
                key = hashlib.sha1(cols[2].encode("utf-8")).hexdigest()
                if not os.path.exists(os.path.join(cache_dir, key + ".json")):
                    continue
                q = urllib.parse.parse_qs(cols[2]).get("query", [""])[0]
                m = re.search(r"\[\[分类:皮肤\]\]\[\[所属武将::([^\]]+)\]\]", q)
                if m:
                    asked.update(m.group(1).split("||"))
    return pages, texts, asked


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):  # 不跟随跳转：跟随会把 HEAD 变成 GET
        return None


class HeadChecker:
    """HEAD 检查音频地址。结果存在缓存目录的 skin-head-checks.json；
    fetch_lines.py 留下的 head-checks.json 只读复用。cap 是本次运行允许新发的请求数。"""

    HOST_PREFIX = "https://web.sanguosha.com/"

    def __init__(self, cache_dir: str, delay: float, offline: bool, cap: int):
        self.cache_dir, self.offline, self.cap = cache_dir, offline, cap
        self.delay = max(delay, 1.0)
        self.path = os.path.join(cache_dir, "skin-head-checks.json")
        self.network = 0
        self._last = 0.0
        self._opener = urllib.request.build_opener(_NoRedirect)
        self.old: dict[str, dict] = {}
        self.results: dict[str, dict] = {}
        old_path = os.path.join(cache_dir, "head-checks.json")
        if os.path.exists(old_path):
            with open(old_path, encoding="utf-8") as f:
                self.old = json.load(f)
        if os.path.exists(self.path):
            with open(self.path, encoding="utf-8") as f:
                self.results = json.load(f)

    def known(self, url: str) -> bool | None:
        for store in (self.results, self.old):
            if url in store:
                return bool(store[url].get("ok"))
        return None

    def check(self, url: str) -> bool | None:
        """True / False；没法检查（离线、额度用完）返回 None。"""
        k = self.known(url)
        if k is not None:
            return k
        if self.offline or not url.startswith(self.HOST_PREFIX) or self.network >= self.cap:
            return None
        wait = self.delay - (time.monotonic() - self._last)
        if wait > 0:
            time.sleep(wait)
        req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": USER_AGENT})
        ctype = length = ""
        try:
            with self._opener.open(req, timeout=30) as resp:
                status = resp.status
                ctype = resp.headers.get("Content-Type", "")
                length = resp.headers.get("Content-Length", "")
        except urllib.error.HTTPError as e:
            status = e.code
            ctype = e.headers.get("Content-Type", "") if e.headers else ""
        finally:
            self._last = time.monotonic()
        self.network += 1
        with open(os.path.join(self.cache_dir, "requests.log"), "a", encoding="utf-8") as f:
            f.write(f"{datetime.datetime.now().isoformat(timespec='seconds')}\t{status}\tHEAD {url}\n")
        if status not in (200, 404):
            raise Blocked(f"停止：音频服务器对 HEAD 返回 HTTP {status}。不做规避，请人工确认。\n{url}")
        ok = status == 200 and ("audio" in ctype or "octet-stream" in ctype)
        self.results[url] = {"status": status, "type": ctype, "length": length, "ok": ok,
                             "at": datetime.datetime.now().isoformat(timespec="seconds")}
        with open(self.path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(self.results, f, ensure_ascii=False, indent=1)
        return ok


# ---------------------------------------------------------------- 解析皮肤页源码

def split_top(s: str, sep: str) -> list[str]:
    """按 sep 切分，但不切 {{…}} / [[…]] 内部。"""
    out, depth, buf, i = [], 0, [], 0
    while i < len(s):
        two = s[i:i + 2]
        if two in ("{{", "[["):
            depth += 1
            buf.append(two)
            i += 2
        elif two in ("}}", "]]"):
            depth = max(0, depth - 1)
            buf.append(two)
            i += 2
        elif depth == 0 and s[i] == sep:
            out.append("".join(buf))
            buf = []
            i += 1
        else:
            buf.append(s[i])
            i += 1
    out.append("".join(buf))
    return out


def template_calls(text: str, name: str) -> list[tuple[int, str]]:
    """找出所有 {{name|…}} 调用，返回 [(起始位置, 参数部分)]，括号配对。"""
    out = []
    for m in re.finditer(r"\{\{\s*" + re.escape(name) + r"\s*\|", text):
        depth, i = 1, m.end()
        while i < len(text) and depth:
            two = text[i:i + 2]
            if two == "{{":
                depth += 1
                i += 2
            elif two == "}}":
                depth -= 1
                i += 2
            else:
                i += 1
        if depth == 0:
            out.append((m.start(), text[m.end():i - 2]))
    return out


_AUDIO_TPL = re.compile(r"\{\{\s*音频\s*\|\s*([^|{}]+?)\s*(?:\|[^{}]*)?\}\}")


def clean_text(s: str) -> str:
    """台词文本：{{注音|甲|乙}} 取甲（正文），其余模板和 HTML 标签去掉。"""
    prev = None
    while prev != s:
        prev = s
        s = re.sub(r"\{\{\s*注音\s*\|([^{}|]*)\|(?:[^{}]|\{\{[^{}]*\}\})*\}\}", r"\1", s)
        s = re.sub(r"\{\{[^{}]*\}\}", "", s)
    s = re.sub(r"<[^>]+>", "", s)
    return re.sub(r"\s+", " ", s).strip()


def parse_skin_page(text: str) -> list[dict]:
    """返回 [{variant, skills: {技能名: [{text, kind, value}]}}]。

    皮肤页用 {{皮肤|…|台词={{新版台词|技能:台词1/台词2;…;阵亡:…|皮肤编号}}|至臻台词=…}}。
    模板:新版台词 把每个技能段交给 模板:配音：段内第一个 # 之后是配音参数（逗号分隔，
    第一项是编号或“目录/文件名前缀”，末项写 逆 表示两句的序号对调），没有就用模板的皮肤编号。
    每句台词的音频线索（kind）：
      direct   台词后面跟 {{音频|目录/文件名|wj}}   -> 目录/文件名.mp3
      explicit 配音参数是“目录/文件名前缀”          -> 前缀_0<序号>.mp3（只有一句时维基不加序号）
      number   配音参数或模板第二个参数是皮肤编号    -> 走 Widget:配音 的拼音规则
      none     以上都没有：维基会退回默认皮肤的地址，放出来的不是这句话，所以不用。
               （旧式 {{台词|一技能名=…}} 模板根本不带配音，本脚本不解析。）
    """
    out = []
    for pos, args in template_calls(text, "新版台词"):
        head = text[:pos]
        variant = "至臻" if head.rfind("至臻台词=") > head.rfind("|台词=") else ""
        parts = split_top(args, "|")
        number = parts[1].strip() if len(parts) > 1 else ""
        skills: dict[str, list[dict]] = {}
        for seg in split_top(parts[0], ";"):
            if ":" not in seg and "：" not in seg:
                continue
            name, body = re.split(r"[:：]", seg, maxsplit=1)
            name = name.strip()
            hs = split_top(body, "#")
            body = hs[0]
            param = [x.strip() for x in hs[1].split(",")] if len(hs) > 1 else []
            reverse = bool(param) and param[-1] == "逆"
            lead = param[0] if param and param[0] != "逆" else number
            raw = [x for x in split_top(body, "/") if clean_text(_AUDIO_TPL.sub("", x))]
            lines = []
            for k, x in enumerate(raw, 1):
                idx = len(raw) + 1 - k if reverse and len(raw) > 1 else k
                m = _AUDIO_TPL.search(x)
                t = clean_text(_AUDIO_TPL.sub("", x))
                if m:
                    lines.append({"text": t, "kind": "direct", "value": m.group(1)})
                elif len(lead) > 2:
                    lines.append({"text": t, "kind": "explicit",
                                  "value": lead + (f"_0{idx}" if len(raw) > 1 else "")})
                elif re.fullmatch(r"\d{1,2}", lead):
                    lines.append({"text": t, "kind": "number", "value": f"{lead},{idx}"})
                else:
                    lines.append({"text": t, "kind": "none", "value": ""})
            if name and lines:
                skills[name] = lines
        out.append({"variant": variant, "skills": skills})
    return out


# ---------------------------------------------------------------- 拼音（不依赖 pypinyin）

class PinyinBook:
    """从 lines.json 已有的音频地址里反推“武将名 / 技能名 -> 拼音”。

    lines.json 里 audio_rule=pinyin 的地址形如 <武将拼音小写><编号>/<武将拼音>_<技能拼音>_0<k>.mp3，
    对照 audio_ref（<编号>,<k>#<武将>,<技能>）就能把名字和拼音对上，无需拼音库。
    """

    _URL = re.compile(r"/skin/([a-z]+?)(\d\d)/([A-Za-z]+)_([A-Za-z]+?)(?:_0\d)?\.mp3$")

    def __init__(self, lines_doc: dict):
        self.names: dict[str, str] = {}
        self.skills: dict[str, str] = {}
        weak_n: dict[str, str] = {}
        weak_s: dict[str, str] = {}
        for ln in self._all_lines(lines_doc):
            ref, url, rule = ln.get("audio_ref") or "", ln.get("audio") or "", ln.get("audio_rule")
            if "#" not in ref or rule not in ("pinyin", "explicit"):
                continue
            m = self._URL.search(url)
            right = [x for x in ref.split("#", 1)[1].split(",") if x]
            if not m or len(right) < 2 or m.group(1) != m.group(3).lower():
                continue
            n, s = (self.names, self.skills) if rule == "pinyin" else (weak_n, weak_s)
            n.setdefault(right[0], m.group(3))
            if right[1] == "阵亡" or m.group(4) == "Dead":
                continue
            s.setdefault(right[1], m.group(4))
        for k, v in list(weak_n.items()) + list(NAME_PINYIN_EXTRA.items()):
            self.names.setdefault(k, v)
        for k, v in list(weak_s.items()) + list(SKILL_PINYIN_EXTRA.items()):
            self.skills.setdefault(k, v)

    @staticmethod
    def _all_lines(doc: dict):
        for g in doc["generals"].values():
            for group in (g["skills"], g["other"]):
                for v in group.values():
                    yield from v
            yield from g["death"]
            for cands in g["borrowed"].values():
                for c in cands:
                    yield from c["lines"]

    def url(self, general: str, skill: str, number: str, k: str) -> str | None:
        n, s = self.names.get(general), self.skills.get(skill)
        if not n or not s:
            return None
        return f"{AUDIO_BASE}{n.lower()}{int(number):02d}/{n}_{s}_0{k}.mp3"


def line_url(ln: dict, general: str, skill: str, book: PinyinBook) -> str | None:
    if ln["kind"] in ("direct", "explicit"):
        if re.search(r"[^\x21-\x7e]", ln["value"]):
            return None
        return AUDIO_BASE + ln["value"] + ".mp3"
    if ln["kind"] == "number":
        number, k = ln["value"].split(",")
        return book.url(general, skill, number, k)
    return None


def spelling_variants(url: str) -> list[tuple[str, str]]:
    """同一个文件的另外两种写法（已知的两种死链原因）。返回 [(写法名, 地址)]。
      suffix-01：只有一句台词时维基不加序号，实际文件带 _01（例：关索）；
      lowercase：整个武将的文件名是全小写（例：徐荣、曹婴）。
    目录和文件名的字母都没变，只是写法不同，所以台词和文件的对应关系仍然可信。"""
    head, _, fname = url.rpartition("/")
    out = []
    if not re.search(r"_0\d\.mp3$", fname) and not fname.endswith("_Dead.mp3"):
        out.append(("suffix-01", head + "/" + fname[:-4] + "_01.mp3"))
    if fname.lower() != fname:
        out.append(("lowercase", head + "/" + fname.lower()))
    return out


def uncertain_variants(url: str) -> list[tuple[str, str]]:
    """换了目录的猜测：皮肤编号 01 -> 02（例：陈宫），以及 UNCERTAIN_ALT 里人工指定的。
    换目录以后放出来的是不是同一句话没法确认，所以只记录，不采用。"""
    rel = url[len(AUDIO_BASE):]
    out = []
    m = re.fullmatch(r"([a-z]+)01/(.+)", rel)
    if m:
        out.append(("folder-02", AUDIO_BASE + m.group(1) + "02/" + m.group(2)))
    for old, new in UNCERTAIN_ALT.items():
        if rel.startswith(old):
            out.append(("manual", AUDIO_BASE + new + rel[len(old):]))
    return out


# ---------------------------------------------------------------- 分组

def norm(t: str) -> str:
    return re.sub(r"[^0-9A-Za-z㐀-鿿]", "", t or "")


def site_base_name(name: str) -> str:
    return name.split("·", 1)[0].replace("&", "").strip()


def site_skill_name(n: str) -> str:
    """技能牌上的技能名带点数前缀（如「A 智迟」），去掉。"""
    return re.sub(r"^(?:A|[2-9]|10|J|Q|K)\s+", "", n).strip()


def character(name: str) -> str:
    """站内显示名 -> 人物名：反复去掉版本前缀（至少留两个字）。"""
    n = site_base_name(name)
    changed = True
    while changed:
        changed = False
        for p in PREFIXES:
            if n.startswith(p) and len(n) - len(p) >= 2:
                n, changed = n[len(p):], True
    return n


def find_groups(cards: list[dict], gens: dict, head: HeadChecker) -> list[dict]:
    """把站内所有有台词的（卡, 技能）按（维基武将, 维基技能, 台词文本集合）归组，
    只留下需要处理的组，并标出原因（reasons）：
      shared        2 张以上的卡共用这组台词
      single-line   只有一句台词
      dead-default  默认地址已知是死链（lines.json 里 audio_ok=false，或以前的 HEAD 记录）
      suspect       同一个维基武将有别的死链（死链往往是整个武将一起失效）
    """
    by: dict[tuple, dict] = {}
    for c in cards:
        e = gens.get(c["slug"])
        if not e or c["slug"] in EXCLUDE_SLUGS:
            continue
        for key, lines in e["skills"].items():
            if not lines:
                continue
            note = e["skill_notes"].get(key) or {}
            owner = note.get("from") or e["wiki_page"]
            wsk = note.get("wiki_skill") or site_skill_name(key)
            g = by.setdefault((wsk, owner, tuple(sorted(l["text"] for l in lines))),
                              {"skill": wsk, "wiki_general": owner, "lines": lines, "members": []})
            g["members"].append({"card": c, "key": key})

    def dead(ln: dict) -> bool:
        return ln.get("audio_ok") is False or (ln.get("audio") and head.known(ln["audio"]) is False)
    dead_owners = {g["wiki_general"] for g in by.values() if any(dead(l) for l in g["lines"])}
    groups = []
    for _k, g in sorted(by.items(), key=lambda kv: (kv[0][0], kv[0][1] or "", kv[0][2])):
        reasons = []
        if len(g["members"]) > 1:
            reasons.append("shared")
        if len(g["lines"]) < 2:
            reasons.append("single-line")
        if any(dead(l) for l in g["lines"]):
            reasons.append("dead-default")
        elif g["wiki_general"] in dead_owners:
            reasons.append("suspect")
        if not reasons or not g["wiki_general"]:
            continue
        owner = g["wiki_general"]

        def rank(m):
            c = m["card"]
            n = site_base_name(c["name"])
            return (c.get("kind", "general") != "general",       # 技能牌排最后
                    gens[c["slug"]]["wiki_page"] != owner,        # 技能的维基原主优先
                    0 if character(c["name"]) == n else 1 if n.startswith("界") else 2)
        g["members"].sort(key=rank)                               # 稳定排序：同级保持站内顺序
        chars = {character(m["card"]["name"]) for m in g["members"]}
        g["same_character"] = len(g["members"]) > 1 and len(chars) == 1
        g["reasons"] = reasons
        groups.append(g)
    return groups


def priority(g: dict) -> tuple:
    r = g["reasons"]
    return (0 if g["same_character"] else 1 if "dead-default" in r else 2 if "single-line" in r
            else 3 if "shared" in r else 4, g["skill"], g["wiki_general"])


def distribute(n_members: int, sets: list[list[dict]]) -> list[list[dict]]:
    """把若干“台词组”（默认皮肤一组，其后每个皮肤一组）分给 n 个成员。
    先每人一整组；剩下的组轮流补给台词最少的成员，直到每人至少两句或没有剩余。"""
    if len(sets) < n_members:
        # 组数不够每人一组（如默认台词的地址是死链，只剩一个皮肤）：把台词一句一句轮流发
        flat = [ln for s in sets for ln in s]
        out = [[] for _ in range(n_members)]
        for i, ln in enumerate(flat):
            out[i % n_members].append(ln)
        return out
    out = [list(sets[i]) if i < len(sets) else [] for i in range(n_members)]
    rest = sets[n_members:]
    while rest and min(len(x) for x in out) < 2:
        out[min(range(n_members), key=lambda i: len(out[i]))] += rest.pop(0)
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="生成皮肤台词再分配提案 skins.json")
    ap.add_argument("--generals", required=True, help="site/data/generals.json")
    ap.add_argument("--lines", required=True, help="lines/lines.json（只读）")
    ap.add_argument("--cache", required=True, help="缓存目录（与 fetch_lines.py 共用）")
    ap.add_argument("--out", required=True, help="输出 skins.json 的路径")
    ap.add_argument("--delay", type=float, default=3.0, help="维基请求的最小间隔秒数，默认 3")
    ap.add_argument("--head-delay", type=float, default=1.1, help="HEAD 请求的最小间隔秒数")
    ap.add_argument("--batch", type=int, default=10, help="一次请求取几个皮肤页的源码，默认 10")
    ap.add_argument("--offline", action="store_true", help="完全离线：维基和 HEAD 都只读缓存")
    ap.add_argument("--offline-wiki", action="store_true", help="维基只读缓存，HEAD 照常")
    ap.add_argument("--max-wiki", type=int, default=200, help="本次运行最多发多少次维基请求")
    ap.add_argument("--max-head", type=int, default=250, help="本次运行最多发多少次 HEAD 请求")
    args = ap.parse_args(argv)
    if args.delay < 1.0 or args.head_delay < 1.0:
        ap.error("请求间隔不得小于 1 秒")
    if not 1 <= args.batch <= 50:
        ap.error("--batch 必须在 1 到 50 之间")
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except Exception:
            pass

    with open(args.generals, encoding="utf-8") as f:
        cards = json.load(f)["cards"]
    with open(args.lines, encoding="utf-8") as f:
        doc = json.load(f)
    gens = doc["generals"]
    book = PinyinBook(doc)
    fx = Fetcher(args.cache, args.delay, args.offline or args.offline_wiki, args.max_wiki)
    head = HeadChecker(args.cache, args.head_delay, args.offline, args.max_head)

    groups = find_groups(cards, gens, head)
    owners = sorted({g["wiki_general"] for g in groups})

    # ---- 维基：先看缓存里已经有什么，只补缺的
    blocked = None
    skin_pages, texts, asked = scan_cache(args.cache)
    try:
        todo = [o for o in owners if o not in asked]
        # 一条查询里武将太多会超出维基的查询大小限制（15 个报错，13 个可以），所以 8 个一批
        for i in range(0, len(todo), 8):
            if not fx.ask_skins(todo[i:i + 8]):
                break
        skin_pages, texts, asked = scan_cache(args.cache)
        want = sorted(t for t, p in skin_pages.items() if p["owner"] in owners and t not in texts)
        for i in range(0, len(want), args.batch):
            if not fx.fetch_wikitext(want[i:i + args.batch]):
                break
    except Blocked as e:
        blocked = e
    skin_pages, texts, asked = scan_cache(args.cache)
    not_asked = [o for o in owners if o not in asked]
    missing = sorted(t for t, p in skin_pages.items() if p["owner"] in owners and t not in texts)

    # {维基武将: [(皮肤显示名, {技能: [台词]})]}，按皮肤页名排序
    by_owner: dict[str, list[tuple[str, dict]]] = {}
    old_format: list[str] = []
    for title in sorted(texts):
        info = skin_pages.get(title)
        if not info or info["owner"] not in owners:
            continue
        parsed = parse_skin_page(texts[title])
        if not parsed and re.search(r"台词=\s*\{\{\s*台词", texts[title]):
            old_format.append(title)
        for p in parsed:
            label = info["skin"] + ("·至臻" if p["variant"] else "")
            if "(" in title:  # 同名皮肤靠页面名后缀区分，如 战场绝版*许攸(S37)
                label += title[title.index("("):]
            by_owner.setdefault(info["owner"], []).append((label, p["skills"]))

    result: dict[str, dict] = {}
    fixes: dict[str, dict] = {}
    fixes_unc: dict[str, dict] = {}
    spare: dict[str, dict] = {}
    report: list[dict] = []
    stats = {"no_marker": 0, "no_pinyin": 0, "dead": 0, "unchecked": 0, "dup_text": 0,
             "fixed_lines": 0, "uncertain_lines": 0, "not_needed": 0}
    silent_before: set[tuple] = set()
    audible_after: set[tuple] = set()
    variant_fail: set[tuple] = set()   # (维基武将, 写法)：这个武将试过这种写法不行，别的台词不再试

    def verify(url: str | None, owner: str, allow_variants: bool) -> tuple[str | None, str | None]:
        """返回 (确认存在的地址, 用了哪种写法)；不存在或没检查成返回 (None, None)。"""
        if not url:
            return None, None
        ok = head.check(url)
        if ok:
            return url, "as-is"
        if ok is None:
            stats["unchecked"] += 1
            return None, None
        stats["dead"] += 1
        if allow_variants:
            for kind, alt in spelling_variants(url):
                if (owner, kind) in variant_fail:
                    continue
                r = head.check(alt)
                if r:
                    return alt, kind
                if r is False:
                    variant_fail.add((owner, kind))
        return None, None

    try:
        for g in sorted(groups, key=priority):
            owner, sk, members = g["wiki_general"], g["skill"], g["members"]
            rep = {"skill": sk, "wiki_general": owner, "reasons": g["reasons"],
                   "same_character": g["same_character"],
                   "members": [m["card"]["slug"] for m in members],
                   "names": [m["card"]["name"] for m in members]}
            report.append(rep)
            unchecked0 = stats["unchecked"]

            # 1) 默认皮肤台词：逐句确认；死链就试“同一文件的另一种写法”，再记录“换目录”的猜测
            default, fixed, guessed, n_dead = [], [], [], 0
            for l in g["lines"]:
                url, how = verify(l.get("audio"), owner, True)
                if url:
                    default.append({"text": l["text"], "audio": url, "audio_ok": True,
                                    "skin": DEFAULT_SKIN, "wiki_general": owner})
                    if how != "as-is":
                        fixed.append({"text": l["text"], "audio": url, "was": l["audio"], "fix": how})
                    continue
                if l.get("audio") and head.known(l["audio"]) is False:
                    n_dead += 1
                    for kind, alt in uncertain_variants(l["audio"]):
                        if (owner, kind) in variant_fail:
                            continue
                        r = head.check(alt)
                        if r:
                            guessed.append({"text": l["text"], "audio": alt, "was": l["audio"],
                                            "fix": kind})
                            break
                        if r is False:
                            variant_fail.add((owner, kind))
            rep["default_lines"] = len(g["lines"])
            rep["default_dead"] = n_dead + len(fixed)
            rep["default_fixed"] = len(fixed)
            stats["fixed_lines"] += len(fixed) * len(members)
            stats["uncertain_lines"] += len(guessed) * len(members)
            was_silent = bool(g["lines"]) and n_dead + len(fixed) == len(g["lines"])
            for m in members:
                slug, key = m["card"]["slug"], m["key"]
                if was_silent:
                    silent_before.add((slug, key))
                if fixed:
                    fixes.setdefault(slug, {})[key] = fixed
                if guessed:
                    fixes_unc.setdefault(slug, {})[key] = guessed

            # 2) 皮肤台词（默认台词完好、只有一张卡、已有两句以上的，不需要皮肤）
            need_skins = len(members) > 1 or len(default) < 2
            seen = {norm(l["text"]) for l in g["lines"]}
            sets = [default] if default else []
            n_cand = 0
            if need_skins:
                for label, skills in by_owner.get(owner, []):
                    cand = skills.get(sk, [])
                    if not cand:
                        continue
                    n_cand += 1
                    if all(norm(ln["text"]) in seen for ln in cand):
                        stats["dup_text"] += len(cand)   # 联动皮肤常常照用默认台词
                        continue
                    # 省 HEAD 额度：每人都已有两句以后，只收以前检查过的皮肤，不再发新请求
                    enough = len(sets) >= len(members) and all(
                        len(x) >= 2 for x in distribute(len(members), sets))
                    urls = [line_url(ln, owner, sk, book) for ln in cand]
                    if enough and any(u and head.known(u) is None for u in urls):
                        stats["not_needed"] += 1
                        continue
                    lines = []
                    for ln in cand:
                        if norm(ln["text"]) in seen:
                            continue
                        raw = line_url(ln, owner, sk, book)
                        if ln["kind"] == "none":
                            stats["no_marker"] += 1
                        elif not raw:
                            stats["no_pinyin"] += 1
                        url, _how = verify(raw, owner, True)
                        if url:
                            lines.append({"text": ln["text"], "audio": url, "audio_ok": True,
                                          "skin": label, "wiki_general": owner})
                    seen.update(norm(l["text"]) for l in lines)
                    if lines:
                        sets.append(lines)
            skin_sets = [s for s in sets if s[0]["skin"] != DEFAULT_SKIN]
            rep["skins"] = [s[0]["skin"] for s in sets]
            if stats["unchecked"] > unchecked0:
                rep["unchecked"] = stats["unchecked"] - unchecked0   # 离线或额度用完，没检查成

            # 3) 分配
            if not sets:
                rep["status"] = ("silent-no-skin-page" if not n_cand else "silent-no-verified-skin-audio") \
                    if need_skins else "silent"
                continue
            if not skin_sets and not fixed:
                rep["status"] = "default-ok" if not need_skins else (
                    "no-skin-lines" if not n_cand else "no-verified-skin-audio")
                if len(default) == len(g["lines"]):
                    continue      # 和现状完全一样，不写进输出
            shares = distribute(len(members), sets)
            if "status" not in rep:
                rep["status"] = ("partial" if not all(shares)
                                 else "ok" if len(sets) >= len(members) else "split")
            taken = {id(ln) for share in shares for ln in share}
            left = [ln for s in sets for ln in s if id(ln) not in taken]
            rep["spare_lines"] = len(left)
            if left:   # 已验证但没分出去的皮肤台词，留作备用
                spare.setdefault(owner, {})[sk] = left
            for m, share in zip(members, shares):
                if share:
                    slug, key = m["card"]["slug"], m["key"]
                    result.setdefault(slug, {"skills": {}})["skills"][key] = share
                    audible_after.add((slug, key))
    except Blocked as e:
        blocked = blocked or e

    note = (
        "皮肤台词再分配提案（proposal），由 lines/fetch_skins.py 生成，未发布到站点。"
        "处理对象：lines.json 里 (a) 2 张以上站内卡牌共用同一组台词的技能，(b) 只有一句台词的技能，"
        "(c) 默认皮肤音频地址是死链、或所属维基武将有别的死链的技能。"
        "方法：1) 用 api.php 的 action=ask 查出台词所属维基武将名下的皮肤页（分类:皮肤，属性 所属武将），"
        "取皮肤页源码，解析 {{新版台词|技能:台词1/台词2;…|皮肤编号}}；"
        "2) 音频地址按皮肤页给的线索推算（{{音频|路径}} 直给 / #前缀 / 皮肤编号走 Widget:配音 的拼音规则），"
        "逐个发 HEAD 请求，只保留返回 200 的；默认台词的地址是死链时，先试同一文件的另一种写法"
        "（补 _01 / 文件名全小写），成了就照用并记进 _url_fixes；"
        "3) 每组的第一张卡（技能的维基原主优先，其次无前缀、界、其他，技能牌最后）保留默认皮肤台词（skin=默认），"
        "其余各卡各拿一个皮肤的台词；默认台词全是死链时第一张卡也拿皮肤台词；有剩余的皮肤再补给台词不足两句的卡。"
        "站内 slug 下的 skills 是“建议用来整组替换”的台词：text 照录维基原文，audio 已用 HEAD 确认存在"
        "（audio_ok=true，只说明文件存在，没有核对声音内容），skin 是皮肤名，wiki_general 是台词所属的维基武将页。"
        "以下划线开头的顶层键都是说明，不是武将：_groups 每组的处理结果；"
        "_url_fixes {slug: {技能: [{text, audio, was, fix}]}} 是默认台词的地址修正（同一文件、写法不同，已确认存在，"
        "已经用在上面的 skills 里）；_url_fixes_uncertain 同样的结构，但换了目录，台词和文件是否对应是猜的，没有采用；"
        "_spare {维基武将: {技能: [台词]}} 是已验证但没分出去的皮肤台词；_silent_remaining 是处理后仍然没有可用音频的（卡, 技能）；"
        "_missing_skin_pages 是没取到源码的皮肤页；_old_format_skin_pages 是用旧式 {{台词}} 模板、没有音频线索的皮肤页。"
    )
    still_silent = sorted(silent_before - audible_after)
    out_doc = {
        "_note": note,
        "_fetched": datetime.date.today().isoformat(),
        "_groups": report,
        "_url_fixes": fixes,
        "_url_fixes_uncertain": fixes_unc,
        "_spare": spare,
        "_silent_remaining": [{"slug": s, "skill": k} for s, k in still_silent],
        "_missing_skin_pages": missing,
        "_old_format_skin_pages": old_format,
    }
    out_doc.update(result)
    with open(args.out, "w", encoding="utf-8", newline="\n") as f:
        json.dump(out_doc, f, ensure_ascii=False, indent=1)
        f.write("\n")

    def cnt(reason):
        return sum(1 for g in groups if reason in g["reasons"])
    pairs = sum(len(g["members"]) for g in groups)
    print(f"需要处理的组 {len(groups)}（共 {pairs} 个 卡×技能）：共用台词 {cnt('shared')}"
          f"（其中同一人物 {sum(1 for g in groups if g['same_character'])}），只有一句 {cnt('single-line')}，"
          f"默认地址已知死链 {cnt('dead-default')}，同武将有死链待查 {cnt('suspect')}")
    print(f"相关维基武将 {len(owners)}（没查到皮肤清单的 {len(not_asked)}）；"
          f"皮肤页源码缺 {len(missing)}，旧式台词模板 {len(old_format)}")
    by_status: dict[str, int] = {}
    for r in report:
        by_status[r.get("status", "未处理")] = by_status.get(r.get("status", "未处理"), 0) + 1
    print("各组结果 " + "  ".join(f"{k}={v}" for k, v in sorted(by_status.items())))
    for r in report:
        if r.get("status") in ("default-ok",):
            continue
        print(f"  {r['skill']}  {r['wiki_general']}  {'/'.join(r['names'])}  {r['reasons']}"
              f"  -> {r.get('status')}  默认 {r.get('default_lines')} 句"
              f"（死 {r.get('default_dead')}，修好 {r.get('default_fixed')}）"
              f"  皮肤 {r.get('skins')}  余 {r.get('spare_lines', 0)}"
              + (f"  没检查成 {r['unchecked']}" if r.get("unchecked") else ""))
    print(f"输出：卡牌 {len(result)}，(卡,技能) {sum(len(v['skills']) for v in result.values())}，"
          f"台词 {sum(len(l) for v in result.values() for l in v['skills'].values())}；"
          f"备用台词 {sum(len(v) for x in spare.values() for v in x.values())}")
    print(f"原先整个技能没有可用音频的 (卡,技能) {len(silent_before)}，"
          f"其中现在有声音的 {len(silent_before & audible_after)}，仍然没有的 {len(still_silent)}")
    print(f"地址修正：确定的 {stats['fixed_lines']} 条（卡×台词），存疑的 {stats['uncertain_lines']} 条")
    print(f"丢弃：无音频线索 {stats['no_marker']}，拼音推不出 {stats['no_pinyin']}，"
          f"HEAD 404 {stats['dead']}，没检查成 {stats['unchecked']}，文本与已有台词重复 {stats['dup_text']}，"
          f"已够用而没去检查的皮肤 {stats['not_needed']}")
    print(f"本次网络请求：维基 {fx.network} 成功 / {fx.refused} 被拒（命中缓存 {fx.cached}），"
          f"HEAD {head.network}（skin-head-checks.json 累计 {len(head.results)}）")
    print("已写入", args.out)
    if blocked:
        print(blocked, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
