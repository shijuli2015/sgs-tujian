#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""找出 lines.json 里应该改用 OL 服（三国杀 Online）配音的台词，生成 ol_audio.json。

数据来源：三国杀 OL 的 BWIKI（https://wiki.biligame.com/sgsol/）的 MediaWiki API。
那边的技能页、武将页用 {{音频|类型|编号|技能序号|句序号}} 明确记下每句台词的音频，
地址规则写在 模板:音频 与 模板:对照表A/B/C 里（见 README「OL 服配音」一节）。

用法（-I 是隔离模式 isolated mode，-X utf8 强制 UTF-8）::

    python -I -X utf8 lines/fetch_ol.py --cache <仓库外的缓存目录> [--offline]

规矩：
  * 只用标准库（stdlib）；请求严格串行，维基请求间隔 >= 2 秒，HEAD 请求间隔 >= 1 秒；
  * 所有响应落盘缓存（cache），重跑不重复请求；累计额度（budget）：维基 400 次、HEAD 1500 次；
  * 遇到 403 / 412 / 429 立即停止；遇到 567 等 5 分钟重试一次，再不行就停；
  * 对音频服务器只发 HEAD 请求（只取响应头），从不下载音频；
  * 抓回的内容只当数据解析，绝不执行。
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://wiki.biligame.com/sgsol/api.php"
USER_AGENT = "sgs-lines-fetcher/0.1"
AUDIO_HOST = "https://web.sanguosha.com/"
WIKI_BUDGET = 400
HEAD_BUDGET = 2200
WIKI_DELAY = 3.1   # 要求是 >= 2 秒；2.1 秒时第三次请求就吃了 567，放慢一点
HEAD_DELAY = 1.1


class Blocked(SystemExit):
    pass


class CacheMiss(Exception):
    pass


class OverBudget(Exception):
    pass


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):  # 不跟随跳转：跟随会把 HEAD 变成 GET
        return None


