#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""三国杀背景音乐（BGM）目录的取数工具。只用标准库（stdlib）。

只取网页 / 接口的文本用来读元数据（metadata）；对音频地址只发 HEAD 请求
（只要响应头，不取内容）。本脚本没有任何下载音频正文的代码路径。

用法（一律加 -I 隔离模式）::

    python -I bgm/fetch_bgm.py --cache <仓库外缓存目录> api  action=query list=search srsearch=音乐
    python -I bgm/fetch_bgm.py --cache <dir> get  <url>      # 仅文本类响应；音频类型直接拒绝
    python -I bgm/fetch_bgm.py --cache <dir> head <url>      # HEAD，上限见 RUN_BUDGET
    python -I bgm/fetch_bgm.py --cache <dir> newrun          # 在请求日志里写一条分隔标记，开始新一轮预算
    python -I bgm/fetch_bgm.py --cache <dir> stats           # 各主机（host）请求数
    python -I bgm/fetch_bgm.py --cache <dir> build           # 生成 bgm/bgm.json（缓存齐全时不发请求）

规矩：严格串行；同一主机两次请求至少间隔 1.1 秒；User-Agent 固定；
遇到 403 / 412 / 429 记为 blocked 并停止该次请求，不重试、不规避；
抓回的内容只当数据，绝不执行。
"""
from __future__ import annotations

import argparse
import datetime
import gzip
import hashlib
import html
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://wiki.biligame.com/sgs/api.php"
USER_AGENT = "sgs-bgm-catalog/0.1"
DELAY = 1.1
# 每一轮（run）的请求预算（budget）：从 requests.log 里最后一条 RUN 标记算起，所有主机合计。
# 第 1 轮（建目录）当时的规矩是每个主机最多 40 次 HEAD；第 2 轮（补武将主题曲）起改成按轮合计。
RUN_BUDGET = {"HEAD": 60, "GET": 80}
BLOCK_CODES = (403, 412, 429)
TEXT_TYPES = ("text/", "application/json", "application/javascript",
              "application/xml", "application/xhtml")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """HEAD 不跟随重定向（redirect）：3xx 原样返回，由调用方决定是否再对 Location 发一次 HEAD。
    这样可以保证任何情况下都不会对音频地址发出 GET。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_HEAD_OPENER = urllib.request.build_opener(_NoRedirect)


class Fetcher:
    def __init__(self, cache: str):
        self.cache = cache
        os.makedirs(cache, exist_ok=True)
        self.log = os.path.join(cache, "requests.log")
        self.stamp = os.path.join(cache, "last_request.json")

    # -- 限速：时间戳落盘，跨进程也生效 --
    def _wait(self, host: str) -> None:
        try:
            with open(self.stamp, encoding="utf-8") as f:
                last = json.load(f)
        except (OSError, ValueError):
            last = {}
        gap = time.time() - last.get(host, 0)
        if gap < DELAY:
            time.sleep(DELAY - gap)
        last[host] = time.time()
        with open(self.stamp, "w", encoding="utf-8") as f:
            json.dump(last, f)

    def _record(self, method: str, status, url: str) -> None:
        with open(self.log, "a", encoding="utf-8") as f:
            f.write("%s\t%s\t%s\t%s\n" % (
                datetime.datetime.now().isoformat(timespec="seconds"), method, status, url))

    def _key(self, method: str, url: str) -> str:
        return os.path.join(self.cache, hashlib.sha1((method + " " + url).encode()).hexdigest())

    def run_counts(self) -> dict:
        """本轮（最后一条 RUN 标记之后）已经真正发出的请求数。"""
        n = {"GET": 0, "HEAD": 0}
        if os.path.exists(self.log):
            with open(self.log, encoding="utf-8") as f:
                for line in f:
                    p = line.rstrip("\n").split("\t")
                    if len(p) == 3 and p[1] == "RUN":
                        n = {"GET": 0, "HEAD": 0}
                    elif len(p) == 4 and p[1] in n:
                        n[p[1]] += 1
        return n

    def _budget(self, method: str) -> None:
        if self.run_counts()[method] >= RUN_BUDGET[method]:
            raise SystemExit("%s budget (%d per run) reached" % (method, RUN_BUDGET[method]))

    def new_run(self) -> None:
        with open(self.log, "a", encoding="utf-8") as f:
            f.write("%s\tRUN\t-\n" % datetime.datetime.now().isoformat(timespec="seconds"))

    def get(self, url: str) -> dict:
        path = self._key("GET", url) + ".json"
        if os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                return json.load(f)
        host = urllib.parse.urlsplit(url).netloc
        self._budget("GET")
        self._wait(host)
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                ctype = r.headers.get("Content-Type", "")
                if not ctype.lower().startswith(TEXT_TYPES):
                    # 非文本（例如音频）一个字节也不读
                    res = {"url": url, "status": r.status, "type": ctype, "body": None,
                           "refused": "non-text content type, body not read"}
                else:
                    raw = r.read(4_000_000)
                    # 有的站点（哔哩哔哩）不管请求头，一律返回 gzip 压缩的正文
                    if (r.headers.get("Content-Encoding") or "").lower() == "gzip" or raw[:2] == bytes((0x1F, 0x8B)):
                        raw = gzip.decompress(raw)
                    res = {"url": url, "status": r.status, "type": ctype,
                           "body": raw.decode("utf-8", "replace")}
        except urllib.error.HTTPError as e:
            res = {"url": url, "status": e.code, "type": e.headers.get("Content-Type", ""),
                   "body": None, "blocked": e.code in BLOCK_CODES}
        except (urllib.error.URLError, OSError) as e:
            res = {"url": url, "status": None, "type": "", "body": None, "error": str(e)}
        self._record("GET", res["status"], url)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(res, f, ensure_ascii=False)
        return res

    def head(self, url: str) -> dict:
        path = self._key("HEAD", url) + ".json"
        if os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                return json.load(f)
        host = urllib.parse.urlsplit(url).netloc
        self._budget("HEAD")
        self._wait(host)
        req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": USER_AGENT})
        try:
            with _HEAD_OPENER.open(req, timeout=30) as r:
                res = {"url": url, "status": r.status, "type": r.headers.get("Content-Type", ""),
                       "length": r.headers.get("Content-Length"),
                       "modified": r.headers.get("Last-Modified"), "location": None}
        except urllib.error.HTTPError as e:
            res = {"url": url, "status": e.code, "type": e.headers.get("Content-Type", ""),
                   "length": e.headers.get("Content-Length"), "modified": None,
                   "location": e.headers.get("Location")}
        except (urllib.error.URLError, OSError) as e:
            res = {"url": url, "status": None, "error": str(e)}
        self._record("HEAD", res["status"], url)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(res, f, ensure_ascii=False)
        return res

    def api(self, params: dict) -> dict:
        params = dict(params, format="json")
        url = API + "?" + urllib.parse.urlencode(sorted(params.items()))
        res = self.get(url)
        if res.get("body"):
            try:
                res["json"] = json.loads(res["body"])
            except ValueError:
                res["json"] = None
        return res


