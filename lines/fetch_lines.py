#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从三国杀 BWIKI 抓取武将台词，生成 lines.json。

数据来源：https://wiki.biligame.com/sgs/ 的 MediaWiki API（api.php）。
台词在维基上以语义属性（Semantic MediaWiki property）的形式挂在
「分类:技能」「分类:武将」的页面上，因此用 action=ask 批量查询，
全站只需十余次请求，不必逐页抓取武将页面。

用法（建议加 -I 以隔离模式运行）::

    python -I lines/fetch_lines.py \
        --generals site/data/generals.json \
        --cache <仓库外的缓存目录> \
        --out lines/lines.json

规矩：
  * 除 pypinyin（算音频地址要用拼音）外只用标准库；请求严格串行，默认每次间隔 1.1 秒；
  * 所有原始响应都落盘缓存（cache），重跑不会重复请求；
  * 遇到 403 / 412 / 429 或非 JSON 响应立即停止，不做任何规避；
  * 抓回的内容只当数据解析，绝不执行；
  * 音频只算地址；--verify 时对少量地址发 HEAD 请求确认存在，从不下载音频内容。
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import html
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://wiki.biligame.com/sgs/api.php"
WIKI_URL = "https://wiki.biligame.com/sgs/"
USER_AGENT = "sgs-lines-fetcher/0.1"
# 维基首页原文：「若无特殊说明，WIKI内容按 CC BY-NC-SA 协议提供」（2026-12-09 查看）
SOURCE = (
    "台词文本来自 三国杀WIKI（BWIKI，哔哩哔哩游戏维基） " + WIKI_URL + " ，"
    "由该维基的编辑者整理；维基首页声明：「若无特殊说明，WIKI内容按 CC BY-NC-SA 协议提供」。"
    "台词及配音的著作权归游戏《三国杀》的权利人所有。"
)
# 维基 Widget:配音 里拼接音频地址用的前缀（见 README「音频」一节）
AUDIO_BASE = "https://web.sanguosha.com/10/pc/res/assets/runtime/voice/skin/"

VERSIONS = ("经典", "界限", "国战")
# 站内武将名可能带的版本前缀；只在「去掉前缀后的名字确实是维基页面」时才生效
PREFIXES = ("界", "谋", "威", "魔", "武", "合", "星", "军", "乐", "族", "势", "起",
            "魏", "蜀", "吴", "群", "神", "冥", "SP", "sp")

# 人工指定的对应关系：站内武将名（已去掉「·后缀」和「&」）-> (维基页面, 版本)
# 只收录“同一个官方武将、仅写法不同”的情况。
MANUAL: dict[str, tuple[str, str]] = {
    "军麹义": ("麴义", "经典"),  # 异体字 麹 / 麴，站内另加「军」前缀
    "文丑": ("星文丑", "经典"),  # 站内技能 连战/威名 与维基「星文丑」完全同名
}
# 武将页各版本小节的标题 -> 版本名（HTML 兜底解析用）
SECTION_VERSION = {"经典版本": "经典", "界限突破版本": "界限", "国战版本": "国战"}


class Blocked(SystemExit):
    pass


class CacheMiss(SystemExit):
    pass


class Fetcher:
    """串行、限速、带磁盘缓存的 API 客户端。"""

    def __init__(self, cache_dir: str, delay: float, offline: bool = False):
        self.cache_dir = cache_dir
        self.delay = delay
        self.offline = offline
        self.network = 0
        self.cached = 0
        self._last = 0.0
        os.makedirs(cache_dir, exist_ok=True)

    def get(self, params: dict[str, str]) -> dict:
        qs = urllib.parse.urlencode(sorted(params.items()))
        key = hashlib.sha1(qs.encode("utf-8")).hexdigest()
        path = os.path.join(self.cache_dir, key + ".json")
        if os.path.exists(path):
            self.cached += 1
            with open(path, "rb") as f:
                return json.loads(f.read().decode("utf-8"))
        if self.offline:
            raise CacheMiss("离线模式下缺少缓存：" + qs)
        wait = self.delay - (time.monotonic() - self._last)
        if wait > 0:
            time.sleep(wait)
        url = API + "?" + qs
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                status = resp.status
                ctype = resp.headers.get("Content-Type", "")
                body = resp.read()
        except urllib.error.HTTPError as e:
            self._log(qs, e.code)
            raise Blocked(
                f"停止：维基返回 HTTP {e.code}（{e.reason}）。不做规避，请人工确认。\n{url}")
        finally:
            self._last = time.monotonic()
        self.network += 1
        self._log(qs, status)
        text = body.decode("utf-8", errors="replace")
        if status != 200 or "json" not in ctype or not text.lstrip().startswith("{"):
            raise Blocked(
                f"停止：响应不是预期的 JSON（HTTP {status}，Content-Type {ctype!r}），"
                f"可能是验证页面。不做规避。\n{url}\n开头：{text[:200]!r}")
        data = json.loads(text)
        if "error" in data:
            raise SystemExit(f"API 报错：{data['error']}\n{url}")
        with open(path, "wb") as f:  # 只缓存通过检查的响应
            f.write(body)
        return data

    def _log(self, qs: str, status: int) -> None:
        with open(os.path.join(self.cache_dir, "requests.log"), "a", encoding="utf-8") as f:
            f.write(f"{datetime.datetime.now().isoformat(timespec='seconds')}\t{status}\t{qs}\n")

    def widget_sources(self) -> dict[str, dict]:
        """取 Widget:配音 及其读音表的源码（一次请求）。只当文本读，不执行。"""
        data = self.get({"action": "query", "format": "json", "prop": "revisions",
                         "rvprop": "content|ids|timestamp", "rvslots": "main",
                         "titles": WIDGET_TITLE + "|" + WIDGET_TABLE_TITLE})
        out = {}
        for pg in data.get("query", {}).get("pages", {}).values():
            rev = (pg.get("revisions") or [{}])[0]
            out[pg.get("title", "")] = {
                "revid": rev.get("revid"),
                "text": rev.get("slots", {}).get("main", {}).get("*", ""),
            }
        return out

    def category_members(self, category: str) -> list[str]:
        titles: list[str] = []
        cont = ""
        while True:
            params = {"action": "query", "format": "json", "list": "categorymembers",
                      "cmtitle": category, "cmlimit": "500", "cmnamespace": "0"}
            if cont:
                params["cmcontinue"] = cont
            data = self.get(params)
            titles += [m["title"] for m in data["query"]["categorymembers"]]
            cont = data.get("continue", {}).get("cmcontinue", "")
            if not cont:
                return titles

    def page_html(self, title: str) -> str:
        data = self.get({"action": "parse", "format": "json", "page": title, "prop": "text"})
        return data["parse"]["text"]["*"]

    def ask_all(self, conditions: str, printouts: list[str], limit: int = 500) -> dict:
        """分页跑完一条 SMW 查询，返回 {页面名: printouts}。"""
        out: dict[str, dict] = {}
        offset = 0
        while True:
            q = "|".join([conditions] + ["?" + p for p in printouts]
                         + [f"limit={limit}", f"offset={offset}"])
            data = self.get({"action": "ask", "format": "json", "query": q})
            results = data.get("query", {}).get("results", {})
            if isinstance(results, list):  # 空结果时 SMW 返回 []
                results = {}
            for title, row in results.items():
                out[title] = row.get("printouts", {})
            nxt = data.get("query-continue-offset")
            if not nxt or not results:
                break
            offset = int(nxt)
        return out


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):  # 不跟随跳转：跟随会把 HEAD 变成 GET
        return None