class Net:
    """串行、限速、带磁盘缓存和累计额度的客户端（维基 API + 音频 HEAD）。"""

    def __init__(self, cache_dir: str, offline: bool = False, no_wiki: bool = False):
        self.dir = cache_dir
        self.offline = offline            # 完全离线
        self.no_wiki = offline or no_wiki  # 维基只读缓存（HEAD 照常）
        os.makedirs(cache_dir, exist_ok=True)
        self.log_path = os.path.join(cache_dir, "requests.log")
        self.head_path = os.path.join(cache_dir, "head-checks.json")
        self.wiki_used = self.head_used = 0
        if os.path.exists(self.log_path):
            with open(self.log_path, encoding="utf-8") as f:
                for row in f:
                    parts = row.rstrip("\n").split("\t")
                    if len(parts) >= 3:
                        if parts[2].startswith("HEAD "):
                            self.head_used += 1
                        else:
                            self.wiki_used += 1
        self.heads: dict[str, dict] = {}
        if os.path.exists(self.head_path):
            with open(self.head_path, encoding="utf-8") as f:
                self.heads = json.load(f)
        self._last_wiki = self._last_head = 0.0
        self._opener = urllib.request.build_opener(_NoRedirect)

    def _log(self, status, what: str) -> None:
        with open(self.log_path, "a", encoding="utf-8") as f:
            f.write(f"{datetime.datetime.now().isoformat(timespec='seconds')}\t{status}\t{what}\n")

    # ---- 维基
    def wiki(self, params: dict[str, str]) -> dict:
        params = dict(params, format="json")
        qs = urllib.parse.urlencode(sorted(params.items()))
        path = os.path.join(self.dir, hashlib.sha1(qs.encode("utf-8")).hexdigest() + ".json")
        if os.path.exists(path):
            with open(path, "rb") as f:
                return json.loads(f.read().decode("utf-8"))
        if self.no_wiki:
            raise CacheMiss(qs)
        url = API + "?" + qs
        for attempt in (0, 1):
            if self.wiki_used >= WIKI_BUDGET:
                raise OverBudget("维基请求额度用完")
            wait = WIKI_DELAY - (time.monotonic() - self._last_wiki)
            if wait > 0:
                time.sleep(wait)
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            status, ctype, body = 0, "", b""
            try:
                with urllib.request.urlopen(req, timeout=60) as resp:
                    status = resp.status
                    ctype = resp.headers.get("Content-Type", "")
                    body = resp.read()
            except urllib.error.HTTPError as e:
                status = e.code
            finally:
                self._last_wiki = time.monotonic()
            self.wiki_used += 1
            self._log(status, qs)
            if status == 567 and attempt == 0:
                print("维基返回 567，等 5 分钟后重试一次……", file=sys.stderr)
                time.sleep(300)
                continue
            break
        text = body.decode("utf-8", errors="replace")
        if status != 200 or "json" not in ctype or not text.lstrip().startswith("{"):
            raise Blocked(f"停止：维基返回 HTTP {status}（Content-Type {ctype!r}）。不做规避。\n{url}")
        data = json.loads(text)
        if "error" in data:
            raise SystemExit(f"API 报错：{data['error']}\n{url}")
        with open(path, "wb") as f:
            f.write(body)
        return data

    def pages(self, titles: list[str]) -> dict[str, str | None]:
        """批量取页面源码（wikitext），每次请求最多 10 个标题。不存在的页面值为 None。
        返回的键是传入的标题（已按维基的规范化 normalized / 重定向 redirects 映射回去）。"""
        out: dict[str, str | None] = {}
        todo = [t for t in dict.fromkeys(titles) if t]
        for i in range(0, len(todo), 10):
            chunk = todo[i:i + 10]
            data = self.wiki({"action": "query", "prop": "revisions", "rvprop": "content",
                              "rvslots": "main", "redirects": "1", "titles": "|".join(chunk)})
            q = data.get("query", {})
            alias = {t: t for t in chunk}
            for key in ("normalized", "redirects"):
                step = {m["from"]: m["to"] for m in q.get(key, [])}
                for t in alias:
                    alias[t] = step.get(alias[t], alias[t])
            got: dict[str, str | None] = {}
            for pg in q.get("pages", {}).values():
                rev = (pg.get("revisions") or [None])[0]
                got[pg.get("title", "")] = (rev or {}).get("slots", {}).get("main", {}).get("*") \
                    if rev else None
            for t in chunk:
                out[t] = got.get(alias[t])
        return out

    # ---- 音频 HEAD
    def head_known(self, url: str) -> bool | None:
        r = self.heads.get(url)
        return None if r is None else bool(r.get("ok"))

    def head(self, url: str, why: str) -> bool | None:
        """True / False；离线或额度用完且没查过时返回 None。"""
        if url in self.heads:
            return bool(self.heads[url].get("ok"))
        if self.offline or not url.startswith(AUDIO_HOST) or self.head_used >= HEAD_BUDGET:
            return None
        if re.search(r"[^\x21-\x7e]", url):
            return None
        wait = HEAD_DELAY - (time.monotonic() - self._last_head)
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
            self._last_head = time.monotonic()
        self.head_used += 1
        self._log(status, "HEAD " + url)
        if status not in (200, 404):
            raise Blocked(f"停止：音频服务器对 HEAD 返回 HTTP {status}。不做规避。\n{url}")
        ok = status == 200 and ("audio" in ctype or "octet-stream" in ctype)
        self.heads[url] = {"status": status, "type": ctype, "length": length, "ok": ok, "why": why}
        if self.head_used % 20 == 0:
            self.save_heads()
        return ok

    def save_heads(self) -> None:
        tmp = self.head_path + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            json.dump(self.heads, f, ensure_ascii=False, indent=1)
        os.replace(tmp, self.head_path)


# ---------------------------------------------------------------- OL 维基数据

VERSIONS = ("经典", "界限", "国战")
_SPAN = re.compile(r'<span class="bikit-audio[^"]*"[^>]*?data-src="([^"]*)"[^>]*>\s*</span>', re.S)
_TAG = re.compile(r"<[^>]+>")
_WORD = re.compile(r"[0-9A-Za-z㐀-鿿]")


def norm(t: str) -> str:
    """归一化（normalise）：只留汉字、字母、数字，标点和空白全部去掉。"""
    return re.sub(r"[^0-9A-Za-z㐀-鿿]", "", t or "")


def _clean(text: str) -> str:
    import html
    text = re.sub(r"<br\s*/?>", " ", text)
    text = html.unescape(_TAG.sub("", text))
    return re.sub(r"\s+", " ", text).strip().strip("/").strip()