def stats(cache: str, by_run: bool = False):
    """各主机请求数。by_run=True 时按 RUN 标记切成几轮，返回列表（第 1 项是第 1 轮）。"""
    runs: list = [{}]
    log = os.path.join(cache, "requests.log")
    if os.path.exists(log):
        with open(log, encoding="utf-8") as f:
            for line in f:
                p = line.rstrip("\n").split("\t")
                if len(p) == 3 and p[1] == "RUN":
                    runs.append({})
                    continue
                if len(p) != 4:
                    continue
                host = urllib.parse.urlsplit(p[3]).netloc
                for out in ((runs[-1],) if by_run else (runs[0],)):
                    d = out.setdefault(host, {"GET": 0, "HEAD": 0, "statuses": {}})
                    d[p[1]] += 1
                    d["statuses"][p[2]] = d["statuses"].get(p[2], 0) + 1
    return runs if by_run else runs[0]


# ---------------------------------------------------------------------------
# 目录数据。下面每一条都来自 README 里列出的来源；没有来源写明的字段一律留空。
# ---------------------------------------------------------------------------
CDN_BGM = "https://web.sanguosha.com/10/pc/res/assets/runtime/voice/bgm/bgm_%d.mp3"
CDN_RANGE = range(1, 11)           # bgm_1 … bgm_10 均已 HEAD 确认存在；0、11–15、20、25、30 为 404
NE_SONG = "https://music.163.com/#/song?id=%d"
NE_ALBUM = "https://music.163.com/#/album?id=%d"
NE_EMBED = "https://music.163.com/outchain/player?type=2&id=%d&auto=0&height=66"
NE_OUTER = "https://music.163.com/song/media/outer/url?id=%d.mp3"
NE_API_ALBUM = "https://music.163.com/api/v1/album/%d"
NE_API_COMMENTS = "https://music.163.com/api/v1/resource/comments/R_SO_4_%d?limit=1&offset=0"
FETCHED = "2026-12-09"
ACC_SGS = "网易云音乐认证音乐人账号「三国杀」(artist 48856053)"
ACC_YJCM = "网易云音乐音乐人账号「三国杀一将成名官方」(artist 54847166)"
GCORES = "https://www.gcores.com/articles/201551"

# (专辑 id, 主曲目 id, 服务器, 场景, 署名补充, 备注, 伴奏等变体 [(id, 标签)…])
# 服务器只在来源（专辑标题 / 别名 / 简介，或所注文章）明写时才填。
ALBUMS = [
    (383162766, 3396944202, [], "武将主题曲（势周瑜）；周年庆", None,
     "曲目别名：「三国杀周年庆势周瑜角色曲」。来源未写明属于哪个服务器。",
     [(3396944872, "人声伴奏"), (3396944873, "伴奏")]),
    (375818891, 3380909031, [], "武将主题曲（神马超）", "专辑简介：邀请中央民族乐团成员演绎",
     "来源未写明属于哪个服务器。", [(3380908122, "纯享版"), (3380908123, "伴奏")]),
    (352318537, 3322775850, [], "活动主题曲（2025 年终福利季）", None,
     "专辑简介：「2025年三国杀年终福利季主题曲」。来源未写明属于哪个服务器。",
     [(3322775851, "伴奏"), (3322775718, "和声伴奏")]),
    (277279844, 2722488258, ["mobile"], "周年庆主题曲；武将主题曲（势魏延）", None,
     "专辑简介：「2025年《三国杀移动版》周年庆势魏延武将主题曲」。", [(2722485831, "伴奏")]),
    (270291670, 2699369658, [], "活动曲（界徐盛生日贺曲 2025）", None,
     "专辑简介：「2025界徐盛生日贺曲」。来源未写明属于哪个服务器（2024 年的同系列《大宝Disco》写明是移动版）。", []),
    (264195260, 2679279238, ["mobile"], "活动曲（老友季）", None, "专辑简介：「《三国杀移动版》老友季」。", []),
    (255915787, 2653382483, ["mobile"], "武将主题曲（司马昭）", None,
     "曲目别名：「《三国杀移动版》司马昭武将主题曲」。", [(2653382484, "伴奏")]),
    (240509169, 2602677022, ["mobile"], "武将主题曲（曹髦）",
     "专辑简介：制作人 吴姝霆；作曲 苏春光 / Lambda / 吴姝霆；作词 苏春光 / 赵缘 / Milyshen",
     "专辑简介：「《三国杀移动版》曹髦武将主题曲」。", [(2602679432, "伴奏")]),
    (193720970, 2149892162, ["mobile"], "活动曲（界徐盛生日贺曲 2024）", None,
     "专辑简介：「《三国杀移动版》专为庆祝界徐盛生日…」。", []),
    (193436558, 2149153328, [], "武将主题曲（神鲁肃）",
     "专辑简介：制作人 吴姝霆；作曲 白羽淇；作词 曲宵彤、张鹏鹏、郭彪",
     "专辑简介：「三国杀神鲁肃角色主题曲」。来源未写明属于哪个服务器。", [(2149152435, "伴奏")]),
    (184918585, 2123237808, [], None, None,
     "专辑没有简介；除挂在「三国杀」账号名下外，用途、服务器都没有来源说明。", []),
    (175659094, 2085770783, ["mobile"], "武将主题曲（谋孙权）", None,
     "专辑别名：「三国杀移动版谋孙权主题曲」。", []),
    (172520963, 2073797881, [], "周年主题曲（十五周年）", None,
     "专辑别名：「三国杀十五周年主题曲」——指三国杀这个 IP 的十五周年，不是「三国杀十周年」客户端；来源未写明属于哪个服务器。",
     [(2073798876, "伴奏")]),
    (130234947, 1860572872, ["mobile"], "周年庆主题曲（2021）", "专辑简介：两首 remix 与独立电子音乐人 7Gram 合作",
     "专辑别名：「《三国杀》周年庆音乐特辑」，网易云上没写服务器；「移动版」出自机核网用户投稿文章 " + GCORES + "（单一来源）。",
     [(1860568034, "Future bounce版"), (1860572873, "国潮电音版"), (1860568035, "伴奏版")]),
    (147821088, 1962363373, ["mobile"], "周年庆主题曲（2022）",
     "专辑简介：音乐制作人 刘晓洪；游卡网络出品；乐动时代文化制作发行",
     "网易云专辑标题只写「三国杀周年庆主题曲」，且不在「三国杀」账号名下（挂在歌手戴荃、蓝天名下）；"
     "「移动版 2022 周年庆」出自机核网用户投稿文章 " + GCORES + "（单一来源）。",
     [(1962364194, "伴奏"), (1962364202, "和声伴奏")]),
    (181197065, 2108860820, ["mobile"], "活动主题曲（2023 年终福利季）；皮肤（神荀彧·匡汉延祚）",
     "专辑简介：音乐制作人 刘晓洪；游卡网络出品；乐动时代文化制作发行",
     "专辑别名：「三国杀移动版年终福利季主题曲」。不在「三国杀」账号名下（挂在歌手井胧名下）。",
     [(2108859843, "伴奏"), (2108859930, "和声伴奏")]),
    (148340093, 1965304575, ["shizhounian"], "活动主题曲（创玩节）", None,
     "专辑标题：「《三国杀十周年》创玩节主题曲·将战三国」；简介：「30位武将台词改编与18位原声CV演绎」。"
     "署名「群星」、公司「星戈文化」，不在官方账号名下，上传者身份未能核实。", [(1965304577, "伴奏")]),
    (157452604, 2011101778, ["shizhounian"], "武将主题曲 / PV 配乐（神甘宁）", None, "专辑简介写明「三国杀十周年」。", []),
    (156448221, 2006467045, ["shizhounian"], "武将主题曲（神张飞）；周年庆武将", None, "专辑简介写明「三国杀十周年的周年庆武将【神·张飞】」。", []),
    (163624205, 2039124775, ["shizhounian"], "武将 / 皮肤 PV 配乐（曹金玉·青花瓷皮肤系列）", None, "专辑简介写明「《三国杀十周年》」。", []),
    (169292824, 2063173388, [], "武将主题曲（武诸葛亮）", None,
     "账号是「三国杀一将成名官方」，该账号其余专辑有 4 张写明「三国杀十周年」，但这一张的简介没有写服务器。", []),
    (171116600, 2069938746, [], "赛事主题曲（SCL）", None, "同上：简介没有写服务器。", []),
    (180944898, 2107899113, ["shizhounian"], "武将主题曲（谋周瑜）", None, "专辑简介：「2023年三国杀十周年谋周瑜主题曲」。", []),
    (181815536, 2111736368, [], "皮肤主题曲（黄金甲·赵云）", None, "同上：简介没有写服务器。", []),
    (187450019, 2131018594, [], "武将主题曲（谋司马懿）", None, "同上：简介没有写服务器。", []),
    (242485304, 2609158268, [], "武将主题曲（谋贾诩）", None, "同上：简介没有写服务器。", []),
]
# 《三国杀移动版 2024年度音乐会专辑》：七首都算主曲目
CONCERT = (256077867, [2653867337, 2653867338, 2653865812, 2653867339, 2653867340, 2653865813, 2653865814])
# 存疑（uncertain）：专辑 id -> (理由, 要 HEAD 抽查的曲目 id)
UNCERTAIN = [
    (3263218, "网易云专辑《三国杀 原声音乐集》（标注 2009-10-04，公司栏「游卡桌游」，署名「群星」）。"
              "曲名（长安、长坂坡、华容道…）像早期配乐，但专辑没有简介，上传者不是官方账号，"
              "其中还混有翻唱 / 同名歌曲；是否官方原声、属于哪个服务器、在游戏里哪里播放，均无来源可证。", [33789445, 33789446, 33789449, 33789456]),
    (353301761, "标题自称「三国杀OL魔·曹操主题曲」，但署名是「赤壁回响」，不是官方账号，公司栏为空；无法确认是官方作品。", [3325265635]),
    (20146, "周铁男《三国杀》（2009，十三月唱片）。只知道与游戏同名，并被收进上面那张《原声音乐集》；与游戏的官方关系无来源说明。", [200435]),
    (82973751, "梨花三音《三国杀(十周年纪念)》，专辑简介自述是玩家用古琴「复刻」的配乐（重制版），不是官方录音；且这里的「十周年」指桌游诞生十周年，不是「三国杀十周年」客户端。", []),
]


