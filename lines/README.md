# lines/ —— 武将台词数据

本目录只做数据采集，不含界面。

| 文件 | 作用 |
| --- | --- |
| `fetch_lines.py` | 抓取脚本（scraper）；除 `pypinyin`（汉字转拼音的库，算音频地址要用，已在仓库 `requirements.txt` 里）外只用 Python 标准库（stdlib） |
| `lines.json` | 产出的台词数据，UTF-8 |
| `review/part-*.json` | 人工复核（review）结果，由脚本读入并套用，见下文「人工复核」 |
| `README.md` | 本说明 |

## 来源与授权

- 来源：三国杀WIKI（BWIKI，哔哩哔哩游戏维基），<https://wiki.biligame.com/sgs/>。
- 授权协议（licence）：维基**首页**写的是「若无特殊说明，WIKI内容按 CC BY-NC-SA 协议提供」（2026-12-09 查看，原文未写版本号）。
  注意这句话在首页正文里，不在页脚（footer）；页脚只有「COPYRIGHT © 2009-2026 BILIBILI ALL RIGHTS RESERVED.」，MediaWiki 接口的 `rightsinfo` 也是空的。
- CC BY-NC-SA 意味着：署名、非商业使用、相同方式共享。台词与配音本身的著作权属于游戏《三国杀》的权利人。
- 台词一律照录维基原文，不改写、不补写。

## 怎么跑

```bash
python -I lines/fetch_lines.py \
    --generals site/data/generals.json \
    --cache <仓库之外的缓存目录> \
    --out lines/lines.json
```

- `-I` 是 Python 的隔离模式（isolated mode），不加载当前目录和用户目录里的代码。
- `--cache`：缓存（cache）目录，每个原始响应存成一个 JSON 文件，文件名是请求参数的 SHA-1；目录里的 `requests.log` 记下每一次真正发出的网络请求（包括对音频服务器的 HEAD 请求——只取响应头、不下载内容的请求），`head-checks.json` 存音频地址的抽查结果。缓存在就不会重发请求，所以脚本可以反复跑（re-runnable）。想拿最新数据就换一个空目录。
- `--delay`：两次请求的最小间隔，默认 1.1 秒，不允许小于 1 秒。
- `--offline`：离线模式，只读缓存，缺了就报错，也不发任何 HEAD 请求。
- `--review <目录>`：人工复核目录，默认 `lines/review`；目录不存在就跳过。
- `--verify N`：再抽 N 个还没检查过的音频地址做验证（见「音频」）。累计上限 150 个，写死在脚本里，跨多次运行按缓存文件计数。
- 结束时打印覆盖率（coverage）汇总。

请求规矩：严格串行；用户代理（User-Agent）固定为 `sgs-lines-fetcher/0.1`；维基遇到 HTTP 403 / 412 / 429 或返回的不是 JSON（比如验证码页面）就立刻停下并报告，音频服务器返回 200 / 404 以外的任何状态也立刻停下，不做任何规避。

## 数据是怎么拿到的

维基是 MediaWiki 站点，`api.php` 可用。武将页的维基文本（wikitext）里**没有**技能台词，台词是以 Semantic MediaWiki（语义维基扩展，下称 SMW）的属性（property）形式挂在各个**技能页**上的，武将页只是把它们查出来显示。所以脚本走的是：

1. `action=ask`（SMW 的查询接口）查 `[[分类:技能]]`：取 技能名、所属武将、经典/界限/国战技能台词。全站 1624 个技能，4 次请求。
2. `action=ask` 查 `[[分类:武将]]`：取 武将版本、经典/界限/国战阵亡台词。2 次请求。
3. `action=query&list=categorymembers` 取「分类:武将」的完整页面清单。2 次请求。SMW 查询结果比分类清单少 31 个页面（如 周瑜、孙策、孙权、谋郭嘉，原因不明），这些页面的技能台词仍在第 1 步里，但阵亡台词缺失。
4. 对第 3 步发现的缺口里**用得到**的页面，退回到 `action=parse` 取渲染后的 HTML，从各版本小节里解析阵亡台词（HTML 兜底，fallback）。

一次完整抓取共 23 次维基请求（8 次批量查询 + 14 次页面解析 + 1 次取 Widget:配音 及其读音表的源码）。