class HeadChecker:
    """对音频地址发 HEAD 请求（只要响应头，不下载内容），结果落盘缓存。

    HARD_CAP 是“累计总共”允许检查的地址数（跨多次运行，按缓存文件计），
    不是每次运行的上限。
    """

    HARD_CAP = 150
    HOST_PREFIX = "https://web.sanguosha.com/"

    def __init__(self, cache_dir: str, delay: float):
        self.cache_dir = cache_dir
        self.path = os.path.join(cache_dir, "head-checks.json")
        self.delay = max(delay, 1.0)
        self.network = 0
        self._last = 0.0
        self._opener = urllib.request.build_opener(_NoRedirect)
        self.results: dict[str, dict] = {}
        if os.path.exists(self.path):
            with open(self.path, encoding="utf-8") as f:
                self.results = json.load(f)

    def remaining(self) -> int:
        return max(0, self.HARD_CAP - len(self.results))

    def ok(self, url: str) -> bool | None:
        r = self.results.get(url)
        return None if r is None else bool(r.get("ok"))

    def check(self, url: str, why: str = "sample") -> bool | None:
        """返回 True/False；额度用完返回 None。403/429 等拒绝则抛 Blocked。
        why：sample 是分层随机抽到的；probe 是分析失败原因时特意挑的（不计入命中率）。"""
        if url in self.results:
            return bool(self.results[url].get("ok"))
        if not url.startswith(self.HOST_PREFIX) or self.remaining() <= 0:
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
        if status not in (200, 404):  # 403 / 429 / 5xx / 跳转：一律视为被拒，停下
            raise Blocked(f"停止：音频服务器对 HEAD 返回 HTTP {status}。不做规避，请人工确认。\n{url}")
        ok = status == 200 and ("audio" in ctype or "octet-stream" in ctype)
        self.results[url] = {"status": status, "type": ctype, "length": length, "ok": ok, "why": why,
                             "at": datetime.datetime.now().isoformat(timespec="seconds")}
        with open(self.path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(self.results, f, ensure_ascii=False, indent=1)
        return ok


# ---------------------------------------------------------------- 解析

_SPAN = re.compile(r'<span class="bikit-audio[^"]*"[^>]*?data-src="([^"]*)"[^>]*>\s*</span>', re.S)
_TAG = re.compile(r"<[^>]+>")
_HAS_WORD = re.compile(r"[0-9A-Za-z㐀-鿿]")


def _clean(text: str) -> str:
    text = re.sub(r"<br\s*/?>", " ", text)
    text = html.unescape(_TAG.sub("", text))
    text = re.sub(r"\s+", " ", text).strip()
    return text.strip("/").strip()


# ---------------------------------------------------------------- 拼音与音频地址

# 维基 Widget:配音 的规则是照着 revid 59384 手工移植的；修订号变了就提醒人工复核。
WIDGET_TITLE = "Widget:配音"
WIDGET_TABLE_TITLE = "Widget:测试/json"   # 里面是 var sgsPinYin = {...}，维基自带的读音表
WIDGET_REVID = 59384

# pypinyin 与 pinyin-pro 3.13.0 的分歧表。维基用的是 pinyin-pro；下面两张表是把
# 全站武将名、技能名各算一遍后与 pinyin-pro 逐个对比得到的（见 README「音频」）。
# 值是“pinyin-pro 的结果”，不代表读音正确——目标是还原维基算出来的地址。
# 1) 武将名（pinyin-pro 的 surname 姓氏模式）：整串 -> 各字拼音
NAME_FIX: dict[str, str] = {
    "乐周妃": "yue zhou fei",
    "乐周瑜": "yue zhou yu",
    "乐大乔": "yue da qiao",
    "乐小乔": "yue xiao qiao",
    "乐就": "yue jiu",
    "乐曹植": "yue cao zhi",
    "乐祢衡": "yue mi heng",
    "乐綝": "yue chen",
    "乐蔡文姬": "yue cai wen ji",
    "乐蔡邕": "yue cai yong",
    "乐诸葛果": "yue zhu ge guo",
    "乐貂蝉": "yue diao chan",
    "乐进": "yue jin",
    "乐邹氏": "yue zou shi",
    "吕伯奢": "lv bai she",
    "忙牙长": "mang ya chang",
    "阚泽": "kan ze",
    "雷薄": "lei bo",
}
# 2) 技能名（普通模式）：整串 -> 各字拼音
SKILL_FIX: dict[str, str] = {
    "伺攻": "si gong",
    "伺盗": "si dao",
    "佛宗": "fo zong",
    "卜算": "bu suan",
    "囤储": "tun chu",
    "纵傀": "zong kui",
    "虚猲": "xu he",
    "迁都": "qian dou",
    "追还": "zhui hai",
    "铤险": "ting xian",
    "长姬": "chang ji",
    "骁隽": "xiao jun",
}

PINYIN: "Pinyinizer | None" = None  # main() 里初始化


def parse_pinyin_table(js_text: str) -> dict[str, list[str]]:
    """把维基的 sgsPinYin 表（一段 JS 对象字面量）当纯文本解析，不执行。"""
    table: dict[str, list[str]] = {}
    for m in re.finditer(r"""(?m)^\s*['"]?([^\s:'",{}]+)['"]?\s*:\s*['"]([^'"]*)['"]\s*,?\s*$""",
                         js_text):
        table[m.group(1)] = m.group(2).split()
    return table


class Pinyinizer:
    """还原 Widget:配音 里的 ppy()：pinyin-pro + customPinyin(sgsPinYin)。"""

    def __init__(self, custom: dict[str, list[str]]):
        try:
            from pypinyin import Style, lazy_pinyin
        except ImportError:
            raise SystemExit("缺少 pypinyin：请先 pip install pypinyin（见仓库 requirements.txt）")
        self._lazy = lambda s: lazy_pinyin(s, style=Style.NORMAL, v_to_u=False,
                                           errors=lambda x: list(x))
        # 长的词条优先，与 pinyin-pro 的行为一致（实测）
        self.custom = sorted(custom.items(), key=lambda kv: (-len(kv[0]), kv[0]))

    def _base(self, s: str, fix: dict[str, str]) -> list[str]:
        if s in fix:
            syl = fix[s].split()
            if len(syl) == len(s):
                return syl
        syl = self._lazy(s)
        if len(syl) != len(s):  # 保证一字一项
            syl = [(self._lazy(ch) or [ch])[0] for ch in s]
        return syl

    def syllables(self, s: str, name_mode: bool) -> list[str]:
        """自定义词条按出现位置写入拼音（音节数可以多于或少于字数：多出来的
        顺延到后面的位置，会被后面普通汉字自己的拼音盖掉；少了就是把字吃掉），
        其余的字用普通拼音。这是对 pinyin-pro 3.13.0 实测行为的归纳。"""
        base = self._base(s, NAME_FIX if name_mode else SKILL_FIX)
        taken = [False] * len(s)
        out: dict[int, str] = {}
        for key, syl in self.custom:
            start = 0
            while True:
                i = s.find(key, start)
                if i < 0:
                    break
                start = i + 1
                if any(taken[i:i + len(key)]):
                    continue
                for j in range(len(key)):
                    taken[i + j] = True
                for j, y in enumerate(syl):
                    out[i + j] = y
        for i, y in enumerate(base):
            if not taken[i]:
                out[i] = y
        return [out[i] for i in sorted(out)]

    def ppy(self, s: str, mode: int) -> str:
        """mode 0：武将名小写（目录）；1：武将名各字首字母大写；2：技能名各字首字母大写。"""
        py = self.syllables(s, mode in (0, 1))
        res = []
        for y in py:
            if not y:
                continue
            if mode in (1, 2):
                y = y[0].upper() + y[1:]
            i = y.find("v")  # 维基脚本：v（ü）不在首尾时改成 u，如 lve -> lue；lv 不变
            if 0 < i < len(y) - 1:
                y = y.replace("v", "u", 1)
            res.append(y)
        return re.sub(r"\s+", "", "".join(res))


def audio_from_ref(ref: str) -> tuple[str | None, str | None]:
    """照搬维基 Widget:配音 的 TranToPinYin()，返回 (音频地址, 用的是哪条规则)。

    规则名：spell / dead-id / explicit / pinyin。算不出来就是 (None, None)。
    """
    if "#" not in ref:
        return None, None
    parts = ref.split("#")
    v1 = [s for s in parts[0].split(",") if s]
    v2 = [s for s in parts[1].split(",") if s]
    if not v1:
        return None, None
    dead = "_Dead" if "阵亡" in v2 else ""
    if "spell" in ref:
        rule = "spell"
        src = "1-spell/" + v1[0] + ("_" + v1[1] if len(v1) > 1 else "")
    elif "charDead_" in ref:
        rule = "dead-id"
        src = "dead/" + v1[0]
    elif len(v1[0]) > 2:
        rule = "explicit"
        if dead and "_" not in v1[0]:
            src = v1[0] + dead
        else:
            src = v1[0] + ("_0" + v1[1] if len(v1) > 1 else "")
    elif re.search(r"[\u4e00-\u9fa5]", ref) and PINYIN is not None:
        rule = "pinyin"
        if dead:
            if not v2:
                return None, None
            src = PINYIN.ppy(v2[0], 0) + v1[0] + "/" + PINYIN.ppy(v2[0], 1) + dead
        else:
            if len(v2) < 2:
                return None, None
            src = (PINYIN.ppy(v2[0], 0) + v1[0] + "/" + PINYIN.ppy(v2[0], 1) + "_"
                   + PINYIN.ppy(v2[1], 2) + "_0" + (v1[1] if len(v1) > 1 else "1"))
    else:
        return None, None
    if re.search(r"[^\x21-\x7e]", src):  # 结果里还有中文等字符：不是可用的地址
        return None, None
    return AUDIO_BASE + src + ".mp3", rule


def make_line(text: str, ref: str | None) -> dict:
    line = {"text": text, "audio": None, "audio_ref": ref}
    if ref:
        url, rule = audio_from_ref(ref)
        if url:
            line["audio"] = url
            line["audio_rule"] = rule
    return line


def parse_lines(values: list) -> list[dict]:
    """把属性值（一段 HTML：台词文本 + 配音 span，以 / 分隔）拆成台词列表。"""
    lines: list[dict] = []
    for raw in values or []:
        if not isinstance(raw, str):
            continue
        pos = 0
        for m in _SPAN.finditer(raw):
            text = _clean(raw[pos:m.start()])
            pos = m.end()
            if not _HAS_WORD.search(text):  # 「。」之类的占位符
                continue
            ref = html.unescape(m.group(1))
            lines.append(make_line(text, ref))
        for part in raw[pos:].split("/"):  # 没有配音标记的尾巴
            text = _clean(part)
            if _HAS_WORD.search(text):
                lines.append(make_line(text, None))
    return lines


def parse_general_html(page_html: str) -> dict:
    """HTML 兜底：从武将页渲染结果里取各版本小节的阵亡台词。

    个别武将页不在 SMW 查询结果里（原因不明），只能解析页面本身。
    """
    text = re.sub(r"<script.*?</script>|<style.*?</style>", "", page_html, flags=re.S)
    parts = re.split(r'class="mw-headline" id="([^"]+)"', text)
    versions: list[str] = []
    death = {v: [] for v in VERSIONS}
    for i in range(1, len(parts) - 1, 2):
        ver = SECTION_VERSION.get(html.unescape(parts[i]))
        if not ver:
            continue
        versions.append(ver)
        m = re.search(r">\s*阵亡\s*</div>\s*<div[^>]*>(.*?)</div>", parts[i + 1], flags=re.S)
        if m:
            death[ver] = parse_lines([m.group(1)])
    return {"versions": versions, "death": death, "via": "parse"}


def first(values, default=""):
    for v in values or []:
        if isinstance(v, dict):
            v = v.get("fulltext", "")
        if v not in ("", None):
            return v
    return default


def names(values) -> list[str]:
    out = []
    for v in values or []:
        if isinstance(v, dict):
            v = v.get("fulltext", "")
        if isinstance(v, str) and v:
            out.append(v)
    return out


def build_wiki_db(fx: Fetcher):
    g_raw = fx.ask_all("[[分类:武将]]",
                       ["武将名", "武将版本"] + [v + "阵亡台词" for v in VERSIONS])
    s_raw = fx.ask_all("[[分类:技能]]",
                       ["技能名", "所属武将", "是衍生技", "技能序号"]
                       + [v + "技能台词" for v in VERSIONS])
    generals: dict[str, dict | None] = {}
    # 分类成员列表才是完整的页面清单；SMW 查询会漏掉少数页面，值先记 None，
    # 用到时再由 ensure_general() 解析页面 HTML 补上。
    for title in fx.category_members("分类:武将"):
        generals[title] = None
    for title, po in g_raw.items():
        if "#" in title:
            continue
        generals[title] = {
            "versions": names(po.get("武将版本")),
            "death": {v: parse_lines(po.get(v + "阵亡台词")) for v in VERSIONS},
            "via": "ask",
        }
    by_owner: dict[str, list[dict]] = {}
    by_name: dict[str, list[dict]] = {}
    n_skills = 0
    for title, po in s_raw.items():
        if "#" in title:
            continue
        n_skills += 1
        sk = {
            "page": title,
            "name": str(first(po.get("技能名"), title)),
            "owners": names(po.get("所属武将")),
            "derived": first(po.get("是衍生技")) == "是",
            "order": first(po.get("技能序号"), 999),
            "lines": {v: parse_lines(po.get(v + "技能台词")) for v in VERSIONS},
        }
        if not isinstance(sk["order"], (int, float)):
            sk["order"] = 999
        for o in sk["owners"]:
            by_owner.setdefault(o, []).append(sk)
        by_name.setdefault(sk["name"], []).append(sk)
    for lst in by_owner.values():
        lst.sort(key=lambda s: (s["order"], s["name"]))
    return generals, by_owner, by_name, n_skills


# ---------------------------------------------------------------- 匹配

def site_base_name(name: str) -> str:
    """站内显示名 -> 用于找维基页面的名字：去掉「·技能牌后缀」和「&」。"""
    return name.split("·", 1)[0].replace("&", "").strip()


def site_skill_name(n: str) -> str:
    """技能牌上的技能名带点数前缀（如「A 智迟」「10 鸡肋」），去掉再匹配。"""
    return re.sub(r"^(?:A|[2-9]|10|J|Q|K)\s+", "", n).strip()


def ensure_general(page: str, generals: dict, fx: Fetcher) -> dict:
    if generals[page] is None:
        generals[page] = parse_general_html(fx.page_html(page))
    return generals[page]


def match_page(name: str, generals: dict, fx: Fetcher) -> tuple[str | None, str, str]:
    """返回 (维基页面, 版本, 匹配方式)。"""
    n = site_base_name(name)
    if n in generals:
        return n, "经典", "exact"
    if n in MANUAL:
        page, ver = MANUAL[n]
        if page in generals:
            return page, ver, "manual"
    if n.startswith("界") and n[1:] in generals:
        if "界限" in ensure_general(n[1:], generals, fx)["versions"]:
            return n[1:], "界限", "jie-section"
        return n[1:], "经典", "base-name"
    for p in PREFIXES:
        if n.startswith(p) and len(n) > len(p) and n[len(p):] in generals:
            return n[len(p):], "经典", "base-name"
    return None, "经典", "none"


def pick_lines(sk: dict, version: str) -> tuple[list[dict], str | None]:
    """优先取指定版本的台词，没有就按 经典→界限→国战 顺延。"""
    for v in (version,) + tuple(x for x in VERSIONS if x != version):
        if sk["lines"][v]:
            return sk["lines"][v], v
    return [], None


def build_entry(card: dict, page: str | None, version: str, how: str,
                generals: dict, by_owner: dict, by_name: dict, fx: Fetcher) -> dict:
    info = ensure_general(page, generals, fx) if page else None
    entry = {
        "name": card["name"],
        "kind": card.get("kind", "general"),
        "wiki_page": page,
        "wiki_version": version if page else None,
        "match": how,
        "wiki_data": info["via"] if info else None,
        "skills": {},
        "skill_notes": {},
        "death": [],
        "other": {},
        "borrowed": {},
    }
    own = by_owner.get(page, []) if page else []
    used: set[int] = set()
    for s in card.get("skills", []):
        key = s["n"]
        want = site_skill_name(key)
        found: list[dict] = []
        for sk in own:
            if sk["name"] == want:
                lines, v = pick_lines(sk, version)
                used.add(id(sk))
                if lines:
                    found = lines
                    if v != version:
                        entry["skill_notes"][key] = {"version": v}
                    break
        entry["skills"][key] = found
        if not found:
            # 同名技能挂在别的维基武将名下：只作候选，不算进 skills
            cands = []
            for sk in by_name.get(want, []):
                if id(sk) in used:
                    continue
                for v in VERSIONS:
                    if sk["lines"][v]:
                        cands.append({"wiki_general": "、".join(sk["owners"]) or None,
                                      "wiki_skill_page": sk["page"],
                                      "version": v, "lines": sk["lines"][v]})
            if cands:
                entry["borrowed"][key] = cands
    if page:
        d = info["death"]
        entry["death"] = d[version] or next((d[v] for v in VERSIONS if d[v]), [])
        for sk in own:
            if id(sk) in used:
                continue
            lines = sk["lines"][version]  # 只收所选版本里有台词的技能
            if lines:
                k = sk["name"]
                while k in entry["other"]:
                    k += "'"
                entry["other"][k] = lines
    return entry


# ---------------------------------------------------------------- 人工复核（review）

def load_reviews(review_dir: str | None, warn) -> tuple[dict[str, dict], list[str]]:
    """读 <dir>/part-*.json，合并成 {slug: 复核条目}。目录不存在就是空。"""
    reviews: dict[str, dict] = {}
    files: list[str] = []
    if not review_dir or not os.path.isdir(review_dir):
        return reviews, files
    for fn in sorted(os.listdir(review_dir)):
        if not re.fullmatch(r"part-.*\.json", fn):
            continue
        try:
            with open(os.path.join(review_dir, fn), encoding="utf-8-sig") as f:
                data = json.load(f)
        except (OSError, ValueError) as e:
            warn(f"复核文件 {fn} 读不了，跳过：{e}")
            continue
        if not isinstance(data, dict):
            warn(f"复核文件 {fn} 顶层不是对象，跳过")
            continue
        files.append(fn)
        for slug, rv in data.items():
            if not isinstance(rv, dict):
                warn(f"{fn}: {slug} 的条目不是对象，跳过")
                continue
            if slug in reviews:
                warn(f"{fn}: {slug} 在 {reviews[slug]['_file']} 里已有条目，以后出现的为准")
            reviews[slug] = dict(rv, _file=fn)
    return reviews, files


def _skill_key(entry: dict, name: str) -> str | None:
    """复核文件里的技能名 -> entry["skills"] 的键（技能牌的键带点数前缀）。"""
    if name in entry["skills"]:
        return name
    for k in entry["skills"]:
        if site_skill_name(k) == site_skill_name(name):
            return k
    return None


def _owner_ok(want: str | None, owners: list[str]) -> bool:
    return not want or want in owners or want == "、".join(owners)


def apply_review(card: dict, base: dict, rv: dict, generals: dict, by_owner: dict,
                 by_name: dict, by_page: dict, fx: Fetcher, warn, stats: dict) -> dict:
    """把一条复核意见套到一张卡上。base 是自动匹配的结果，不会被修改；
    skills 里的指针一律对照 base["borrowed"]（复核者看到的那份候选）来解析。"""
    slug = card["slug"]
    src = rv.get("_file", "")
    for k in rv:
        if k not in ("wiki_page", "wiki_version", "skills", "skill_alias", "death_from",
                     "note", "_file"):
            warn(f"{src}: {slug} 有不认识的键 {k!r}，忽略")
    page, version = base["wiki_page"], base["wiki_version"] or "经典"
    if "wiki_page" in rv:
        wp = rv["wiki_page"]
        if wp is None:
            page = None
        elif wp in generals:
            page = wp
            if wp != base["wiki_page"]:
                version = "经典"
        else:
            warn(f"{src}: {slug} 的 wiki_page {wp!r} 不是维基武将页，忽略")
    wv = rv.get("wiki_version")
    if wv:
        if wv in VERSIONS:
            version = wv
        else:
            warn(f"{src}: {slug} 的 wiki_version {wv!r} 无效，忽略")
    entry = None
    if (page, version if page else None) != (base["wiki_page"], base["wiki_version"]):
        try:
            entry = build_entry(card, page, version, "review", generals, by_owner, by_name, fx)
            entry["match_auto"] = {"wiki_page": base["wiki_page"],
                                   "wiki_version": base["wiki_version"], "match": base["match"]}
            stats["page"] += 1
        except CacheMiss as e:
            warn(f"{src}: {slug} 改用页面 {page!r} 需要联网取数据（{e}），本次未应用")
    if entry is None:  # 页面没变：复制一份，免得改到 base
        entry = dict(base, skills=dict(base["skills"]), skill_notes=dict(base["skill_notes"]))
        version = base["wiki_version"] or "经典"

    for name, ptr in (rv.get("skills") or {}).items():
        key = _skill_key(entry, name)
        if key is None:
            warn(f"{src}: {slug} 没有技能 {name!r}，忽略")
            continue
        if ptr is None:  # 复核过，没有合适的台词
            if entry["skills"][key]:
                warn(f"{src}: {slug} 的 {name} 被复核为“无合适台词”，清掉自动匹配到的 "
                     f"{len(entry['skills'][key])} 条")
            entry["skills"][key] = []
            entry["skill_notes"][key] = {"via": "review", "reviewed": "none"}
            stats["none"] += 1
            continue
        if not isinstance(ptr, dict):
            warn(f"{src}: {slug} 的 {name} 指针格式不对，忽略")
            continue
        wg, wsp, pv = ptr.get("wiki_general"), ptr.get("wiki_skill_page"), ptr.get("version")
        lines, got_v = None, pv
        for cand in base["borrowed"].get(key, []):
            if (cand["wiki_skill_page"] == wsp and (not pv or cand["version"] == pv)
                    and _owner_ok(wg, (cand["wiki_general"] or "").split("、"))):
                lines, got_v = cand["lines"], cand["version"]
                break
        if lines is None:  # 不在候选里（比如技能本来就在原页面下）：直接按技能页名查维基数据
            sk = by_page.get(wsp)
            if sk and _owner_ok(wg, sk["owners"]):
                vs = (pv,) if pv in VERSIONS else VERSIONS
                for v in vs:
                    if sk["lines"][v]:
                        lines, got_v = sk["lines"][v], v
                        break
        if lines is None:
            warn(f"{src}: {slug} 的 {name} 指向 {wg}/{wsp}/{pv}，找不到这份台词，忽略")
            continue
        entry["skills"][key] = lines
        entry["skill_notes"][key] = {"from": wg, "wiki_skill_page": wsp, "version": got_v,
                                     "via": "review"}
        stats["skills"] += 1

    for name, al in (rv.get("skill_alias") or {}).items():
        key = _skill_key(entry, name)
        if key is None:
            warn(f"{src}: {slug} 没有技能 {name!r}（skill_alias），忽略")
            continue
        if not isinstance(al, dict) or not al.get("wiki_skill"):
            warn(f"{src}: {slug} 的 skill_alias[{name}] 格式不对，忽略")
            continue
        wg, ws = al.get("wiki_general"), al["wiki_skill"]
        want_v = al.get("version") if al.get("version") in VERSIONS else version
        lines = got_v = hit = None
        for sk in by_name.get(ws, []):
            if _owner_ok(wg, sk["owners"]):
                lines, got_v = pick_lines(sk, want_v)
                if lines:
                    hit = sk
                    break
        if not hit:
            warn(f"{src}: {slug} 的 skill_alias[{name}] 指向 {wg}/{ws}，找不到台词，忽略")
            continue
        entry["skills"][key] = lines
        entry["skill_notes"][key] = {"from": wg or "、".join(hit["owners"]), "wiki_skill": ws,
                                     "wiki_skill_page": hit["page"], "version": got_v,
                                     "via": "review"}
        stats["alias"] += 1

    df = rv.get("death_from")
    if df:
        if df not in generals:
            warn(f"{src}: {slug} 的 death_from {df!r} 不是维基武将页，忽略")
        else:
            try:
                d = ensure_general(df, generals, fx)["death"]
                dv = version if d.get(version) else next((v for v in VERSIONS if d[v]), None)
                if df != entry["wiki_page"] or dv != entry["wiki_version"]:
                    entry["death"] = d[dv] if dv else []
                    entry["death_note"] = {"from": df, "version": dv, "via": "review"}
                    stats["death"] += 1
            except CacheMiss as e:
                warn(f"{src}: {slug} 的 death_from {df!r} 需要联网取数据（{e}），本次未应用")
    if rv.get("note"):
        entry["review_note"] = rv["note"]
    entry["review"] = src
    stats["cards"] += 1
    return entry


def build(cards: list[dict], generals: dict, by_owner: dict, by_name: dict, fx: Fetcher,
          reviews: dict | None = None, warn=print) -> tuple[dict, dict]:
    reviews = reviews or {}
    by_page = {sk["page"]: sk for lst in by_name.values() for sk in lst}
    stats = {"cards": 0, "page": 0, "skills": 0, "alias": 0, "none": 0, "death": 0}
    out: dict[str, dict] = {}
    for card in cards:
        page, version, how = match_page(card["name"], generals, fx)
        entry = build_entry(card, page, version, how, generals, by_owner, by_name, fx)
        rv = reviews.get(card["slug"])
        if rv:
            entry = apply_review(card, entry, rv, generals, by_owner, by_name, by_page,
                                 fx, warn, stats)
        out[card["slug"]] = entry
    for slug in reviews:
        if slug not in out:
            warn(f"{reviews[slug].get('_file', '')}: 站内没有 slug {slug!r}，忽略")
    return out, stats


# ---------------------------------------------------------------- 音频：标注与抽查

def _norm_text(t: str) -> str:
    return re.sub(r"[^0-9A-Za-z㐀-鿿]", "", t or "")


def flag_same_as_classic(generals: dict, by_name: dict) -> None:
    """同一技能（或同一武将的阵亡）的非经典版本台词，如果算出来的地址和经典版本某条
    台词相同、而台词文本不同，就标 audio_note = same-as-classic：这个地址放出来的
    多半是经典版本的那一句。文本也相同的不标（同一句话，同一个文件，没有问题）。"""
    groups = [sk["lines"] for lst in by_name.values() for sk in lst]
    groups += [g["death"] for g in generals.values() if g]
    for lines in groups:
        classic = {ln["audio"]: _norm_text(ln["text"]) for ln in lines["经典"] if ln["audio"]}
        for v in VERSIONS[1:]:
            for ln in lines[v]:
                if ln["audio"] in classic and classic[ln["audio"]] != _norm_text(ln["text"]):
                    ln["audio_note"] = "same-as-classic"


def emitted_lines(result: dict, with_borrowed: bool = False):
    """逐条给出 (slug, 台词)。同一条台词可能出现在多张卡上。"""
    for slug, g in result.items():
        for v in g["skills"].values():
            for ln in v:
                yield slug, ln
        for ln in g["death"]:
            yield slug, ln
        for v in g["other"].values():
            for ln in v:
                yield slug, ln
        if with_borrowed:
            for cands in g["borrowed"].values():
                for c in cands:
                    for ln in c["lines"]:
                        yield slug, ln


def line_branch(ln: dict) -> str:
    rule = ln.get("audio_rule") or "?"
    if rule in ("pinyin", "explicit") and "阵亡" in (ln.get("audio_ref") or ""):
        return rule + "-dead"
    return rule


VERIFY_SHARE = (("pinyin", 0.50), ("pinyin-dead", 0.16), ("spell", 0.10),
                ("dead-id", 0.08), ("explicit", 0.12), ("explicit-dead", 0.04))


def pick_sample(result: dict, checked: set[str], n: int, seed: int = 20261209) -> list[str]:
    """分层抽样：按规则分支分配名额，每个分支里尽量一个维基武将只抽一条。"""
    rng = random.Random(seed)
    pools: dict[str, dict[str, list[str]]] = {}
    for _slug, ln in emitted_lines(result):
        url = ln.get("audio")
        if not url or url in checked:
            continue
        who = (ln.get("audio_ref") or "").split("#")[-1].split(",")[0] or url.rsplit("/", 2)[-2]
        urls = pools.setdefault(line_branch(ln), {}).setdefault(who, [])
        if url not in urls:
            urls.append(url)
    picked: list[str] = []
    order: dict[str, list[str]] = {}
    for br, by_who in sorted(pools.items()):
        whos = sorted(by_who)
        rng.shuffle(whos)
        for w in whos:
            rng.shuffle(by_who[w])
        seq = []
        while any(by_who[w] for w in whos):  # 一轮只从每个武将拿一条
            for w in whos:
                if by_who[w]:
                    seq.append(by_who[w].pop())
        order[br] = seq
    share = dict(VERIFY_SHARE)
    for br, seq in order.items():
        k = int(round(n * share.get(br, 0.02)))
        picked += seq[:k]
        order[br] = seq[k:]
    rest = [u for br in ("pinyin", "pinyin-dead", "explicit", "spell", "dead-id")
            for u in order.get(br, [])]
    for u in rest:  # 某个分支不够抽时，名额让给别的分支
        if len(picked) >= n:
            break
        if u not in picked:
            picked.append(u)
    return picked[:n]


def apply_head_results(result: dict, generals: dict, by_name: dict, head: HeadChecker) -> None:
    """只给真正检查过的地址写 audio_ok；没检查过的不写这个字段。"""
    def mark(ln: dict) -> None:
        ok = head.ok(ln["audio"]) if ln.get("audio") else None
        if ok is not None:
            ln["audio_ok"] = ok
    for lst in by_name.values():
        for sk in lst:
            for v in VERSIONS:
                for ln in sk["lines"][v]:
                    mark(ln)
    for g in generals.values():
        if g:
            for v in VERSIONS:
                for ln in g["death"][v]:
                    mark(ln)
    for _slug, ln in emitted_lines(result, with_borrowed=True):
        mark(ln)


def head_stats(generals: dict, by_name: dict, head: HeadChecker) -> tuple[dict, int]:
    """按规则分支统计随机抽查的结果（按不重复的地址计）。返回 ({分支: [命中, 总数]}, 不计入的地址数)。"""
    branch: dict[str, str] = {}
    for lst in by_name.values():
        for sk in lst:
            for v in VERSIONS:
                for ln in sk["lines"][v]:
                    if ln.get("audio"):
                        branch.setdefault(ln["audio"], line_branch(ln))
    for g in generals.values():
        if g:
            for v in VERSIONS:
                for ln in g["death"][v]:
                    if ln.get("audio"):
                        branch.setdefault(ln["audio"], line_branch(ln))
    st: dict[str, list[int]] = {}
    other = 0
    for url, r in head.results.items():
        br = branch.get(url)
        if br is None or r.get("why", "sample") != "sample":
            other += 1  # 分析失败原因时特意挑的地址，或试的别的写法：不计入命中率
            continue
        c = st.setdefault(br, [0, 0])
        c[1] += 1
        c[0] += 1 if r.get("ok") else 0
    return st, other


def summarize(result: dict, review_stats: dict | None = None,
              hstats: tuple[dict, int] | None = None) -> str:
    gs = list(result.values())
    cnt: dict[str, int] = {}
    for g in gs:
        cnt[g["match"]] = cnt.get(g["match"], 0) + 1
    n_sk = sum(len(g["skills"]) for g in gs)
    n_sk_ok = sum(1 for g in gs for v in g["skills"].values() if v)
    n_sk_review = sum(1 for g in gs for n in g["skill_notes"].values()
                      if n.get("via") == "review" and "from" in n)
    n_sk_none = sum(1 for g in gs for n in g["skill_notes"].values()
                    if n.get("reviewed") == "none")
    n_sk_borrow = sum(1 for g in gs for k in g["borrowed"] if not g["skills"].get(k))
    all_lines = [ln for _s, ln in emitted_lines(result)]
    n_audio = sum(1 for ln in all_lines if ln["audio"])
    n_ref = sum(1 for ln in all_lines if ln["audio_ref"])
    by_rule: dict[str, int] = {}
    for ln in all_lines:
        if ln["audio"]:
            by_rule[line_branch(ln)] = by_rule.get(line_branch(ln), 0) + 1
    n_ok = sum(1 for ln in all_lines if ln.get("audio_ok") is True)
    n_bad = sum(1 for ln in all_lines if ln.get("audio_ok") is False)
    n_same = sum(1 for ln in all_lines if ln.get("audio_note") == "same-as-classic")
    rows = [
        f"站内卡牌            {len(gs)}",
        f"靠解析页面 HTML 补数据的卡牌 {sum(1 for g in gs if g['wiki_data'] == 'parse')}",
        "匹配方式            " + "  ".join(f"{k}={v}" for k, v in sorted(cnt.items())),
        f"站内技能            {n_sk}（有台词 {n_sk_ok}，无 {n_sk - n_sk_ok}；"
        f"有台词的里面 {n_sk_review} 个来自人工复核；"
        f"无台词的里面 {n_sk_none} 个是复核后判定没有合适台词，"
        f"另有 {n_sk_borrow} 个在 borrowed 里有同名候选尚未采用）",
        f"有阵亡台词的卡牌    {sum(1 for g in gs if g['death'])}",
        f"台词条数（skills+death+other，不含 borrowed） {len(all_lines)}",
        f"  其中 audio 有地址 {n_audio}；只有 audio_ref {n_ref - n_audio}；两者皆无 {len(all_lines) - n_ref}",
        "  地址按规则分支      " + "  ".join(f"{k}={v}" for k, v in sorted(by_rule.items())),
        f"  标了 same-as-classic 的台词 {n_same}",
        f"  HEAD 抽查过的台词   {n_ok + n_bad}（audio_ok=true {n_ok}，false {n_bad}）；其余 {n_audio - n_ok - n_bad} 条地址未验证",
    ]
    if hstats is not None:
        st, other = hstats
        tot_ok = sum(c[0] for c in st.values())
        tot = sum(c[1] for c in st.values())
        rows.append(f"HEAD 抽查（按不重复地址计）{tot_ok}/{tot} 可用"
                    + (f"；另有 {other} 个分析失败原因时特意挑的地址，不计入" if other else ""))
        for br in sorted(st):
            ok, n = st[br]
            rows.append(f"  {br:<14}{ok}/{n}" + (f"  {ok * 100 // n}%" if n else ""))
    if review_stats is not None:
        r = review_stats
        rows.append(f"人工复核            涉及 {r['cards']} 张卡：改页面/版本 {r['page']}，"
                    f"技能指针 {r['skills']}，技能别名 {r['alias']}，判定无台词 {r['none']}，"
                    f"阵亡台词改取 {r['death']}")
    return "\n".join(rows)


def main(argv=None) -> int:
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description="从三国杀 BWIKI 抓取武将台词")
    ap.add_argument("--generals", required=True, help="site/data/generals.json 的路径")
    ap.add_argument("--cache", required=True, help="原始响应缓存目录（请放在仓库之外）")
    ap.add_argument("--out", required=True, help="输出 lines.json 的路径")
    ap.add_argument("--delay", type=float, default=1.1, help="两次请求的最小间隔秒数，默认 1.1")
    ap.add_argument("--offline", action="store_true", help="只用缓存，缺缓存就报错；也不发 HEAD 请求")
    ap.add_argument("--review", default=os.path.join(here, "review"),
                    help="人工复核目录，读其中的 part-*.json；默认 lines/review，不存在就跳过")
    ap.add_argument("--verify", type=int, default=0, metavar="N",
                    help="再抽 N 个还没检查过的音频地址发 HEAD 请求；"
                         f"累计（含以前的运行）最多 {HeadChecker.HARD_CAP} 个")
    args = ap.parse_args(argv)
    if args.delay < 1.0:
        ap.error("--delay 不得小于 1 秒")
    if args.verify and args.offline:
        ap.error("--verify 需要联网，不能和 --offline 一起用")
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except Exception:
            pass
    warnings: list[str] = []

    def warn(msg: str) -> None:
        warnings.append(msg)
        print("警告：" + msg, file=sys.stderr)

    with open(args.generals, encoding="utf-8") as f:
        cards = json.load(f)["cards"]
    fx = Fetcher(args.cache, args.delay, args.offline)

    global PINYIN
    widget = fx.widget_sources()
    revid = widget.get(WIDGET_TITLE, {}).get("revid")
    if revid != WIDGET_REVID:
        warn(f"{WIDGET_TITLE} 的修订号是 {revid}，脚本移植的是 {WIDGET_REVID}，规则可能已变，请人工复核")
    table = parse_pinyin_table(widget.get(WIDGET_TABLE_TITLE, {}).get("text", ""))
    if not table:
        warn(f"没能从 {WIDGET_TABLE_TITLE} 解析出读音表")
    PINYIN = Pinyinizer(table)

    generals, by_owner, by_name, n_skills = build_wiki_db(fx)
    reviews, review_files = load_reviews(args.review, warn)
    result, review_stats = build(cards, generals, by_owner, by_name, fx, reviews, warn)
    flag_same_as_classic(generals, by_name)

    head = HeadChecker(args.cache, args.delay)
    blocked = None
    if args.verify:
        todo = pick_sample(result, set(head.results), min(args.verify, head.remaining()))
        print(f"HEAD 抽查：本次 {len(todo)} 个地址（累计额度还剩 {head.remaining()}）")
        try:
            for url in todo:
                head.check(url)
        except Blocked as e:
            blocked = e
    apply_head_results(result, generals, by_name, head)

    doc = {
        "_source": SOURCE,
        "_fetched": datetime.date.today().isoformat(),
        "_audio_note": "audio 是按维基 Widget:配音 的规则算出来的地址（audio_rule 记是哪条规则），"
                       "不是维基给的现成链接；只有带 audio_ok 的才用 HEAD 请求验证过，"
                       "audio_ok=false 表示该地址不存在；audio_note=same-as-classic 表示这个地址"
                       "多半是经典版本的那一句。audio_ref 是维基原始的配音标记（data-src）。详见 README。",
        "_review": {"files": review_files, **review_stats},
        "generals": result,
    }
    with open(args.out, "w", encoding="utf-8", newline="\n") as f:
        json.dump(doc, f, ensure_ascii=False, indent=1)
        f.write("\n")
    print(f"维基数据：武将页 {len(generals)}，技能页 {n_skills}；读音表 {len(table)} 条")
    print(f"本次网络请求：维基 {fx.network} 次（命中缓存 {fx.cached} 次），"
          f"音频服务器 HEAD {head.network} 次（累计检查过 {len(head.results)} 个地址）")
    print("复核文件：" + ("、".join(review_files) if review_files else "无"))
    print(summarize(result, review_stats if review_files else None,
                    head_stats(generals, by_name, head) if head.results else None))
    if warnings:
        print(f"警告 {len(warnings)} 条（见上方 stderr）")
    print("已写入", args.out)
    if blocked:
        print(blocked, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