# 第 2 轮补的专辑，格式同 ALBUMS。放在音乐会专辑之后处理，这样原有条目的顺序不变。
ALBUMS_2 = [
    (244409691, 2615398218, [], "武将印象曲（曹髦）", None,
     "专辑标题：「【曹髦角色印象曲】无畏道心 怒火颂歌」。专辑挂在创作者熊猫五分裤名下、公司栏为空，简介是创作者自述；"
     "算作官方发行的依据只有一条：官方账号「三国杀」是这首歌的署名艺人之一，歌也列在该账号的歌曲列表里。"
     "它不是曹髦的武将主题曲（那是《道心无畏》）。来源未写明属于哪个服务器。", []),
    (156229760, 2005581467, ["ol"], "赛事 / 周年庆主题曲（三国杀OL 全民公开赛，2022）",
     "专辑简介：版权 杭州游卡网络技术有限公司；作曲 / 编曲 小田叔；管弦乐配器 王宇轩；古琴编配 戴茹、平怡、薄克礼（特邀）；古琴演奏 戴茹",
     "曲名：「争流（三国杀OL全民公开赛•周年庆主题曲）」；专辑简介称是《三国杀OL》周年庆期间的「全民公开赛·周年庆专属赛事BGM」，"
     "作者小田叔是「三国杀初代OL主题曲、背景音乐作曲」。不在官方账号名下（挂在小田叔名下，公司栏为空），"
     "「版权 杭州游卡」是上传者在简介里的自述，属单一来源。不是某个武将的歌。", []),
]
# 存疑的第 2 轮补充，格式同 UNCERTAIN
UNCERTAIN_2 = [
    (157134122, "曲名自称「《三国杀OL》族吴苋角色曲」，但署名千叶豆福是个人账号，公司栏为空，"
                "专辑简介只有一句玩笑话（「蒸！蒸！…」），没有任何官方出品的说明；无法确认是官方作品还是同人曲。", [2009224114]),
]