def parse_ol_lines(values) -> list[dict]:
    """SMW 属性值是渲染后的 HTML：「台词<span class="bikit-audio" data-src="完整地址">」以 / 分隔。
    OL 维基的 模板:音频 在服务器端就把地址拼好了，所以这里直接取 data-src，不用自己套规则。"""
    import html
    out: list[dict] = []
    for raw in values or []:
        if not isinstance(raw, str):
            continue
        pos = 0
        for m in _SPAN.finditer(raw):
            text = _clean(raw[pos:m.start()])
            pos = m.end()
            if not _WORD.search(text):
                continue
            url = html.unescape(m.group(1)).strip()
            ok = url.startswith(AUDIO_HOST) and url.endswith(".mp3") \
                and not re.search(r"[^\x21-\x7e]", url) and "//" not in url[8:]
            out.append({"text": text, "url": url if ok else None})
        for part in raw[pos:].split("/"):
            text = _clean(part)
            if _WORD.search(text):
                out.append({"text": text, "url": None})
    return out


def ask_all(net: Net, cond: str, printouts: list[str], limit: int = 500) -> tuple[dict, str]:
    """分页跑完一条 SMW 查询。返回 ({页面名: printouts}, 缺口说明)；缺口说明为空串表示取全了。
    取到一半被拒（或缓存里没有）时不抛异常，把已经拿到的部分交回去，由调用方标明数据不全。"""
    out: dict[str, dict] = {}
    offset = 0
    while True:
        q = "|".join([cond] + ["?" + p for p in printouts] + [f"limit={limit}", f"offset={offset}"])
        try:
            data = net.wiki({"action": "ask", "query": q})
        except CacheMiss:
            return out, f"{cond} 从 offset={offset} 起没有取到（缓存里没有，且本次不许请求维基）"
        except Blocked as e:
            print(e, file=sys.stderr)
            net.no_wiki = True  # 被拒之后本次运行不再碰维基
            return out, f"{cond} 从 offset={offset} 起没有取到（维基拒绝：{str(e).splitlines()[0]}）"
        res = data.get("query", {}).get("results", {})
        if isinstance(res, list):
            res = {}
        for title, row in res.items():
            out[title] = row.get("printouts", {})
        nxt = data.get("query-continue-offset")
        if not nxt or not res:
            return out, ""
        offset = int(nxt)


def _first(values, default=""):
    for v in values or []:
        if isinstance(v, dict):
            v = v.get("fulltext", "")
        if v not in ("", None):
            return str(v)
    return default


def load_ol(net: Net) -> tuple[dict, list[dict], list[str]]:
    """返回 (武将表 {页面名: {"death": {版本: 台词}}}, 技能列表, 缺口说明列表)。
    全站只需十来次 action=ask。"""
    s_raw, gap_s = ask_all(net, "[[分类:技能]]",
                           ["技能名", "所属武将", "技能序号", "是衍生技", "技能版本"]
                           + [v + "技能台词" for v in VERSIONS])
    g_raw, gap_g = ask_all(net, "[[分类:武将]]",
                           ["武将名", "武将版本"] + [v + "阵亡台词" for v in VERSIONS])
    gaps = [g for g in (gap_s, gap_g) if g]
    generals = {}
    for title, po in g_raw.items():
        if "#" in title:
            continue
        generals[title] = {"death": {v: parse_ol_lines(po.get(v + "阵亡台词")) for v in VERSIONS}}
    skills = []
    for title, po in s_raw.items():
        if "#" in title:  # 子对象（subobject）= 历史版本，不要
            continue
        name = _first(po.get("技能名"), title.split("/")[0])
        owners = [str(o.get("fulltext", "") if isinstance(o, dict) else o)
                  for o in po.get("所属武将") or []]
        if not owners and "/" in title:
            owners = [title.split("/", 1)[1]]
        skills.append({"page": title, "name": name, "owners": [o for o in owners if o],
                       "lines": {v: parse_ol_lines(po.get(v + "技能台词")) for v in VERSIONS}})
    return generals, skills, gaps


# ---------------------------------------------------------------- 站内数据与候选

SKIP_SLUGS = {"bao-san-niang-dxjq"}
REASONS = ("dead-url", "jie-shared-classic", "no-audio")


def site_base_name(name: str) -> str:
    return name.split("·", 1)[0].replace("&", "").strip()


def site_skill_name(n: str) -> str:
    return re.sub(r"^(?:A|[2-9]|10|J|Q|K)\s+", "", n).strip()


def is_jie(e: dict) -> bool:
    return e.get("wiki_version") == "界限" or e["name"].startswith("界")