维基上一个武将页可以有多个版本小节：经典版本、界限突破版本、国战版本。「界张辽」在维基上不是独立页面，而是「张辽」页的「界限突破版本」。

## 匹配规则

站内武将是自制（DIY）版本，名字和技能不一定对得上维基。先把站内显示名去掉「·后缀」（技能牌）和「&」，再按下面的顺序找维基页面，`match` 字段记下用的是哪一条：

| `match` | 含义 | 可信度 |
| --- | --- | --- |
| `exact` | 维基有同名页面（如 谋陆逊、乐大乔、神赵云、曹冲），取经典版本 | 页面是对的；技能是否同名另看 |
| `jie-section` | 「界X」→ 维基「X」页的界限突破版本 | 同上 |
| `manual` | 脚本里 `MANUAL` 表人工指定（目前两条：军麹义→麴义，文丑→星文丑） | 人工判断 |
| `base-name` | 去掉版本前缀后的名字是维基页面（如 谋夏侯惇→夏侯惇，魔曹操→曹操；或「界X」但维基的 X 没有界限版本） | **存疑**：台词属于这个人物的另一个版本 |
| `none` | 找不到页面 | — |
| `review` | 人工复核改了页面或版本（见「人工复核」）；自动匹配的原结果留在 `match_auto` 里 | 人工判断 |

技能按**名字完全相同**来挂：

- `skills`：站内这张牌的每个技能名 → 维基上**同一武将页**下同名技能的台词；没有就是空数组。优先取所选版本，所选版本没有台词时顺延到其他版本，并在 `skill_notes` 里注明实际版本。
- `other`：该维基武将在所选版本里有台词、但站内这张牌没有的技能（包括衍生技）。
- `borrowed`：站内技能在本武将页下找不到，但维基上**别的武将**名下有同名技能时，把所有候选都列在这里（带武将名和版本）。这只是候选，不保证是同一个技能；技能牌（skillcard）上列的别家技能基本靠这一栏。
- 技能牌上的技能名带点数前缀（`A 智迟`、`10 鸡肋`），匹配时去掉前缀，输出的键仍用站内原名。

## lines.json 的结构

```jsonc
{
  "_source": "来源与授权说明",
  "_fetched": "2026-12-09",
  "_audio_note": "audio 字段的说明",
  "_review": {"files": ["part-0.json"], "cards": 83, "page": 21, "skills": 92, "alias": 0, "none": 9, "death": 0},
  "generals": {
    "<站内 slug>": {
      "name": "界张辽",              // 站内显示名
      "kind": "general",             // general | skillcard
      "wiki_page": "张辽",           // 维基页面名；没有则为 null
      "wiki_version": "界限",        // 经典 | 界限 | 国战；没有页面则为 null
      "match": "jie-section",        // exact | jie-section | manual | base-name | none | review
      "wiki_data": "ask",            // 阵亡台词的取得方式：ask（SMW 查询）| parse（HTML 兜底）| null
      "skills": {
        "突袭": [
          {"text": "快马突袭，占尽先机。",
           "audio": "https://web.sanguosha.com/…/zhangliao01/ZhangLiao_TuXi_01.mp3",
           "audio_ref": "01,1#张辽,突袭",
           "audio_rule": "pinyin",
           "audio_note": "same-as-classic"}
        ],
        "登锋": []                   // 站内有、维基该武将没有的技能
      },
      "skill_notes": {
        "<技能名>": {"version": "界限"},                                  // 台词不是取自 wiki_version
        "<技能名>": {"from": "郭嘉", "wiki_skill_page": "遗计/郭嘉", "version": "经典", "via": "review"},
        "<技能名>": {"via": "review", "reviewed": "none"}                // 复核过，没有合适的台词
      },
      "death": [ {"text": "…", "audio": "…", "audio_ref": "…", "audio_rule": "…"} ],
      "other": {"<维基技能名>": [ … ]},
      "borrowed": {
        "<站内技能名>": [
          {"wiki_general": "郭嘉", "wiki_skill_page": "遗计/郭嘉", "version": "经典", "lines": [ … ]}
        ]
      },
      // 以下四项只在被人工复核过的卡上出现
      "review": "part-1.json",       // 复核条目出自哪个文件
      "review_note": "…",            // 复核者写的说明
      "match_auto": {"wiki_page": "…", "wiki_version": "…", "match": "…"},  // 页面被改时，自动匹配的原结果
      "death_note": {"from": "…", "version": "…", "via": "review"}          // 阵亡台词改取自别的页面时
    }
  }
}
```