# 歌曲 id -> (武将名，照来源的写法；依据)。不在表里的一律 general = null（不是某个武将的歌，或来源没说）。
# 「三国杀一将成名官方」账号的曲名里带间隔号（神·甘宁），照抄，没有改成「神甘宁」。
GENERALS = {
    3396944202: ("势周瑜", "曲目别名「三国杀周年庆势周瑜角色曲」"),
    3380909031: ("神马超", "曲名「天地唯颂我名（神马超主题曲）」"),
    2722488258: ("势魏延", "专辑简介「…周年庆势魏延武将主题曲」"),
    2699369658: ("界徐盛", "专辑简介「2025界徐盛生日贺曲」"),
    2653382483: ("司马昭", "曲目别名「《三国杀移动版》司马昭武将主题曲」"),
    2602677022: ("曹髦", "专辑别名「《三国杀》曹髦武将主题曲」"),
    2149892162: ("界徐盛", "专辑别名「2024界徐盛生日贺曲」"),
    2149153328: ("神鲁肃", "专辑简介「三国杀神鲁肃角色主题曲」"),
    2085770783: ("谋孙权", "专辑别名「三国杀移动版谋孙权主题曲」"),
    1860572872: ("留赞", "专辑简介「腾格尔化身三国杀知名武将——“东吴歌王”留赞」"),
    1962363373: ("黄忠", "专辑简介「天助黄忠成功劳…老将黄忠，烈弓战马」；曲名本身没有写武将"),
    2108860820: ("神荀彧", "专辑简介「书写汉臣荀彧谋略传奇…三国杀神荀彧年终限定动皮-匡汉延祚」"),
    2011101778: ("神·甘宁", "曲名「鸦铃吟 - 神·甘宁主题曲」"),
    2006467045: ("神·张飞", "曲名「神裁义使 - 神·张飞主题曲」"),
    2039124775: ("曹金玉", "曲名「天青瓷语 - 曹金玉主题曲」"),
    2063173388: ("武·诸葛亮", "曲名「六出祁山 一将成名 - 武·诸葛亮主题曲」"),
    2107899113: ("谋周瑜", "曲名「赤壁上的一把火-谋周瑜主题曲」"),
    2111736368: ("赵云", "曲名「…黄金甲·赵云主题曲」——「黄金甲」是皮肤名，武将是赵云"),
    2131018594: ("谋·司马懿", "曲名「冢虎行 - 谋·司马懿主题曲」"),
    2609158268: ("谋·贾诩", "曲名「网 - 谋·贾诩主题曲」"),
    2653867339: ("司马昭", "推断：专辑简介点名其中有「司马昭主题曲」，七首里只有《烈火昭心》对得上；简介没有逐曲说明"),
    2615398218: ("曹髦", "专辑标题「【曹髦角色印象曲】无畏道心 怒火颂歌」"),
    2009224114: ("族吴苋", "曲名「长乐调——《三国杀OL》族吴苋角色曲」（存疑条目，曲名是上传者自述）"),
    3325265635: ("魔·曹操", "曲名「帝临 - 三国杀OL魔 · 曹操主题曲」（存疑条目，曲名是上传者自述）"),
    3325272924: ("魔·曹操", "曲名「帝临 - 三国杀OL魔 · 曹操主题曲 伴奏」（存疑条目）"),
    3325572812: ("魔·曹操", "专辑标题「帝临 - 三国杀OL魔 · 曹操主题曲」（存疑条目）"),
}
# ---------------------------------------------------------------------------
# 第 3 轮：官方视频（网易云不让外站播放的那 20 首，改用视频站自己的外链播放器）。
# 歌曲 id -> (BV 号, 对应关系的依据 / 备注)。只收官方账号（或署名歌手参与的联合投稿）的视频；
# 上传者、认证说明、时长、发布日期都在 build 时从视频页（缓存）里读，不写在表里。
# 视频是怎么找到的：网页搜索 + 官方视频页自带的「相关视频」列表；没有用哔哩哔哩的搜索接口。
# ---------------------------------------------------------------------------
BILI_PAGE = "https://www.bilibili.com/video/%s"
BILI_EMBED = "https://player.bilibili.com/player.html?bvid=%s&autoplay=0"
# 认证说明（official_verify）里出现这些字样的上传者算官方账号
BILI_OFFICIAL = {"三国杀": "三国杀移动版 手游官方账号", "三国杀一将成名": "三国杀一将成名官方账号"}
VIDEOS = {
    2722488258: ("BV17HuTz9EN2", "视频标题「三国杀 X 苏见信 | 周年庆主题曲《狂骨》MV…」，与专辑同日发布"),
    3396944202: ("BV1SwT463EjE", "视频标题「【三国杀×娄艺潇】势·周瑜角色曲全网上线！」没有写歌名；"
                                 "按演唱者、武将和发布日期（专辑前一天）对应到《千古风流》。视频比音源长 16 秒"),
    3380909031: ("BV1eM9aB1E5D", "视频标题「…神马超主题曲《天地唯颂我名》!」（中央民族乐团演奏版 MV）"),
    3322775850: ("BV11Q2YBSEnw", "视频标题「【三国杀X洛天依】破次元联动曲上线」没有写歌名；"
                                 "按演唱者、发布日期（专辑后一天）和时长（都是 237 秒）对应"),
    2699369658: ("BV1vvGXzpEkn", "视频标题「共襄盛诞 | 2025界徐盛生日贺曲《大宝Style》MV」。MV 只有 148 秒，比音源（206 秒）短"),
    2679279238: ("BV1L19gYhEH8", "视频标题「【三国杀移动版】老友季玩家共创主题曲《少年游》MV」"),
    2602677022: ("BV1zb421n7BB", "视频标题「【三国杀\\曹髦武将主题曲】少年天子，道心无畏！」。"
                                 "联合投稿（staff，多个账号共同署名的投稿）：投稿人是 UP 主「可靠de伏特加」（视频制作），"
                                 "官方账号「三国杀」列为赞助商，署名歌手「秦椒㝽先生」列为演唱"),
    2149892162: ("BV1sZ42177Sh", "视频标题「⚡大 宝 disco ⚡」，发布于专辑次日，时长相近（187 / 184 秒）"),
    1860572872: ("BV1hy4y1K7f1", "视频标题「三国杀周年庆主题曲MV纯享版」，简介第一行「傲视群雄 (三国杀周年庆主题曲)」，与专辑同日发布"),
    1965304575: ("BV1Ua411M7qA", "视频标题「【三国杀战歌起】30位武将台词改编+18位原声CV演绎超燃战歌！」没有写歌名；"
                                 "简介称「《三国杀十周年》首期群像曲」，发布于专辑前两天，时长相同（207 秒）"),
    2653865814: ("BV1EbqcYYEu3", "视频标题「【三国杀移动版年度音乐会】人气之音」，简介「三国杀历年热门歌曲《将星独具》《傲视群雄》"
                                 "《新定军山》《道心无畏》串烧」，时长相近（616 / 620 秒）。是现场录像，不是专辑音源"),
}
# 实测结果：BV 号 -> (embed_ok, 观察到的情况)。只有在真实浏览器里点了播放、看到进度在走的才是 True。
# 测法：本机起 http://127.0.0.1:8001 的牌桌页，展开曲目，打开这一行的播放器，用真实鼠标点击播放器里的播放键，
# 隔几秒截两次图看时间有没有走。听不到声音（截图看不出来），所以「在播放」指的是画面和进度在走。
# 每个视频都没有出现登录提示、地区提示或广告；画面中间一直有一条「进入哔哩哔哩，观看更高清」的链接，不挡播放。
_SEEN = "外链播放器在页面里正常载入；点播放后进度从 %s 走到 %s（总长 %s）"
VIDEO_TESTS: dict = {
    "BV17HuTz9EN2": (True, _SEEN % ("00:04", "00:10", "04:11")),
    "BV1SwT463EjE": (True, _SEEN % ("00:04", "00:08", "03:46") + "；片头字幕写着「千古风流 三国杀周年庆势周瑜角色曲」"),
    "BV1eM9aB1E5D": (True, _SEEN % ("00:04", "00:09", "03:43")),
    "BV11Q2YBSEnw": (True, _SEEN % ("00:04", "00:07", "03:57")),
    "BV1vvGXzpEkn": (True, _SEEN % ("00:46", "00:56", "02:28")),
    "BV1L19gYhEH8": (True, _SEEN % ("00:04", "00:07", "02:42")),
    "BV1zb421n7BB": (True, _SEEN % ("00:04", "00:07", "03:22")),
    "BV1sZ42177Sh": (True, _SEEN % ("00:04", "00:07", "03:07")),
    "BV1hy4y1K7f1": (True, _SEEN % ("00:04", "00:07", "03:41")),
    "BV1Ua411M7qA": (True, _SEEN % ("00:04", "00:07", "03:27")),
    "BV1EbqcYYEu3": (True, _SEEN % ("00:04", "00:07", "10:16")),
}
VIDEO_TEST_DATE = "2026-12-09"
# 找到了但没有用来嵌入的相关视频：歌曲 id -> [(视频页, 上传者, 说明)]
RELATED = {
    2653382483: [("BV1kYBPYnE2g", "三国杀", "官方账号发的是《听我昭心》remix 版（100 秒），不是这首歌的原版，没有用"),
                 ("BV1R6q5YaEja", "三国杀", "年度音乐会完整版回放（39 分钟）里有现场版，不是单曲视频")],
}
CONCERT_REPLAY = ("BV1R6q5YaEja", "三国杀", "年度音乐会完整版回放（39 分钟），整场一个视频，没有分曲；没有用来嵌入")
CONCERT_RELATED = {
    2653867340: [("BV1YwqAYfEjc", "三国杀", "「【三国杀移动版年度音乐会】MVP结算画面」（182 秒），可能是这一首（187 秒），无法确认，没有用")],
}
# ---------------------------------------------------------------------------
# 第 3 轮（续）：别的平台。没有官方视频的歌，改用 Spotify 的外链播放器（官方嵌入方式）。
# 歌曲 id -> (Spotify 曲目 id, Spotify 专辑 id)。曲名、署名、时长、发行日期、版权行在 build 时从
# Spotify 的公开网页（缓存）里读。曲目是从 Spotify 上艺人「三国杀」(20vR8XZF5sPJ7QoUJhKib1) 的页面顺着找到的。
# 未登录 Spotify 时这个播放器只给试听片段，所以 embed_full = False。
# ---------------------------------------------------------------------------
SPOTIFY_TRACK = "https://open.spotify.com/track/%s"
SPOTIFY_ALBUM = "https://open.spotify.com/album/%s"
SPOTIFY_EMBED = "https://open.spotify.com/embed/track/%s"
SPOTIFY_ARTIST_SGS = "20vR8XZF5sPJ7QoUJhKib1"
SPOTIFY = {
    2722488258: ("31rdwEWzbxd2pMAy2J3I3o", "1ZuZxZv0dV2C7slzzw5L5A"),   # 狂骨
    2653382483: ("71wqtJFmoOqorQvIb0WBvU", "4n1G2SllJAHUcqzoS5d18K"),   # 听我昭心
    2123237808: ("1M9c0JItQzLrKVeS18WUaT", "53CTwDwHvH0MLlZPCiZzmA"),   # 将星独具
    2653867337: ("4KgztSb7k0gof101t2ZCVc", "2EFa3PVzLeJHMw6yNly8mh"),   # 鏖战赤壁
    2653867338: ("4uc60bDcXF3BZMluF9KZbn", "2EFa3PVzLeJHMw6yNly8mh"),   # 军争三国（民乐版）
    2653865812: ("2pKsbbome4EBWEcldu7FSo", "2EFa3PVzLeJHMw6yNly8mh"),   # 斗·转（智定乾坤）
    2653867339: ("75dZn5FQDNaXU1krSf0EoH", "2EFa3PVzLeJHMw6yNly8mh"),   # 烈火昭心
    2653867340: ("4SoWH6kKz3IPxYmswJWTW9", "2EFa3PVzLeJHMw6yNly8mh"),   # 三国杀游戏背景歌曲
    2653865813: ("2ltN0k3aYux1REmmoK20iX", "2EFa3PVzLeJHMw6yNly8mh"),   # 三国杀主题曲dance
}
# 实测结果：Spotify 曲目 id -> (embed_ok, 观察到的情况)
# 2026-12-09 在草稿目录里的测试页（http://127.0.0.1:8002，沙箱 sandbox iframe，属性与牌桌页相同）里逐个真实点击。
_SP_SEEN = ("未登录；沙箱 iframe 里能加载，卡片上有「试听」标记；真实点击播放键后变成暂停键，进度环在 4 秒和 9 秒两次截图之间前进；"
            "只有试听片段，不是完整歌曲；暂停后卡片会盖上一层「加入 Spotify」的提示（可以点 × 关掉）；听不到声音，只确认了进度")