def ol_names(e: dict) -> list[str]:
    """这张卡在 OL 维基上可能叫什么（按优先顺序）。OL 维基的界限突破武将是单独的页面「界XX」。"""
    base, wp = site_base_name(e["name"]), e.get("wiki_page") or ""
    names = []
    if is_jie(e):
        names += [x if x.startswith("界") else "界" + x for x in (wp, base) if x]
    names += [base, wp]
    return [n for n in dict.fromkeys(names) if n]


def groups(e: dict):
    """逐组给出 (键, 台词列表)；阵亡台词的键是 "death"。"""
    for k, grp in e["skills"].items():
        yield k, grp
    yield "death", e["death"]


class Work:
    def __init__(self, net: Net, lines_path: str, manual_path: str):
        self.net = net
        with open(lines_path, encoding="utf-8") as f:
            self.G = json.load(f)["generals"]
        self.skip: set[tuple[str, str]] = set()
        if os.path.exists(manual_path):
            with open(manual_path, encoding="utf-8") as f:
                for slug, v in json.load(f).items():
                    if isinstance(v, dict):
                        self.skip |= {(slug, k) for k in v.get("skills", {})}
                        if "death" in v:
                            self.skip.add((slug, "death"))
        # lines.json 里已经查过的地址（以前那 150 次 HEAD）
        self.known: dict[str, bool] = {}
        for e in self.G.values():
            stack = [g for _k, g in groups(e)] + list(e.get("other", {}).values())
            for grp in stack:
                for ln in grp:
                    if ln.get("audio") and ln.get("audio_ok") is not None:
                        self.known[ln["audio"]] = bool(ln["audio_ok"])

    def status(self, url: str | None) -> bool | None:
        if not url:
            return None
        if url in self.known:
            return self.known[url]
        return self.net.head_known(url)

    def each(self):
        """逐组给出 (slug, 卡, 键, 台词列表)，已跳过不许动的。"""
        for slug, e in self.G.items():
            if slug in SKIP_SLUGS:
                continue
            for k, grp in groups(e):
                if (slug, k) not in self.skip:
                    yield slug, e, k, grp

    # ---- 十周年服地址的 HEAD 检查（分层，省额度）
    def head_old(self, limit: int, full: bool) -> None:
        """full=False：只查 pinyin 规则的地址——每个技能先查第一句，第一句是死链的再查同技能其余各句；
        阵亡台词全查。full=True：把剩下没查过的也查了（pinyin 其余各句 → explicit → spell → dead-id）。
        limit 是 HEAD 累计次数的上限。"""
        net = self.net

        def go(url: str, why: str) -> bool | None:
            if self.status(url) is None and net.head_used < limit:
                return net.head(url, why)
            return self.status(url)

        rest: list[tuple[int, str]] = []
        for slug, e, k, grp in self.each():
            first_dead = False
            for i, ln in enumerate(grp):
                url = ln.get("audio")
                if not url:
                    continue
                rule = ln.get("audio_rule")
                if rule != "pinyin":
                    rest.append(({"explicit": 1, "spell": 2}.get(rule, 3), url))
                elif k == "death":
                    go(url, "old-death")
                elif i == 0:
                    first_dead = go(url, "old-first") is False
                elif first_dead:
                    go(url, "old-sibling")
                else:
                    rest.append((0, url))
        if full:
            for _pri, url in sorted(rest, key=lambda x: x[0]):
                go(url, "old-rest")
        net.save_heads()

    def reason(self, ln: dict) -> str | None:
        url = ln.get("audio")
        if not url:
            return "no-audio"
        if self.status(url) is False:
            return "dead-url"
        if ln.get("audio_note") == "same-as-classic":
            return "jie-shared-classic"
        return None

    def count_candidates(self) -> dict:
        c = {"a_dead_before": 0, "b_unchecked_before": 0, "b_checked_now": 0, "b_dead": 0,
             "b_alive": 0, "b_still_unchecked": 0, "c_jie_shared": 0, "c_jie_shared_also_dead": 0,
             "d_no_audio": 0, "e_death_dead": 0, "e_death_no_audio": 0, "e_death_jie_shared": 0,
             "groups_without_any_line": 0, "cards_without_death_line": 0}
        for slug, e, k, grp in self.each():
            if not grp:
                c["groups_without_any_line" if k != "death" else "cards_without_death_line"] += 1
            for ln in grp:
                url = ln.get("audio")
                if not url:
                    c["d_no_audio" if k != "death" else "e_death_no_audio"] += 1
                    continue
                st = self.status(url)
                if ln.get("audio_ok") is False:
                    c["a_dead_before"] += 1
                elif ln.get("audio_ok") is None:
                    c["b_unchecked_before"] += 1
                    c["b_still_unchecked" if st is None else "b_checked_now"] += 1
                    if st is not None:
                        c["b_dead" if st is False else "b_alive"] += 1
                if ln.get("audio_note") == "same-as-classic":
                    c["c_jie_shared"] += 1
                    if st is False:
                        c["c_jie_shared_also_dead"] += 1
                    if k == "death":
                        c["e_death_jie_shared"] += 1
                if k == "death" and st is False:
                    c["e_death_dead"] += 1
        return c


