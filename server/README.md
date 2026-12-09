# 联机牌桌服务器

`/table/` 页面的后端。它是一个 Cloudflare Worker（Cloudflare 的无服务器函数），每个房间对应一个持久对象（Durable Object，带自己存储和定时器的单例对象）。秘密（身份、候选、备用武将）只保存在持久对象里，服务器为每个连接单独计算「你能看到的状态」再发送。

- 行为规则：`docs/superpowers/specs/2026-12-09-live-table-design.md`
- 接口约定（protocol）：`docs/superpowers/specs/2026-12-09-live-table-protocol.md`

## 目录

| 文件 | 作用 |
|---|---|
| `src/rules.js` | 纯函数（pure function，不依赖外部状态的函数）：人数校验、环形四连座检测、超时补将 |
| `src/machine.js` | 房间状态机（state machine）：`reduce(状态, 令牌, 消息, 环境)` 返回新状态和事件；`viewFor(状态, 令牌)` 生成某个观察者的 `state` 消息。时钟和随机数发生器（RNG）由外部注入，不依赖 Cloudflare |
| `src/index.js` | Worker 入口与持久对象 `Room`：路由、跨域资源共享（CORS）与来源（Origin）检查、存储、WebSocket、定时器（alarm） |
| `test/` | 单元测试（unit test），用 Node 自带的 `node:test` |
| `e2e.mjs` | 端到端测试（end-to-end test）：对着本机运行的服务器，用 8 个 WebSocket 连接走完一局 |
| `wrangler.jsonc` | `wrangler`（Cloudflare 的命令行工具）的配置 |

## 准备

需要 Node 22 以上（端到端测试用到 Node 自带的 WebSocket；开发时用的是 Node 24）。

```
cd server
npm install
```

## 单元测试

```
npm test
```

不需要启动服务器，也不需要 Cloudflare 账号。覆盖内容：

- 8 个座位分两队的 70 种分布，恰有 8 种判为四连座；
- 人数校验、超时补将的各种残缺情况；
- 每条阶段转换，以及各种被拒绝的操作（阶段不对、不是房主、已锁定、已提交、选择无效）；
- 保密性：走完整局，对发给每个连接的每一条消息做检查，确认序列化后的 JSON 里不含别人尚未公开的身份、登场武将、备用武将、候选武将和令牌（token）。

## 本地运行

```
npm run dev
```

服务器监听 `http://localhost:8787`。数据存在 `server/.wrangler/` 下，删掉这个目录即清空所有本地房间。

手动验证：

```
curl -X POST -H "Origin: http://localhost:8000" http://localhost:8787/rooms
```

应返回 `{"code":"XXXX"}`。请求必须带允许的 `Origin` 头，否则返回 403。允许的来源只有 `https://shijuli2015.github.io`、`http://localhost:*`、`http://127.0.0.1:*`。浏览器会自动带上这个头。

如果 8787 端口已被占用，换一个端口：

```
npx wrangler dev --ip 127.0.0.1 --port 8791
```

## 端到端测试

端到端测试里有一个「有人不锁定、等倒计时到点」的场景。正常的选将时长最短 1 分钟，为了不用干等，服务器支持一个仅供开发使用的环境变量 `DEV_FAST_CLOCK`：设为 `1` 时，一「分钟」按一秒计算。接口约定不变，`draftMinutes` 仍是 1–30 的整数。这个变量默认是 `0`，线上不要打开。

终端一：

```
npm run dev:fast
```

终端二：

```
npm run e2e
```

`npm run dev:fast` 等于 `wrangler dev --var DEV_FAST_CLOCK:1`。如果服务器不在默认地址，用环境变量 `API` 指定：

```
API=http://127.0.0.1:8791 npm run e2e
```

脚本依次验证三件事，最后输出 `3 passed, 0 failed`：

1. 建房、跨域预检请求（preflight）、来源限制、不存在的房间返回 404；
2. 8 人加 1 名旁观连接走完一局：四连座被判 `split` 并回到报身份，再提交一个合法分布得到 `pass`，8 人填候选并锁定，一人「备用上场」，房主结束并揭晓，再来一局；中途有一人断线后凭令牌回到原座位；
3. 两名玩家不锁定，倒计时到点后服务器补将，所有人收到 `timeout`。

如果没有用 `dev:fast` 启动，第 3 项会失败并提示原因；设 `SKIP_TIMEOUT=1` 同样记为失败（未运行），不会被当成通过。

## 部署

需要一个免费的 Cloudflare 账号。只需登录一次：

```
npx wrangler login
```

之后每次发布：

```
npx wrangler deploy
```

发布成功后命令行会打印服务器地址，形如：

```
https://sgs-table.<你的子域名>.workers.dev
```

`sgs-table` 是 `wrangler.jsonc` 里的 `name`。`Room` 在配置里登记为 SQLite 存储的持久对象（`new_sqlite_classes`），免费套餐只支持这一种。

## 交给前端构建的地址

前端只需要服务器的根地址（接口约定里的 `API`），不带结尾的斜杠，也不带 `/rooms`：

| 场景 | 地址 |
|---|---|
| 本地开发 | `http://localhost:8787` |
| 线上 | `https://sgs-table.<你的子域名>.workers.dev` |

前端由它拼出两个地址：

- 建房：`POST {API}/rooms`
- 连接：把 `http` 换成 `ws`（`https` 换成 `wss`），即 `wss://sgs-table.<你的子域名>.workers.dev/rooms/{房间码}/ws`

如果以后站点换了域名，要同时修改 `src/index.js` 里的 `ALLOWED_ORIGIN` 并重新部署，否则浏览器的请求会被 403 拒绝。

## 实现说明

- 房间码 4 位。建房时 Worker 让对应的持久对象写入初始状态；没有初始状态的房间码一律返回 404，所以猜房间码不会凭空造出房间。
- 使用 WebSocket 休眠接口（WebSocket Hibernation API）：没有消息时对象可以被换出内存而连接不断，状态每次变化都写入存储，醒来后从存储恢复。每个连接的令牌存在连接的附件（attachment）里。
- 每个房间只用一个定时器：选将阶段指向截止时刻，其余时间指向「最后一次活动后 24 小时」。到点后要么结算选将，要么关闭所有连接并删除全部数据。
- `seats[i].connected` 由当前存活的连接算出，不存盘。同一个令牌可以开多个标签页。
- 每次状态变化后，先发 `state`，再发 `notice`。