SPOTIFY_TESTS: dict = {tid: (True, _SP_SEEN) for tid in (
    "31rdwEWzbxd2pMAy2J3I3o", "1M9c0JItQzLrKVeS18WUaT", "4KgztSb7k0gof101t2ZCVc", "4uc60bDcXF3BZMluF9KZbn",
    "2pKsbbome4EBWEcldu7FSo", "75dZn5FQDNaXU1krSf0EoH", "4SoWH6kKz3IPxYmswJWTW9", "2ltN0k3aYux1REmmoK20iX")}
SPOTIFY_TESTS["71wqtJFmoOqorQvIb0WBvU"] = (True, "未登录；在牌桌页（http://127.0.0.1:8001）的沙箱 iframe 里真实点击：有「试听」标记，"
                                           "播放键变暂停键，进度环前进；只有试听片段；听不到声音，只确认了进度")
# 已经有官方视频、另外在别的平台也找到的（只记录，不嵌入）：歌曲 id -> [(页面, 平台 / 署名, 说明)]
ELSEWHERE = {
    2653865814: [("https://open.spotify.com/track/1Bmcfka01eAmuptMu04sng", "Spotify：陈禹TONY_MS",
                  "Spotify 上也有；未登录只能试听；这一条的 Spotify 播放器没有实测，所以没有填进 embed")],
    2123237808: [("https://music.apple.com/us/album/1728582484?i=1728582485", "Apple Music：Audio monster & 三畿道",
                  "Apple Music（美国区）上也有这一首；同样只能试听，页面用的是 Spotify")],
}
POPULARITY_NOTE = (
    "popularity 是「很火」的替代量，两个数都来自网易云音乐未登录即可访问的公开接口，抓取日期见各条 fetched："
    "comments = 该歌曲评论区的评论总数（接口 api/v1/resource/comments/R_SO_4_<歌曲id> 返回的 total）；"
    "pop = 专辑接口里每首歌自带的热度值（0–100，网易云自己算的，算法不公开，粒度是 5）。"
    "comments 只取了 tracks 里非音乐会专辑的主曲目，其余为 null（没取，不是 0）。"
    "这两个数只代表网易云一个平台，不代表歌在游戏内或别的平台的热度；目录没有按它排序。")