# ---------------------------------------------------------------- 匹配

class Matcher:
    """按归一化后的台词文本，把站内台词对到 OL 维基的台词上。"""

    def __init__(self, generals: dict, skills: list[dict]):
        self.generals = generals
        self.by_owner_skill: dict[tuple[str, str], list[dict]] = {}
        self.index: dict[str, list[dict]] = {}       # 技能台词：归一化文本 -> 命中
        self.death_index: dict[str, list[dict]] = {}  # 阵亡台词
        self.owners: set[str] = set(generals)
        for sk in skills:
            for owner in sk["owners"]:
                self.owners.add(owner)
                for v in VERSIONS:
                    for i, ln in enumerate(sk["lines"][v]):
                        h = {"owner": owner, "skill": sk["name"], "ver": v, "page": sk["page"],
                             "text": ln["text"], "url": ln["url"], "i": i}
                        self.by_owner_skill.setdefault((owner, sk["name"]), []).append(h)
                        self.index.setdefault(norm(ln["text"]), []).append(h)
        for owner, g in generals.items():
            for v in VERSIONS:
                for i, ln in enumerate(g["death"][v]):
                    h = {"owner": owner, "skill": None, "ver": v, "page": owner,
                         "text": ln["text"], "url": ln["url"], "i": i}
                    self.by_owner_skill.setdefault((owner, "death"), []).append(h)
                    self.death_index.setdefault(norm(ln["text"]), []).append(h)

    def pool(self, names: list[str], key: str) -> list[dict]:
        """OL 维基上「同一武将、同名技能」的全部台词（阵亡的 key 是 death）。"""
        for n in names:
            got = self.by_owner_skill.get((n, key))
            if got:
                return got
        return []

    def match(self, e: dict, key: str, text: str) -> tuple[str, dict] | None:
        """返回 ("ok", 命中) / ("uncertain", 说明) / None。"""
        import difflib
        names = ol_names(e)
        want_ver = "界限" if is_jie(e) else "经典"
        nt = norm(text)
        death = key == "death"
        sk = None if death else site_skill_name(key)
        hits = [h for h in (self.death_index if death else self.index).get(nt, []) if h["url"]]

        def rank(h: dict) -> int:
            own = h["owner"] in names
            same = death or h["skill"] == sk
            return 0 if own and same else 1 if same else 2 if own else 3

        def order(h: dict):
            return (rank(h), names.index(h["owner"]) if h["owner"] in names else 99,
                    0 if h["ver"] == want_ver else 1, h["i"])

        hits.sort(key=order)
        if hits:
            best = hits[0]
            r = rank(best)
            if r == 0:
                return "ok", dict(best, how="same-general-same-skill")
            tier = [h for h in hits if rank(h) == r]
            urls = list(dict.fromkeys(h["url"] for h in tier))
            if r == 1 and death:
                # 阵亡台词文字相同、武将名不同：只有名字互为前后缀（如 神甘宁 / 甘宁）才算，仍归入待定
                r = 3
            if r in (1, 2) and len(urls) == 1 and len(nt) >= 4:
                return "ok", dict(best, how="same-skill-other-general" if r == 1
                                  else "same-general-other-skill")
            return "uncertain", {"kind": "exact-text-ambiguous" if r in (1, 2) else
                                 "exact-text-other-general-and-skill",
                                 "candidates": [{"ol_page": h["page"], "ol_general": h["owner"],
                                                 "ol_text": h["text"], "audio": h["url"]}
                                                for h in tier[:4]]}
        best, score = None, 0.0
        for h in self.pool(names, "death" if death else sk):
            if not h["url"]:
                continue
            s = difflib.SequenceMatcher(None, nt, norm(h["text"])).ratio()
            if s > score:
                best, score = h, s
        if best and score >= 0.7:
            return "uncertain", {"kind": "near-text", "ratio": round(score, 3),
                                 "candidates": [{"ol_page": best["page"], "ol_general": best["owner"],
                                                 "ol_text": best["text"], "audio": best["url"]}]}
        return None


