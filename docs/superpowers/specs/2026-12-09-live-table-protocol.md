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
| `sit` | `seat: 1..size`, `name: string`（1–12 字符） | lobby | 入座、换座或改名。座位被别人占用则报错 `seat_taken`；`seat` 大于当前 `size` 报 `bad_request`；未入座者在 `size` 个座位全被占用时报 `room_full` |
| `leave` | — | lobby | 离座 |
| `config` | `draftMinutes?: 1..30` 整数, `size?: 2..8` 整数 | lobby，仅房主 | 两个字段可以只带一个，也可以都带；至少要有一个。详见下文「牌局人数」 |
| `kick` | `seat: 1..size` | lobby，仅房主 | 清空该座位。`seat` 大于当前 `size` 报 `bad_request` |
| `start` | — | lobby，仅房主，须 `size` 个座位全部有人 | 进入 identity。人数不足报 `bad_request`，`msg` 为「需要 N 人就座才能开始」 |
| `identity` | `role: "zhu"\|"zhong"\|"nei"\|"fan"` | identity | 每轮只能提交一次 |
| `candidates` | `list: string[]`（0–5 个互不相同的 slug，每个 ≤ 80 字符） | draft，未锁定 | 整体覆盖自己的候选 |
| `lock` | `main: string`, `backup: string` | draft，未锁定 | 两者须在自己的候选内且不同 |
| `deploy` | — | play，仅 `size` 为 2..7 | 公开自己的备用武将，不可撤回。`size` 为 8 时报 `use_die`，见下文「阵亡与换将」 |
| `end` | — | play，仅房主 | 进入 ended，全部揭晓 |
| `again` | — | ended，仅房主 | 保留座位，回到 identity |
| `reset` | — | 任意，仅房主 | 保留座位，清空其余，回到 lobby |

房主：第一个入座的人。房主在 lobby 离座时，房主转给座次最小的在座者。

### 服务器 → 客户端

| `t` | 字段 | 说明 |
|---|---|---|
| `welcome` | `token: string` | 对 `hello` 的回复，之后紧跟一条 `state` |
| `state` | 见下 | 任何变化后，向每个连接发送各自视角的完整状态 |
| `notice` | `kind: "invalid"\|"split"\|"pass"\|"timeout"\|"death"\|"rotate"` | 一次性事件，用于弹提示。`death` 与 `rotate` 另带字段，见下文「阵亡与换将」「平移座次」。`invalid` 人数不对，`split` 四连座，`pass` 通过，`timeout` 选将超时结束。`invalid` 与 `split` 只会在 `size` 为 8 的房间出现 |
| `error` | `code: string`, `msg: string`（中文） | 请求被拒绝。`code` 取值：`bad_request`、`wrong_phase`、`not_host`、`seat_taken`、`not_seated`、`room_full`、`already_submitted`、`locked`、`invalid_pick`、`is_out`、`use_die`、`no_death` |

### `state` 的结构

```jsonc
{
  "t": "state",
  "code": "K7QM",
  "phase": "lobby",            // lobby | identity | draft | play | ended
  "round": 0,                  // 每次进入 identity 加 1
  "hostSeat": 1,               // 无人入座时为 null
  "draftMinutes": 10,
  "size": 8,                   // 牌局人数（座位数），2..8，默认 8
  "deadline": null,            // draft 阶段为截止时刻（epoch 毫秒），否则 null
  "now": 1765300000000,        // 服务器当前时刻，供前端校正时钟
  "progress": { "identity": 0, "locked": 0 },   // 已提交身份人数、已锁定选将人数，满值都是 size
  "lastVerdict": null,         // 最近一次裁决：null | invalid | split | pass（size 不为 8 时只会是 null 或 pass）
  "quota": { "zhu": 2, "fan": 2 },  // 换将名额：size 为 8 时两队各自还能上几名备用；size 为 2..7 时为 null（不限）
  "you": {
    "seat": 3,                 // 未入座为 null
    "isHost": false,
    "role": "fan",             // 自己已提交的身份，否则 null
    "candidates": ["slug-a"],  // 自己的候选
    "main": null,              // 自己的登场武将 slug
    "backup": null,            // 自己的备用武将 slug
    "locked": false
  },
  "seats": [                   // 恒为 size 项，按座次 1..size
    {
      "seat": 1,
      "name": "阿明",          // 空座为 null
      "connected": true,
      "role": "zhu",           // 仅当对该观察者公开时给出，否则 null
      "main": "slug-x",        // 同上；槽位为空也是 null
      "backup": null,          // 同上
      "deployed": false,       // 备用武将是否已上场（公开信息）
      "picked": false,         // play/ended 阶段：选将是否已结束结算（用于区分「未公开」与「未选」）
      "mainDead": false,       // 登场武将是否已阵亡（此时 deployed 为真，场上是备用武将）
      "out": false             // 是否已出局
    }
  ]
}
```