def _bili_video(f: "Fetcher", bvid: str) -> dict:
    """读视频页里内嵌的页面数据（window.__INITIAL_STATE__），只取元数据（metadata）。"""
    res = f.get(BILI_PAGE % bvid)
    body = res.get("body") or ""
    a = body.find("window.__INITIAL_STATE__=")
    if a < 0:
        raise SystemExit("video page %s not readable: %s" % (bvid, res.get("status")))
    st = json.JSONDecoder().raw_decode(body, a + len("window.__INITIAL_STATE__="))[0]
    v, up = st.get("videoData") or {}, st.get("upData") or {}
    if v.get("bvid") != bvid:
        raise SystemExit("video page %s has no video data (%s)" % (bvid, (st.get("error") or {}).get("message")))
    return {
        "title": v.get("title"), "uploader": (v.get("owner") or {}).get("name"),
        "uploader_id": (v.get("owner") or {}).get("mid"),
        "verify": (up.get("official_verify") or {}).get("desc") or "",
        "duration": v.get("duration"),
        "published": datetime.date.fromtimestamp(v["pubdate"]).isoformat() if v.get("pubdate") else None,
        "staff": [(x.get("title"), x.get("name"), ((x.get("official") or {}).get("title") or ""))
                  for x in (v.get("staff") or [])],
    }


def _meta(body: str, name: str) -> str:
    """网页 <meta property="…" content="…"> 里的一个值（没有就是空串）。"""
    key = '<meta property="%s" content="' % name
    a = body.find(key)
    if a < 0:
        key = '<meta name="%s" content="' % name
        a = body.find(key)
    if a < 0:
        return ""
    a += len(key)
    return html.unescape(body[a:body.find('"', a)])


def _spotify_fields(f: "Fetcher", e: dict, sid: int) -> None:
    tid, aid = SPOTIFY[sid]
    t = f.get(SPOTIFY_TRACK % tid).get("body") or ""
    al = f.get(SPOTIFY_ALBUM % aid).get("body") or ""
    title, desc = _meta(t, "og:title"), _meta(t, "og:description")
    if not title or ("/track/%s" % tid) not in al:
        raise SystemExit("spotify track %s not readable, or not on album %s" % (tid, aid))
    marks = sorted({html.unescape(al[i:i + 60].split("<")[0].split('"')[0]).strip()
                    for i in range(len(al)) if al[i] in "©℗"})
    us = 'og:restrictions:country:allowed" content="US"' in t
    by_sgs = ("artist/" + SPOTIFY_ARTIST_SGS) in t and "music:musician" in t and \
        ('music:musician" content="https://open.spotify.com/artist/%s"' % SPOTIFY_ARTIST_SGS) in t
    ok, seen = SPOTIFY_TESTS.get(tid, (False, "没有测"))
    e["embed_netease"] = e["embed"]
    e["embed"] = SPOTIFY_EMBED % tid
    e["embed_provider"] = "spotify"
    e["embed_uploader"] = desc.split(" · ")[0]
    e["embed_page"] = SPOTIFY_TRACK % tid
    e["embed_title"] = title
    e["embed_duration_s"] = int(_meta(t, "music:duration") or 0) or None
    e["embed_published"] = _meta(t, "music:release_date") or None
    # 官方发行的依据：曲名、署名、时长、发行日期与网易云上的官方发行一致，并且挂在 Spotify 艺人「三国杀」名下
    same = e["embed_duration_s"] == round((e.get("duration_ms") or 0) / 1000) and e["embed_published"] == e.get("released")
    e["embed_official"] = bool(same)
    e["embed_source"] = (
        "Spotify 曲目页 %s：署名「%s」，专辑页版权行「%s」，时长 %s 秒、发行日期 %s，%s网易云上的官方发行%s。"
        "%s在 Spotify 艺人「三国杀」的页面上列出。%s" % (
            SPOTIFY_TRACK % tid, e["embed_uploader"], " / ".join(marks) or "无", e["embed_duration_s"], e["embed_published"],
            "与" if same else "与", "一致" if same else "不一致",
            "署名里有艺人「三国杀」，专辑" if by_sgs else "专辑",
            "页面标明美国区可听。" if us else "页面没有标明美国区可听。"))
    e["embed_full"] = False
    e["embed_ok"] = ok is True
    e["embed_tested"] = "%s：%s" % (VIDEO_TEST_DATE, seen)


def _video_fields(f: "Fetcher", e: dict, sid: int) -> None:
    """给一条曲目补上官方视频的字段；表里没有这首歌就只补「相关视频」（如果有）。"""
    rel = [{"page": BILI_PAGE % bv, "uploader": who, "note": note}
           for bv, who, note in list(RELATED.get(sid, [])) + list(CONCERT_RELATED.get(sid, []))]
    rel += [{"page": page, "uploader": who, "note": note} for page, who, note in ELSEWHERE.get(sid, [])]
    if rel:
        e["embed_related"] = rel
    if sid not in VIDEOS:
        if sid in SPOTIFY:
            _spotify_fields(f, e, sid)
        return
    bvid, why = VIDEOS[sid]
    v = _bili_video(f, bvid)
    want = BILI_OFFICIAL.get(v["uploader"])
    official = bool(want) and v["verify"] == want
    src = "哔哩哔哩视频页 %s：上传者「%s」，页面上的认证说明「%s」" % (BILI_PAGE % bvid, v["uploader"], v["verify"] or "无")
    if not official:
        # 联合投稿：官方账号或署名歌手在 staff 名单里
        staff_off = [x for x in v["staff"] if BILI_OFFICIAL.get(x[1]) == x[2]]
        performers = e["credits"]["performers"]
        staff_art = [x for x in v["staff"] if x[0] == "演唱" and any(p in x[1] or x[1] in p for p in performers)]
        official = bool(staff_off) and bool(staff_art)
        src += "；联合投稿名单：" + "、".join("%s「%s」%s" % (x[0], x[1], "（%s）" % x[2] if x[2] else "") for x in v["staff"])
        if official:
            src += "。上传者本人不是官方账号；算作官方的依据是官方账号和署名歌手都在联合投稿名单里"
    ok, seen = VIDEO_TESTS.get(bvid, (False, "没有测"))
    e["embed_netease"] = e["embed"]
    e["embed"] = BILI_EMBED % bvid
    e["embed_provider"] = "bilibili"
    e["embed_uploader"] = v["uploader"]
    e["embed_page"] = BILI_PAGE % bvid
    e["embed_title"] = v["title"]
    e["embed_duration_s"] = v["duration"]
    e["embed_published"] = v["published"]
    e["embed_official"] = official
    e["embed_source"] = src + "。" + why
    e["embed_full"] = True
    e["embed_ok"] = ok is True
    e["embed_tested"] = "%s：%s" % (VIDEO_TEST_DATE, seen)
    if sid in SPOTIFY:
        # 用户后来只要音频、不要视频：视频的记录挪到 embed_video 里留作数据，embed 换成 Spotify 的音频播放器
        e["embed_video"] = {k[6:]: e[k] for k in list(e) if k.startswith("embed_") and k not in ("embed_netease", "embed_related")}
        e["embed_video"]["embed"] = e["embed"]
        e["embed"] = e["embed_netease"]
        _spotify_fields(f, e, sid)