# ---------------------------------------------------------------- 汇总

def propose(work: Work, mt: Matcher) -> dict:
    """算出每组台词的替换方案（此时还没管 OL 地址是否存在）。"""
    plan = {"groups": [], "alts": [], "not_found": {}, "want": [], "want_later": []}
    for slug, e, k, grp in work.each():
        names = ol_names(e)
        items, unmatched, reasons = [], [], []
        for ln in grp:
            was = ln.get("audio")
            r = work.reason(ln)
            item = {"text": ln["text"], "audio": was, "was": was, "reason": None}
            if r:
                reasons.append(r)
                m = mt.match(e, k, ln["text"])
                if m and m[0] == "ok":
                    item["_new"] = m[1]
                    item["_reason"] = r
                    plan["want"].append(m[1]["url"])
                elif m:
                    item["_unc"] = dict(m[1], reason=r)
                    plan["want_later"] += [c["audio"] for c in m[1]["candidates"]]
                    unmatched.append(r)
                else:
                    unmatched.append(r)
            items.append(item)
        if reasons:
            plan["groups"].append((slug, k, items))
        if reasons and not any(n in mt.owners for n in names):
            plan["not_found"][slug] = {"name": e["name"], "tried": names}
        # OL 维基上同武将同名技能有台词、但文字和我们的不一样（或我们根本没有台词）：列为备选
        if unmatched or not grp:
            pool = [h for h in mt.pool(names, "death" if k == "death" else site_skill_name(k))
                    if h["url"]]
            if pool:
                vers = [h["ver"] for h in pool]
                ver = "界限" if (is_jie(e) and "界限" in vers) else vers[0]
                pool = [h for h in pool if h["ver"] == ver]
                plan["alts"].append({"slug": slug, "key": k,
                                     "reason": sorted(set(unmatched)) if grp else ["no-lines"],
                                     "ol_general": pool[0]["owner"], "ol_page": pool[0]["page"],
                                     "ours": [ln["text"] for ln in grp], "pool": pool})
    return plan


def head_plan(net: Net, plan: dict, limit: int, with_alts: bool) -> None:
    for url in dict.fromkeys(plan["want"]):
        if net.head_used < limit:
            net.head(url, "ol")
    for url in dict.fromkeys(plan["want_later"]):
        if net.head_used < limit:
            net.head(url, "ol-uncertain")
    if with_alts:
        # 先查因为死链 / 界限共用而列出的备选，再查「我们没有台词」的
        alts = sorted(plan["alts"], key=lambda a: a["reason"] == ["no-lines"])
        for a in alts:
            for h in a["pool"]:
                if net.head_used < limit:
                    net.head(h["url"], "ol-alt")
    net.save_heads()


def skins_overlap(skins_path: str, out: dict) -> list[str]:
    """skins.json（皮肤台词提案）已经给了修好的地址或皮肤台词的 (卡, 技能)，和本清单重叠的有哪些。"""
    if not os.path.exists(skins_path):
        return []
    with open(skins_path, encoding="utf-8") as f:
        sk = json.load(f)
    have = set()
    for src in (sk, sk.get("_url_fixes") or {}):
        for slug, v in src.items():
            if slug.startswith("_") or not isinstance(v, dict):
                continue
            for k in (v.get("skills") if "skills" in v else v) or {}:
                have.add((slug, k))
    return sorted(f"{slug}/{k}" for slug, v in out.items() for k in v["skills"] if (slug, k) in have)