`seats[i]` 中的 `role`、`main`、`backup` 只含**对所有人公开**的内容加上**观察者本人**的内容：

- `role`：裁决通过后，所有提交为 `zhu` 的座位公开（`size` 为 8 时恰好一个；`size` 小于 8 时可能没有、一个或多个）；`play` 阶段阵亡过的座位和击杀过别人的座位公开（见「阵亡与换将」）；其余在 `ended` 公开；本人始终可见自己的。
- `main`：`play` 与 `ended` 阶段公开；`draft` 阶段只有本人可见自己的。
- `backup`：`deployed` 为真或 `ended` 时公开；本人始终可见自己的。
- 候选列表只出现在 `you.candidates`，永不出现在 `seats` 里。

服务器不得把他人未公开的字段以任何形式放进发给该连接的任何消息。

## 牌局人数

房间有一个字段 `size`，即牌局人数，也是座位数。取值为 2 到 8 的整数，新建房间默认为 8。

### 修改人数

房主在 lobby 阶段用 `config` 修改，例如 `{"t":"config","size":5}`，也可以和选将时长一起发：`{"t":"config","size":5,"draftMinutes":8}`。

服务器按以下顺序检查，第一条不满足的决定错误码；被拒绝时两个字段都不生效：

1. `draftMinutes` 与 `size` 至少带一个，带了的每个字段都必须合法（`draftMinutes` 为 1..30 的整数，`size` 为 2..8 的整数），否则 `bad_request`。
2. 当前阶段必须是 lobby，否则 `wrong_phase`。
3. 发送者必须是房主，否则 `not_host`。
4. 缩小人数时，编号大于新 `size` 的座位必须全部空着，否则 `bad_request`，`msg` 指出要先离座的座位，形如「要改为 4 人，请先让 5、7 号位离座」。服务器不会替房主清空这些座位，房主可以先用 `kick`。

修改成功后所有连接收到新的 `state`：`size` 为新值，`seats` 恰有 `size` 项。保留下来的座位上的人和昵称不变。把 `size` 设成当前值也算成功。

`size` 在 lobby 以外不能修改。`again` 与 `reset` 都保留 `size`。

### 座位

- 座位编号为 1 到 `size`，围成一圈，`size` 号位与 1 号位相邻。
- `state.seats` 恰有 `size` 项，`seats[i].seat` 为 `i + 1`。前端必须按 `seats.length`（或 `size`）画座位，不能写死 8。
- `sit` 与 `kick` 的 `seat` 大于 `size` 时报 `bad_request`。
- 未入座的连接在 `size` 个座位全部有人时发 `sit`：如果 `seat` 在 1..`size` 之内，报 `room_full`（任何阶段都是）；如果 `seat` 大于 `size`，报 `bad_request`。
- `start` 要求 `size` 个座位全部有人。
- `progress.identity` 与 `progress.locked` 的满值是 `size`，前端显示为「已提交 3/5」这样的形式时分母取 `size`。
- `said.seat` 的范围是 1..`size`。

### 裁决与人数的关系

裁决在第 `size` 个身份提交的瞬间进行。**检测只针对 8 人**（用户原话：「之前的检测只针对8人，如果2-7就不用了」）：

| `size` | 人数检查 | 座位检查 | 可能的裁决 |
|---|---|---|---|
| 8 | 必须恰好 1 `zhu`、3 `zhong`、1 `nei`、3 `fan`，否则 `invalid` | 人数检查通过后，若环形上有连续 4 个座位同队（`zhu`、`zhong` 为一队，`nei`、`fan` 为一队），则 `split` | `invalid`、`split`、`pass` |
| 2 到 7 | 无 | 无 | 只有 `pass` |

对 `size` 为 2 到 7 的房间：

- 每人仍然要提交身份，四个取值任选，服务器不限制各身份的数量，也不看座位。
- 最后一人提交后裁决一定是 `pass`：所有连接先收到阶段为 `draft` 的 `state`（`lastVerdict` 为 `"pass"`，`round` 不变），再收到 `{"t":"notice","kind":"pass"}`。
- 永远不会收到 `invalid` 或 `split`，`round` 也就不会因为重开而增加。
- 身份仍然保密，仍在 `ended` 时全部揭晓。通过后公开的是所有提交为 `zhu` 的座位，可能是零个、一个或多个，前端不能假设恰有一个主公。