def _ne_album(f: "Fetcher", aid: int) -> dict:
    res = f.get(NE_API_ALBUM % aid)
    if not res.get("body"):
        raise SystemExit("album %d not available: %s" % (aid, res.get("status")))
    return json.loads(res["body"])


def _date(ms) -> str | None:
    if not ms:
        return None
    tz = datetime.timezone(datetime.timedelta(hours=8))
    return datetime.datetime.fromtimestamp(ms / 1000, tz).strftime("%Y-%m-%d")


def _check_ne(f: "Fetcher", sid: int, do_head: bool) -> dict:
    """对网易云外链发 HEAD（不跟随重定向）；若跳到音频文件，再对目标发一次 HEAD 取类型和长度。"""
    url = NE_OUTER % sid
    out = {"audio": None, "audio_rule_url": url, "audio_ok": None,
           "audio_type": None, "audio_length": None}
    cached = os.path.exists(f._key("HEAD", url) + ".json")
    if not (do_head or cached):
        out["audio"] = None
        return out
    try:
        r = f.head(url)
    except SystemExit:
        return out
    loc = r.get("location") or ""
    if r.get("status") in (301, 302) and loc and not loc.rstrip("/").endswith("/404"):
        out["audio_ok"] = True
        out["audio"] = url
        try:
            r2 = f.head(loc)
            if r2.get("status") == 200:
                out["audio_type"] = r2.get("type")
                out["audio_length"] = int(r2["length"]) if r2.get("length") else None
            else:
                out["audio_target_status"] = r2.get("status")
        except SystemExit:
            pass
    else:
        out["audio_ok"] = False
    return out


def _popularity(f: "Fetcher", s: dict, want_comments: bool) -> dict:
    """热度：pop 来自专辑接口（已在缓存里）；comments 另发一次 GET（文本接口，不涉及音频）。"""
    out = {"comments": None, "pop": s.get("pop"), "fetched": FETCHED}
    if want_comments:
        try:
            r = f.get(NE_API_COMMENTS % s["id"])
        except SystemExit:
            return out
        if r.get("body"):
            try:
                j = json.loads(r["body"])
            except ValueError:
                j = {}
            if j.get("code") == 200 and isinstance(j.get("total"), int):
                out["comments"] = j["total"]
    return out


# 玩家二创（fan remix）：不是官方作品。用户点名要的曲目，手工维护；只记链接，不存音频。
# 外链于 2026-12-09 用 HEAD 检查过（200 audio/mpeg）。
FAN_TRACKS = [
    {"id": "ne-3395287177", "title": "势魏延进行曲 (九万字)", "general": "势魏延", "uploader": "郑赛珂",
     "note": "玩家圈流传的「势魏延进行曲」：流行歌《九万字》的 DJ 混音，剪入势魏延宣传片台词。用户称之为「蜀道艰难」。"},
    {"id": "ne-3442714861", "title": "势魏延进行曲（九万字DJ）", "general": "势魏延", "uploader": "更恐怖v带",
     "note": "同一首混音的另一个上传版本。"},
]


def fan_tracks() -> list:
    out = []
    for t in FAN_TRACKS:
        sid = int(t["id"].split("-")[1])
        out.append(dict(t, official=False, page=NE_SONG % sid, audio=NE_OUTER % sid, audio_ok=True,
                        audio_type="audio/mpeg", checked=FETCHED, source="网易云音乐用户上传"))
    return out