每条台词的字段：

| 字段 | 含义 |
| --- | --- |
| `text` | 台词文本 |
| `audio` | 按规则算出来的音频地址，算不出来为 `null`。**是推算的，不是维基给的现成链接** |
| `audio_ref` | 维基原始的配音标记（`data-src`），没有为 `null` |
| `audio_rule` | 地址是按哪条规则算的：`spell` / `dead-id` / `explicit` / `pinyin`；`audio` 为 `null` 时没有这个字段 |
| `audio_ok` | **只有真正用 HEAD 请求检查过的地址才有**：`true` 表示文件存在，`false` 表示服务器返回 404。没有这个字段 = 没检查过 |
| `audio_note` | 目前只有一个取值 `same-as-classic`，见下 |

只含标点的占位台词（如「。」）会被丢弃，哪怕它后面带着配音标记。维基上有 54 个武将版本的阵亡台词是这种「只有标记、没有文字」的占位（如 谋刘表、谋孟获、颜良、邓晚棠），这些卡的 `death` 因此是空的——不是漏抓，是维基没录文字。

## 音频

**维基页面里没有现成的音频地址。** 每条台词后面是一个 `<span class="bikit-audio" data-src="…">`，真正的地址由页面脚本（Widget:配音，修订号 revid 59384）在浏览器里现算，前缀是 `https://web.sanguosha.com/10/pc/res/assets/runtime/voice/skin/`。本脚本不执行维基的代码，只是读了它的源码，把规则照着用 Python 重写了一遍（移植，port）。如果维基那边的修订号变了，脚本会给出警告。

`data-src` 的格式是 `<左半>#<右半>`，两半各自按逗号拆开、去掉空项。四条规则按顺序判断：

| `audio_rule` | `data-src` 的样子 | 算出来的地址（接在前缀后面） |
| --- | --- | --- |
| `spell` | `spell52,1#郭嘉,遗计` | `1-spell/spell52_1.mp3` |
| `dead-id` | `charDead_15,#曹操,阵亡` | `dead/charDead_15.mp3` |
| `explicit` | `xiahoudun04/XiaHouDun_QingJian,1#夏侯惇,清俭` | `xiahoudun04/XiaHouDun_QingJian_01.mp3`；阵亡且左半不含下划线时改为加 `_Dead` |
| `pinyin` | `01,1#张辽,突袭`（绝大多数） | `zhangliao01/ZhangLiao_TuXi_01.mp3`；阵亡是 `zhangliao01/ZhangLiao_Dead.mp3` |

`pinyin` 这条规则的细节：

- 目录 = 武将名的拼音（pinyin，全小写）+ 左半第一项（皮肤编号，skin id，通常是 `01`）；文件名 = 武将名拼音（每个字首字母大写）+ `_` + 技能名拼音（同样大写）+ `_0` + 台词序号。
- 拼音不带声调；ü 写成 `v`，但 `v` 不在音节末尾时改成 `u`（`lve` → `lue`，`lv` 不变）。
- 维基用的拼音库是 pinyin-pro 3.13.0，武将名用它的姓氏模式（surname mode）。维基另有一张自定义读音表（`Widget:测试/json` 里的 `sgsPinYin`，目前 68 条），脚本每次从缓存里把它当纯文本解析出来，**优先套用**。这张表不只是纠正多音字（polyphone，一个字有多个读音），还用来改名字：例如 `郭嘉 → guo jia po`、`神吕蒙 → lv meng shen`、`SP庞德 → pang de online`、`谋曹爽 → cao shuang`，音节数可以和字数不一样。词条按子串匹配、长的优先（所以表里才会有 `谋郭嘉 → mou guo jia` 这种看似多余的条目）。
- 本脚本用的是 `pypinyin`，它和 pinyin-pro 对少数多音字的判断不同。把维基全部 746 个武将名、1489 个技能名各算一遍，和本地安装的 pinyin-pro 3.13.0（只在开发时用来对比，脚本本身不依赖它）逐个比对，一共 30 处不同，已全部写进脚本里的 `NAME_FIX`（18 条，如 `乐进 → yue jin`、`阚泽 → kan ze`）和 `SKILL_FIX`（12 条，如 `迁都 → qian dou`、`追还 → zhui hai`）两张表。补上之后两边完全一致。表里的读音以「和维基算出来的一样」为准，不代表读音正确。