给前端的提示文案建议：

- `size` 为 8：报身份阶段可以提示「须为 1 主 3 忠 1 内 3 反，且不能有一队四人连座」；`invalid`、`split` 的提示沿用现状。
- `size` 为 2 到 7：不要显示人数构成或连座的提示，也不需要为 `invalid`、`split` 准备界面；可以提示「本局人数不足 8 人，不做身份与座位检测，全员提交后直接进入选将」。

### 与旧页面的兼容

`size` 保持默认值 8 时，服务器发出的每条消息与加入 `size` 之前相比只多了 `state.size` 这一个字段，没有改名或删除任何字段，行为也完全相同。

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
| `said` | `seat: 1..size`, `general: string`, `skill: string`, `text: string` | 向房间内所有已 `hello` 的连接广播，包括发送者本人 |

### 台词数据

前端从 `data/lines.json` 读取，由 `build.py` 从仓库的 `lines/lines.json` 精简而来，结构为：

```jsonc
{ "<slug>": { "skills": { "<技能名>": [ { "text": "…", "audio": "https://…" } ] }, "death": [ { "text": "…", "audio": null } ] } }
```

只保留有台词的技能和武将；`audio` 可能为 `null`（只有文字、没有可用的配音地址）。

## 第三期补充：阵亡与换将

决定见设计文档第 12 节。要点：阵亡时备用武将由服务器**强制自动**上场；阵亡的座位一律亮身份，有击杀者时击杀者也亮身份；8 人局每队 2 个换将名额。

### 客户端 → 服务器

| `t` | 其余字段 | 允许的阶段 | 说明 |
|---|---|---|---|
| `die` | `killer: 1..size \| null`（必须带这个字段） | play，发送者已入座且未出局 | 自己场上的武将阵亡。`killer` 是击杀者的座位号，`null` 表示无人击杀；填自己的座位号等同于 `null` |
| `revive` | `seat: 1..size` | play，仅房主 | 撤销该座位最近一次阵亡 |

`die` 的检查顺序（第一条不满足的决定错误码，被拒绝时什么都不改、谁的身份都不亮）：

1. `killer` 必须是 `null` 或 1..`size` 的整数，否则 `bad_request`。
2. 阶段必须是 play，否则 `wrong_phase`。
3. 发送者必须已入座，否则 `not_seated`。
4. 发送者不能已出局，否则 `is_out`。
5. `killer` 指向别的座位时，该座位不能已出局，否则 `bad_request`（`msg` 为「击杀者必须是还没出局的座位」）。

通过后服务器依次做：

- **换将或出局**（客户端不能选）：发送者有备用武将、还没上过场、并且（`size` 为 8 时）本队名额大于 0，则备用武将上场：`deployed = true`、`mainDead = true`，`size` 为 8 时本队名额减 1。否则该座位出局：`out = true`。已经上过备用的座位再次阵亡，死的是备用武将，一定出局。
- **亮身份**：发送者的 `role` 对所有人公开；`killer` 是别的座位时，那个座位的 `role` 也对所有人公开。
- 向所有连接发新的 `state`，再广播一条 `{"t":"notice","kind":"death","seat":3,"killer":5,"out":false,"deployed":true}`：`seat` 阵亡的座位，`killer` 击杀者座位或 `null`，`out` 是否出局，`deployed` 这次是否换上了备用。`out` 与 `deployed` 恰有一个为真。

阵亡台词：页面在发 `die` 之前先用 `say`（`skill` 为 `"阵亡"`）发出当前武将的阵亡台词。`say` 的规则不变，出局的座位发 `say` 也不会被拒绝（其武将本来就是公开的）。出局的座位照常收到 `state`、`notice`、`said`，可以继续旁观。

`revive` 的检查顺序：`seat` 不是 1..`size` 的整数报 `bad_request`；阶段不是 play 报 `wrong_phase`；不是房主报 `not_host`；该座位没有可撤销的阵亡报 `no_death`。通过后：

- 该座位 `out` 为真：改回 `out = false`，其余不动。
- 否则若 `mainDead` 为真：`mainDead = false`、`deployed = false`（备用武将重新变为只有本人可见），`size` 为 8 时本队名额加 1。
- 已经公开的身份**不收回**。`revive` 不发 `notice`，只发新的 `state`。
- 一个座位先换将、后出局的，撤销两次才回到原样。

### 换将名额（quota）