def build(cache: str, out_path: str, offline_heads: bool = False) -> None:
    f = Fetcher(cache)
    tracks, uncertain, cdn = [], [], []

    # 1) 游戏自家 CDN 上的编号背景音乐
    for n in CDN_RANGE:
        url = CDN_BGM % n
        r = f.head(url)
        ok = r.get("status") == 200 and (r.get("type") or "").startswith("audio/")
        cdn.append({
            "id": "cdn-10-bgm-%d" % n, "title": None, "file": "bgm_%d.mp3" % n,
            "servers": [], "server_hint": "shizhounian（仅由地址里的 /10/ 推断，无来源明写）",
            "context": None, "year": None, "credits": None, "page": None,
            "audio": url if ok else None, "audio_ok": ok,
            "audio_type": r.get("type"), "audio_length": int(r["length"]) if ok and r.get("length") else None,
            "audio_last_modified": r.get("modified"),
            "source": "游戏 CDN web.sanguosha.com；路径是试探出来的（见 README），HEAD 已确认",
        })

    # 2) 网易云音乐上的官方发行
    def song_entry(al: dict, s: dict, servers, context, credits, note, variants, src, do_head=True,
                   comments=False, videos=True):
        ar = [x["name"] for x in s.get("ar", [])]
        g = GENERALS.get(s["id"], (None, None))
        e = {
            "id": "ne-%d" % s["id"], "title": s["name"], "general": g[0], "general_source": g[1],
            "popularity": _popularity(f, s, comments),
            "servers": servers, "context": context,
            "year": int(_date(al.get("publishTime"))[:4]) if al.get("publishTime") else None,
            "released": _date(al.get("publishTime")),
            "credits": {"performers": ar, "other": credits},
            "album": al.get("name"), "page": NE_SONG % s["id"], "album_page": NE_ALBUM % al["id"],
            "embed": NE_EMBED % s["id"], "duration_ms": s.get("dt"),
        }
        e.update(_check_ne(f, s["id"], do_head))
        if videos:
            _video_fields(f, e, s["id"])
        e["variants"] = variants
        e["source"] = src
        e["note"] = note
        return e

    def _with_replay(make):
        # 音乐会曲目：没有单曲视频的，把整场回放记在 embed_related 里（只记录，不嵌入）
        def wrapped(*a, **k):
            e = make(*a, **k)
            if e.get("embed_provider") != "bilibili":
                bv, who, note = CONCERT_REPLAY
                e["embed_related"] = [{"page": BILI_PAGE % bv, "uploader": who, "note": note}] + e.get("embed_related", [])
            return e
        return wrapped

    def album_entry(aid, main, servers, context, credits, note, var):
        a = _ne_album(f, aid)
        al, songs = a["album"], {s["id"]: s for s in a["songs"]}
        owner = [x["name"] for x in al.get("artists", [])]
        src = "网易云音乐专辑页 %s（专辑署名：%s；公司栏：%s）" % (NE_ALBUM % aid, " / ".join(owner), al.get("company") or "空")
        variants = []
        for vid, label in var:
            v = {"label": label, "title": songs[vid]["name"], "page": NE_SONG % vid, "embed": NE_EMBED % vid}
            v.update(_check_ne(f, vid, False))
            variants.append(v)
        return song_entry(al, songs[main], servers, context, credits, note, variants, src, comments=True)

    for row in ALBUMS:
        tracks.append(album_entry(*row))

    a = _ne_album(f, CONCERT[0])
    al = a["album"]
    for s in a["songs"]:
        tracks.append(_with_replay(song_entry)(
            al, s, ["mobile"], "年度音乐会（2024）现场 / 改编曲目", None,
            "专辑标题写明「三国杀移动版」。专辑简介称其中有「经典旋律」，并点名《鏖战赤壁》《军争三国》《斗·转》和司马昭主题曲；"
            "各曲在游戏内哪里播放，来源没有说。", [],
            "网易云音乐专辑页 %s（专辑署名：%s；公司栏：%s）" % (
                NE_ALBUM % al["id"], " / ".join(x["name"] for x in al.get("artists", [])), al.get("company") or "空")))

    for row in ALBUMS_2:
        tracks.append(album_entry(*row))

    for aid, reason, heads in UNCERTAIN + UNCERTAIN_2:
        a = _ne_album(f, aid)
        al = a["album"]
        for s in a["songs"]:
            e = song_entry(al, s, [], None, None, None, [],
                           "网易云音乐专辑页 %s（专辑署名：%s；公司栏：%s）" % (
                               NE_ALBUM % aid, " / ".join(x["name"] for x in al.get("artists", [])), al.get("company") or "空"),
                           do_head=s["id"] in heads, videos=False)
            del e["note"]
            e["reason"] = reason
            uncertain.append(e)

    doc = {
        "_source": "① 游戏 CDN https://web.sanguosha.com/10/pc/res/assets/runtime/voice/bgm/ （只发 HEAD）；"
                   "② 网易云音乐公开接口与页面 https://music.163.com/ （账号「三国杀」「三国杀一将成名官方」及相关专辑）；"
                   "③ 机核网用户投稿文章 " + GCORES + " （仅用于两首歌的「移动版」归属）。"
                   "三国杀 BWIKI https://wiki.biligame.com/sgs/ 查过，没有任何音乐 / BGM 页面。"
                   "④ 哔哩哔哩视频页 https://www.bilibili.com/video/<BV 号>（官方账号「三国杀」「三国杀一将成名」的投稿，"
                   "只读页面里的元数据，用于 embed_* 字段）。"
                   "⑤ Spotify 公开网页 https://open.spotify.com/track/<id>、/album/<id>（艺人「三国杀」名下的发行，只读页面里的元数据）；"
                   "苹果的公开搜索接口 https://itunes.apple.com/search（只查到《将星独具》一首）。",
        "_fetched": "2026-12-09",
        "_note": "音乐著作权归《三国杀》的权利人（杭州游卡网络技术有限公司）及各词曲作者、演唱者所有。"
                 "本文件只有链接和元数据，不含任何音频；没有下载、保存或转码过任何音频文件，"
                 "对音频地址只发过 HEAD 请求。audio_ok / audio_type / audio_length 只对实际检查过的地址填写，其余为 null。"
                 "embed 是视频站自己的外链播放器地址，指向官方账号上传的视频；没有下载、保存或转码过任何视频，"
                 "也没有取过任何视频或音频的直接地址。",
        "_schema": "见 bgm/README.md",
        "_popularity": POPULARITY_NOTE,
        "cdn_tracks": cdn,
        "tracks": tracks,
        "uncertain": uncertain,
        "fan_tracks": fan_tracks(),
        "_requests": stats(cache),
        "_requests_by_run": stats(cache, by_run=True),
    }
    with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(doc, fh, ensure_ascii=False, indent=1)
        fh.write("\n")

    def cnt(lst):
        return (len(lst), sum(1 for t in lst if t.get("page")), sum(1 for t in lst if t.get("audio")),
                sum(1 for t in lst if t.get("audio_ok") is True), sum(1 for t in lst if t.get("audio_ok") is False),
                sum(1 for t in lst if t.get("audio_ok") is None))
    for name, lst in (("cdn_tracks", cdn), ("tracks", tracks), ("uncertain", uncertain)):
        print("%-10s total=%d page=%d audio=%d ok=%d fail=%d unchecked=%d" % ((name,) + cnt(lst)))
    for sv in ("ol", "shizhounian", "mobile"):
        l = [t for t in tracks if sv in t["servers"]]
        print("  %-12s tracks=%d playable=%d" % (sv, len(l), sum(1 for t in l if t["audio_ok"])))
    l = [t for t in tracks if not t["servers"]]
    print("  %-12s tracks=%d playable=%d" % ("(未注明)", len(l), sum(1 for t in l if t["audio_ok"])))
    print(json.dumps(doc["_requests"], ensure_ascii=False))




def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", required=True)
    ap.add_argument("--out", default=None)
    ap.add_argument("cmd", choices=["api", "get", "head", "stats", "build", "newrun"])
    ap.add_argument("args", nargs="*")
    a = ap.parse_args()
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    f = Fetcher(a.cache)
    if a.cmd == "build":
        build(a.cache, a.out or os.path.join(os.path.dirname(os.path.abspath(__file__)), "bgm.json"))
    elif a.cmd == "stats":
        print(json.dumps(stats(a.cache), ensure_ascii=False, indent=1))
        print(json.dumps(stats(a.cache, by_run=True), ensure_ascii=False))
    elif a.cmd == "newrun":
        f.new_run()
    elif a.cmd == "api":
        res = f.api(dict(x.split("=", 1) for x in a.args))
        print(json.dumps(res.get("json") if res.get("json") is not None
                         else {k: v for k, v in res.items() if k != "json"},
                         ensure_ascii=False, indent=1))
    elif a.cmd == "get":
        for u in a.args:
            res = f.get(u)
            print(json.dumps({k: v for k, v in res.items() if k != "body"}, ensure_ascii=False))
            if res.get("body"):
                print(res["body"])
    elif a.cmd == "head":
        for u in a.args:
            print(json.dumps(f.head(u), ensure_ascii=False))


if __name__ == "__main__":
    main()