### 验证了什么、没验证什么

对音频服务器只发 HEAD 请求，串行、每秒最多一次，累计 150 次封顶（已用完）。服务器对不存在的文件返回 404，全程没有出现 403 / 429。

分层随机抽样（stratified sampling：先按规则分支分配名额，分支内尽量每个武将只抽一条）共 114 个不重复地址，**101 个存在，命中率 89%**：

| 分支 | 存在 / 抽查 |
| --- | --- |
| `spell` | 11 / 11 |
| `dead-id` | 9 / 9 |
| `explicit`（技能） | 14 / 14 |
| `explicit`（阵亡） | 5 / 5 |
| `pinyin`（技能） | 45 / 57（79%） |
| `pinyin`（阵亡） | 17 / 18（94%） |

另外 36 次用在分析失败原因上（其中 12 次是操作失误，地址漏写了 `.mp3`，白费了），不计入上面的命中率。

失败只出现在 `pinyin` 分支，已知的原因有三种：

1. **整个武将的文件名是全小写。** 例：徐荣，规则给 `xurong01/XuRong_XiongHuo_01.mp3`（404），实际是 `xurong01/xurong_xionghuo_01.mp3`（200）；曹婴同理。
2. **皮肤编号不是维基标的那个。** 例：陈宫，维基标 `01`，`chengong01/…`（404），实际在 `chengong02/ChenGong_MingCe_01.mp3`（200）。
3. **衍生技（武将从别人那里获得的技能）没有单独的录音。** 例：贺齐的「奋威」404，而贺齐自己的「闪袭」200。

前两种是「这个武将的所有地址一起失效」：抽到的失败里，徐庶、徐荣、李儒、陈宫、张琪瑛、曹婴、陆绩、吴苋 各补查了一条同武将的其他台词，全部也是 404。李儒试了全小写和 `02` 两种写法都不对，徐庶、陆绩的 `02` 也不对，这三个武将的真实位置没找到。哪个武将属于哪种情况，从维基的数据里看不出来，所以**脚本没有改规则，也不猜别的地址**，只是把查过的结果如实记在 `audio_ok` 里。

所以现在的状况是：

- 所有带 `audio_ref` 的台词都有 `audio`；其中只有带 `audio_ok` 的那一小部分验证过，其余**都是未验证的推算**。按抽样估计，`pinyin` 分支大约每五条有一条是死链，其余分支目前没发现死链。
- `audio_ok: true` 只说明这个文件存在，**不说明里面的声音就是这句台词**——脚本从不下载音频，没有也没法核对内容。

### same-as-classic

维基上界限版本台词的配音标记常常和经典版本一模一样（如「张辽·突袭」两个版本都是 `01,1#张辽,突袭`），按规则算出来是同一个文件，放出来的多半是经典版本的那一句。脚本不去猜别的地址，保留规则给的结果，并给这种台词加上 `"audio_note": "same-as-classic"`。判定条件：同一个技能页（或同一武将的阵亡台词）里，非经典版本的某条台词和经典版本的某条台词地址相同、**文本不同**。文本也相同的不标（同一句话用同一个文件，没有问题）。

脚本不下载任何音频文件。

## 人工复核

自动匹配只比名字，`base-name` 匹配和 `borrowed` 候选都需要人来判断。判断结果写在 `review/part-*.json` 里，脚本每次运行时读入并套用（override，覆盖自动结果）。每个文件是一个对象，键是站内 slug：