- 只在 `size` 为 8 时存在。两队：`zhu` 加 `zhong` 一队，对应 `quota.zhu`；`nei` 加 `fan` 一队，对应 `quota.fan`。每局开始时各为 2。
- `state.quota` 对所有连接公开（包括未入座的旁观连接）：每次阵亡都会亮身份，所以名额的变化不泄露额外信息。
- `size` 为 2..7 时 `state.quota` 为 `null`，换将不限次数（每个座位仍然只有一名备用）。
- `start`、`again`、`reset` 以及在 lobby 修改 `size` 都会把名额重置；这三个操作同时清空所有座位的 `mainDead`、`out` 和已亮出的身份。

### `deploy` 的变化

- `size` 为 2..7：行为不变（只公开备用武将，不标记 `mainDead`，不亮身份）。唯一的新限制是已出局的座位报 `is_out`。用 `deploy` 上过备用的座位之后再 `die`，一定出局。
- `size` 为 8：报 `use_die`，`msg` 为「8 人局换将有名额限制，请点「阵亡」来换上备用武将」。

### 新增错误码

| `code` | 含义 |
|---|---|
| `is_out` | 发送者已出局，不能再 `die` 或 `deploy` |
| `use_die` | `size` 为 8 时不接受 `deploy`，要用 `die` |
| `no_death` | `revive` 指向的座位没有可撤销的阵亡 |

### 与旧页面、旧数据的兼容

- 旧页面在 `size` 为 8 的房间里点「备用上场」会收到 `use_die` 的中文提示；其余功能不受影响。`size` 为 2..7 时旧页面照常可用。
- 新页面连到旧服务器：`state` 里没有 `quota` 字段（新服务器在 2..7 人时发的是 `null`，不是缺省），页面据此退回旧的「备用上场」按钮和「阵亡」台词按钮。
- 存储里的旧房间没有 `quota`，座位上没有 `mainDead`、`out` 和「已亮身份」标记：读取时按「无人阵亡、名额全满」补齐。旧规则下已经上场的备用武将保持原样，不占名额。

## 第三期补充：平移座次（rotate）

决定见设计文档第 13 节（用户原话：「我们有个随机一号位的规则，这样就需要一个平移座次的功能」）。

### 客户端 → 服务器

| `t` | 其余字段 | 允许的阶段 | 说明 |
|---|---|---|---|
| `rotate` | `first: 1..size \| null`（必须带这个字段） | lobby、identity、draft、play，仅房主 | 把整桌环形平移，使 `first` 号位变成 1 号位。`null` 表示由服务器随机抽 |

检查顺序：`first` 不是 `null` 也不是 1..`size` 的整数报 `bad_request`；阶段是 ended 报 `wrong_phase`；不是房主报 `not_host`。

通过后：

- 原 `first` 号位变成 1 号位，原 `first + 1` 号位变成 2 号位，依此类推，到 `size` 后绕回 1。换算：原 `o` 号位的新座次是 `((o - first + size) mod size) + 1`。空座位一起移动，所以每个人的左右邻座和顺时针顺序都不变。
- `first` 为 `null` 时，服务器在**有人的座位**中等概率抽一个（随机数在服务器端产生，客户端不能指定结果）。
- 座位上的一切跟着人走：昵称、令牌、身份、候选、登场与备用、锁定、`deployed`、`mainDead`、`out`、已亮出的身份。房主身份绑定在令牌上，`hostSeat` 随之变成房主的新座次。阶段、轮次、倒计时、`quota` 都不变。8 人局的裁决只看环形上的相对位置，平移后不需要重新裁决。
- 连接不需要重连：服务器按令牌认人，每个连接从下一条 `state` 的 `you.seat` 得知自己的新座次。
- 向所有连接发新的 `state`，再广播 `{"t":"notice","kind":"rotate","from":3,"random":false}`：`from` 是变成 1 号位的那个座位的**原**座次，`random` 表示是否由服务器抽取。
- `first` 为 1：什么都不变，也不发 `state` 和 `notice`。随机抽到 1 号位时座次同样不变，但仍会发 `state` 和 `notice`（`from` 为 1、`random` 为真），让全桌看到抽签结果。
- 可以指定空座位（只可能出现在 lobby）。

平移之后，所有带座次的消息（`said.seat`、`death` 的 `seat` 与 `killer`、`die.killer`、`revive.seat`、`kick.seat`、`sit.seat`）都按新座次计。页面收到 `rotate` 提示时，要把自己按座次缓存的东西（台词气泡、台词记录）换算到新座次，并关掉可能引用旧座次的对话框。

旧页面不认识 `rotate` 提示，会忽略它，但仍会按新的 `state` 正确重画座位。