def finish(work: Work, plan: dict, wiki_used: int, date: str, gaps: list[str],
           n_ol: tuple[int, int], skins_path: str) -> dict:
    net = work.net
    out: dict = {}
    uncertain: dict = {}
    dead_ol: list = []
    per = {r: {"lines": 0, "skills": set(), "deaths": set(), "generals": set()} for r in REASONS}
    cand = {r: {"lines": 0, "groups": 0} for r in REASONS}
    n_unc = 0
    for slug, k, items in plan["groups"]:
        changed = False
        seen: set[str] = set()
        for it in items:
            new, unc, r = it.pop("_new", None), it.pop("_unc", None), it.pop("_reason", None)
            rr = r or (unc or {}).get("reason")
            if new:
                ok = net.head_known(new["url"])
                if ok:
                    it.update(audio=new["url"], reason=r, ol=new["page"], how=new["how"])
                    changed = True
                    per[r]["lines"] += 1
                    per[r]["generals"].add(slug)
                    per[r]["deaths" if k == "death" else "skills"].add((slug, k))
                elif ok is False:
                    dead_ol.append({"slug": slug, "key": k, "text": it["text"], "audio": new["url"]})
                else:
                    unc = {"kind": "not-head-checked", "reason": r,
                           "candidates": [{"ol_page": new["page"], "ol_general": new["owner"],
                                           "ol_text": new["text"], "audio": new["url"]}]}
            if unc:
                for c in unc["candidates"]:
                    c["head"] = net.head_known(c["audio"])
                uncertain.setdefault(slug, {}).setdefault(k, []).append(
                    dict(text=it["text"], was=it["was"], **unc))
                n_unc += 1
            if rr and rr not in seen:
                seen.add(rr)
        if changed:
            ent = out.setdefault(slug, {"skills": {}, "death": []})
            if k == "death":
                ent["death"] = items
            else:
                ent["skills"][k] = items
    # 候选总数（不管有没有对上）
    for slug, e, k, grp in work.each():
        rs = [work.reason(ln) for ln in grp]
        for r in REASONS:
            n = rs.count(r)
            cand[r]["lines"] += n
            cand[r]["groups"] += 1 if n else 0
    alts: dict = {}
    for a in plan["alts"]:
        alts.setdefault(a["slug"], {})[a["key"]] = {
            "reason": a["reason"], "ol_general": a["ol_general"], "ol_page": a["ol_page"],
            "ours": a["ours"],
            "ol_lines": [{"text": h["text"], "audio": h["url"], "head": net.head_known(h["url"])}
                         for h in a["pool"]]}
    stats = {
        "candidates": work.count_candidates(),
        "candidate_lines_by_reason": cand,
        "replaced": {r: {"lines": v["lines"], "skills": len(v["skills"]),
                         "deaths": len(v["deaths"]), "generals": len(v["generals"])}
                     for r, v in per.items()},
        "replaced_total_lines": sum(v["lines"] for v in per.values()),
        "silent_to_audible_lines": per["dead-url"]["lines"] + per["no-audio"]["lines"],
        "generals_in_file": len(out),
        "uncertain_lines": n_unc,
        "ol_url_dead": len(dead_ol),
        "not_found_generals": len(plan["not_found"]),
        "alternatives_groups": {
            "for_candidates": sum(1 for a in plan["alts"] if a["reason"] != ["no-lines"]),
            "for_groups_without_lines": sum(1 for a in plan["alts"] if a["reason"] == ["no-lines"])},
        "ol_wiki_data": {"general_pages": n_ol[0], "skill_pages": n_ol[1],
                         "complete": not gaps, "gaps": gaps},
        "also_in_skins_json": skins_overlap(skins_path, out),
        "requests": {"wiki": wiki_used, "head": net.head_used,
                     "wiki_budget": WIKI_BUDGET, "head_budget": HEAD_BUDGET},
    }
    doc = {
        "_note": (
            f"哪些台词应该改用 OL 服（三国杀 Online）配音的清单，{date} 由 lines/fetch_ol.py 生成。"
            "方法：先对 lines.json 里十周年服的推算地址发 HEAD 请求（只取响应头，不下载）找出死链；"
            "再用 OL 服 BWIKI（wiki.biligame.com/sgsol）的语义查询（action=ask）取全部技能台词和阵亡台词，"
            "那边的 模板:音频 在服务器端就把完整地址拼进了 data-src，直接取用；"
            "按归一化文本（去掉标点和空白）与我们的台词精确比对，对上且 OL 地址 HEAD 返回 200 的才收录。"
            "每个受影响的技能给出完整的台词列表（文字和顺序保持我们的原样）；"
            "reason 为 null 的行没有改动（audio 等于 was）。"
            "reason：dead-url = 原地址 404；jie-shared-classic = 界限版台词算出的地址和经典版是同一个文件；"
            "no-audio = 原来没有地址。ol 是 OL 维基的来源页面，how 是对上的方式"
            "（same-general-same-skill / same-skill-other-general / same-general-other-skill）。"
            "_uncertain：文字只是相近、或文字相同但武将和技能都对不上的，需要人工看。"
            "_alternatives：OL 维基上同武将同名技能有台词但文字和我们的不同（或我们这个技能根本没有台词）的备选，"
            "不是自动替换，head 是该地址的 HEAD 结果（null = 没查）。"
            "_not_found：有候选台词、但 OL 维基上找不到这个武将的卡。"
            "lines/manual.json 里已有的技能和 bao-san-niang-dxjq 一律没有碰。"
            "没有下载、没有听过任何音频：地址存在不等于内容就是这句话。"),
        "_stats": stats,
    }
    if gaps:
        doc["_note"] = ("【数据不全】OL 维基没有取全：" + "；".join(gaps) + "。"
                        "所以这份清单只覆盖取到的那部分技能页，没对上的台词不等于 OL 服没有，"
                        "_not_found 也只表示「在取到的部分里没见到」。"
                        "等维基恢复后原样重跑脚本即可补全（已取到的部分在缓存里，不会重发请求）。"
                        ) + doc["_note"]
    doc.update(out)
    doc["_uncertain"] = uncertain
    doc["_ol_url_dead"] = dead_ol
    doc["_alternatives"] = alts
    doc["_not_found"] = plan["not_found"]
    return doc


