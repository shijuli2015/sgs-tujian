# 联机牌桌接口约定（protocol）

前端 `static/table.js` 与服务器 `server/` 之间的唯一契约。两边都必须严格按此实现，字段名不得自行更改。
行为规则见同目录的 `2026-12-09-live-table-design.md`。

## HTTP

设服务器根地址为 `API`（本地开发为 `http://localhost:8787`）。

| 请求 | 响应 |
|---|---|
| `POST {API}/rooms` | `200 {"code":"K7QM"}`，新建房间。房间码 4 位，字符集 `ABCDEFGHJKMNPQRSTUVWXYZ23456789` |
| `GET {API}/rooms/{code}/ws` | 升级为 WebSocket。房间不存在返回 `404` |

允许的来源（Origin）：`https://shijuli2015.github.io`、`http://localhost:*`、`http://127.0.0.1:*`。HTTP 响应带相应 CORS 头，并处理 `OPTIONS`。

## WebSocket 消息

全部为 JSON 文本帧，用字段 `t` 区分类型。

### 客户端 → 服务器

| `t` | 其余字段 | 允许的阶段 | 说明 |
|---|---|---|---|
| `hello` | `token?: string` | 任意 | 连接后的第一条消息。令牌未知或缺省则服务器发新令牌 |
| `sit` | `seat: 1..8`, `name: string`（1–12 字符） | lobby | 入座、换座或改名。座位被别人占用则报错 |
| `leave` | — | lobby | 离座 |
| `config` | `draftMinutes: 1..30` 整数 | lobby，仅房主 | |
| `kick` | `seat` | lobby，仅房主 | 清空该座位 |
| `start` | — | lobby，仅房主，须 8 人就座 | 进入 identity |
| `identity` | `role: "zhu"\|"zhong"\|"nei"\|"fan"` | identity | 每轮只能提交一次 |
| `candidates` | `list: string[]`（0–5 个互不相同的 slug，每个 ≤ 80 字符） | draft，未锁定 | 整体覆盖自己的候选 |
| `lock` | `main: string`, `backup: string` | draft，未锁定 | 两者须在自己的候选内且不同 |
| `deploy` | — | play | 公开自己的备用武将，不可撤回 |
| `end` | — | play，仅房主 | 进入 ended，全部揭晓 |
| `again` | — | ended，仅房主 | 保留座位，回到 identity |
| `reset` | — | 任意，仅房主 | 保留座位，清空其余，回到 lobby |

房主：第一个入座的人。房主在 lobby 离座时，房主转给座次最小的在座者。

### 服务器 → 客户端

| `t` | 字段 | 说明 |
|---|---|---|
| `welcome` | `token: string` | 对 `hello` 的回复，之后紧跟一条 `state` |
| `state` | 见下 | 任何变化后，向每个连接发送各自视角的完整状态 |
| `notice` | `kind: "invalid"\|"split"\|"pass"\|"timeout"` | 一次性事件，用于弹提示。`invalid` 人数不对，`split` 四连座，`pass` 通过，`timeout` 选将超时结束 |
| `error` | `code: string`, `msg: string`（中文） | 请求被拒绝。`code` 取值：`bad_request`、`wrong_phase`、`not_host`、`seat_taken`、`not_seated`、`room_full`、`already_submitted`、`locked`、`invalid_pick` |

### `state` 的结构

```jsonc
{
  "t": "state",
  "code": "K7QM",
  "phase": "lobby",            // lobby | identity | draft | play | ended
  "round": 0,                  // 每次进入 identity 加 1
  "hostSeat": 1,               // 无人入座时为 null
  "draftMinutes": 10,
  "deadline": null,            // draft 阶段为截止时刻（epoch 毫秒），否则 null
  "now": 1765300000000,        // 服务器当前时刻，供前端校正时钟
  "progress": { "identity": 0, "locked": 0 },   // 已提交身份人数、已锁定选将人数
  "lastVerdict": null,         // 最近一次裁决：null | invalid | split | pass
  "you": {
    "seat": 3,                 // 未入座为 null
    "isHost": false,
    "role": "fan",             // 自己已提交的身份，否则 null
    "candidates": ["slug-a"],  // 自己的候选
    "main": null,              // 自己的登场武将 slug
    "backup": null,            // 自己的备用武将 slug
    "locked": false
  },
  "seats": [                   // 恒为 8 项，按座次 1..8
    {
      "seat": 1,
      "name": "阿明",          // 空座为 null
      "connected": true,
      "role": "zhu",           // 仅当对该观察者公开时给出，否则 null
      "main": "slug-x",        // 同上；槽位为空也是 null
      "backup": null,          // 同上
      "deployed": false,       // 备用武将是否已上场（公开信息）
      "picked": false          // play/ended 阶段：选将是否已结束结算（用于区分「未公开」与「未选」）
    }
  ]
}
```

`seats[i]` 中的 `role`、`main`、`backup` 只含**对所有人公开**的内容加上**观察者本人**的内容：

- `role`：主公在裁决通过后公开；其余在 `ended` 公开；本人始终可见自己的。
- `main`：`play` 与 `ended` 阶段公开；`draft` 阶段只有本人可见自己的。
- `backup`：`deployed` 为真或 `ended` 时公开；本人始终可见自己的。
- 候选列表只出现在 `you.candidates`，永不出现在 `seats` 里。

服务器不得把他人未公开的字段以任何形式放进发给该连接的任何消息。

## 第二期补充：武将台词（voice line）

决定（用户原话：「播放配音啊，谁的武将谁放」）：点技能的那部手机播放配音，其余人的屏幕只显示台词文字，不出声。

### 客户端 → 服务器

| `t` | 其余字段 | 允许的阶段 | 说明 |
|---|---|---|---|
| `say` | `general: string`（slug）, `skill: string`（1–20 字符，技能名；阵亡台词固定为 `"阵亡"`）, `text: string`（1–120 字符） | play | `general` 必须是自己的登场武将，或自己已上场（`deployed`）的备用武将，否则 `invalid_pick`。同一座位 1 秒内最多一条，超出的静默丢弃 |

服务器不保存台词数据，也不校验 `text` 的内容，只限制长度并去掉控制字符。`say` 不改变房间状态，不触发 `state`。

### 服务器 → 客户端

| `t` | 字段 | 说明 |
|---|---|---|
| `said` | `seat: 1..8`, `general: string`, `skill: string`, `text: string` | 向房间内所有已 `hello` 的连接广播，包括发送者本人 |

### 台词数据

前端从 `data/lines.json` 读取，由 `build.py` 从仓库的 `lines/lines.json` 精简而来，结构为：

```jsonc
{ "<slug>": { "skills": { "<技能名>": [ { "text": "…", "audio": "https://…" } ] }, "death": [ { "text": "…", "audio": null } ] } }
```

只保留有台词的技能和武将；`audio` 可能为 `null`（只有文字、没有可用的配音地址）。