```jsonc
{
  "<站内 slug>": {
    "wiki_page": "神甘宁",        // 可选。改用这个维基页面；写 null 表示不对应任何页面
    "wiki_version": "经典",       // 可选。改用这个版本
    "skills": {                   // 可选。逐个技能指定台词来源
      "<站内技能名>": {"wiki_general": "郭嘉", "wiki_skill_page": "遗计/郭嘉", "version": "经典"},
      "<站内技能名>": null        // 复核过，没有合适的台词
    },
    "skill_alias": {              // 可选。站内技能名和维基技能名写法不同时用
      "<站内技能名>": {"wiki_general": "…", "wiki_skill": "<维基技能名>", "version": "经典"}
    },
    "death_from": "神甘宁",       // 可选。阵亡台词改取自这个维基武将页
    "note": "…"                   // 说明，原样写进 review_note
  }
}
```

套用的顺序和规则：

1. 先照常做自动匹配，得到「原结果」。
2. `wiki_page` / `wiki_version` 和原结果不同时，用新页面把这张卡的 `skills` / `other` / `death` / `borrowed` **整个重新推一遍**（同名技能挂上去），`match` 记为 `review`，原来的匹配结果存进 `match_auto`。只改页面、没写版本时取经典。
3. `skills` 里的每个指针，先到**原结果**的 `borrowed` 候选里找（复核者看到的就是那一份），按 `wiki_skill_page` + `version` + `wiki_general` 对上的那一条，把它的台词复制进 `skills[<技能>]`；候选里没有时，直接按技能页名去维基数据里取。来源记在 `skill_notes[<技能>]`：`{"from": …, "wiki_skill_page": …, "version": …, "via": "review"}`。
4. 指针是 `null`：该技能清空（如果自动匹配挂上过台词，会清掉并给出警告），`skill_notes` 记 `{"via": "review", "reviewed": "none"}`。
5. `skill_alias`：在 `wiki_general` 名下找名为 `wiki_skill` 的技能，取 `version`（不写则用这张卡的版本，该版本没有台词就顺延）的台词，`skill_notes` 里多记一项 `wiki_skill`。
6. `death_from` 指向的页面和这张卡最终的页面不同时，阵亡台词改取自它，并记 `death_note`。
7. `borrowed` 原样保留，仍然只是候选清单，不因为复核而删减。

容错：目录不存在、文件不是合法 JSON、slug 或技能名对不上、页面名不存在、指针找不到对应台词、出现不认识的键——都只打印警告并跳过那一项，不中断。同一个 slug 出现在多个文件里时，以文件名排序靠后的为准。

## 当前数字

2026-12-09 的运行结果（三个复核文件 `part-0/1/2.json` 都已套用，没有警告）：

| 项目 | 不套用复核 | 套用复核 |
| --- | --- | --- |
| 站内卡牌 | 380 | 380 |
| 匹配方式 | exact 236 / base-name 106 / jie-section 23 / manual 2 / none 13 | exact 228 / base-name 100 / jie-section 21 / manual 2 / none 8 / review 21 |
| 站内技能有台词的 | 610 / 987 | 702 / 987（其中 92 个来自复核指针） |
| 复核判定没有合适台词的技能 | — | 9 |
| 有阵亡台词的卡牌 | 362 | 371 |
| 台词条数（skills + death + other，不含 borrowed） | 1894 | 2064 |
| 其中有 `audio` 地址 | 1894（改规则之前是 309） | 2064 |
| 标了 `same-as-classic` | 60 | 80 |

套用复核后 2064 条台词的地址按分支：`pinyin` 技能 1396、`pinyin` 阵亡 315、`spell` 168、`explicit` 技能 130、`explicit` 阵亡 17、`dead-id` 38。其中 138 条带 `audio_ok`（`true` 109，`false` 29），其余 1926 条未验证。

## 已知局限

- `base-name` 匹配和 `borrowed` 候选都需要人工复核；没被复核文件覆盖到的卡仍是自动匹配的结果。
- 音频地址是推算的，`pinyin` 分支约两成是死链，且绝大多数地址没有逐条验证（见「音频」）。
- 站内自制技能若与官方技能同名但效果不同，台词仍会被挂上——脚本只比名字。
- 两个官方武将合成的站内武将（如 谋曹真曹休、谋简雍孙乾、界朱然朱桓）在维基上是两个独立页面，目前记为 `none`，同名技能见 `borrowed`。
- 维基没有的武将（如 马良、周处、陈寿）没有任何台词。
- 维基数据由玩家编辑，本身可能有错漏。