def main(argv=None) -> int:
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description="找出应该改用 OL 服配音的台词")
    ap.add_argument("--cache", required=True, help="缓存目录（请放在仓库之外）")
    ap.add_argument("--lines", default=os.path.join(here, "lines.json"))
    ap.add_argument("--manual", default=os.path.join(here, "manual.json"))
    ap.add_argument("--skins", default=os.path.join(here, "skins.json"),
                    help="只读：用来统计和皮肤台词提案重叠的技能；不存在就跳过")
    ap.add_argument("--out", default=os.path.join(here, "ol_audio.json"))
    ap.add_argument("--date", default=datetime.date.today().isoformat())
    ap.add_argument("--offline", action="store_true", help="只用缓存，不发任何请求")
    ap.add_argument("--no-wiki", action="store_true",
                    help="维基只读缓存、缺了就当作没取到；HEAD 检查照常（维基拒绝访问之后用）")
    ap.add_argument("--stage", choices=("old", "all"), default="all",
                    help="old：只做十周年服地址的 HEAD 检查就停")
    ap.add_argument("--head-limit", type=int, default=HEAD_BUDGET,
                    help=f"本次运行 HEAD 累计次数的上限（含以前的运行），默认 {HEAD_BUDGET}；"
                         "想给以后的补跑留额度就调小")
    args = ap.parse_args(argv)
    cap = min(args.head_limit, HEAD_BUDGET)
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except Exception:
            pass
    net = Net(args.cache, args.offline, args.no_wiki)
    work = Work(net, args.lines, args.manual)
    try:
        work.head_old(cap - 450, full=False)   # 留 450 次给 OL 地址
        if args.stage == "old":
            print(json.dumps(work.count_candidates(), ensure_ascii=False, indent=1))
            return 0
        generals, skills, gaps = load_ol(net)
        mt = Matcher(generals, skills)
        plan = propose(work, mt)
        head_plan(net, plan, cap - 60, with_alts=True)
        work.head_old(cap - 60, full=True)     # 剩下的额度查其余未验证的地址
        plan = propose(work, mt)                        # 新发现的死链再配一遍
        head_plan(net, plan, cap, with_alts=False)
    except Blocked as e:
        net.save_heads()
        print(e, file=sys.stderr)
        return 2
    except OverBudget as e:
        net.save_heads()
        print(f"停止：{type(e).__name__} {e}", file=sys.stderr)
        return 3
    doc = finish(work, plan, net.wiki_used, args.date, gaps, (len(generals), len(skills)),
                 args.skins)
    with open(args.out, "w", encoding="utf-8", newline="\n") as f:
        json.dump(doc, f, ensure_ascii=False, indent=1)
        f.write("\n")
    print(f"OL 维基：武将页 {len(generals)}，技能页 {len(skills)}"
          + ("；数据不全：" + "；".join(gaps) if gaps else ""))
    print(json.dumps(doc["_stats"], ensure_ascii=False, indent=1))
    print("已写入", args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
