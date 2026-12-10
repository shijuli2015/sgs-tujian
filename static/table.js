// 联机牌桌: the one page of the site that talks to a server. A room lives behind a
// WebSocket; every `state` message is this player's complete view of the room and the
// page is redrawn from it, nothing else is trusted. The only things kept locally are the
// seat token, the nickname, and the draft being typed (which the server also holds).
// Wire format: docs/superpowers/specs/2026-12-09-live-table-protocol.md
//
// Voice lines (second phase of that document): during play a player taps a skill of
// their own general; this device alone plays the recording, and the server relays the
// text to the whole table as `said`. Nobody else's phone makes a sound.
//
// Deaths: a player taps 「阵亡」 on their own seat and says who killed them (`die`). The
// server brings the backup on by itself or puts the seat out, and makes the dead seat's
// role (and the killer's) public. The host can undo a death (`revive`).
//
// Turning the table: the host can make another seat seat 1 (`rotate`), by choice or by the
// server's draw. Seat numbers then change under everybody; whatever this page keeps per
// seat number (bubbles, the log, an open dialog) is moved or dropped in onRotate().
//
// Background music: a bar docked to the bottom of the page, per device, silent until it
// is tapped and never synced. It has nothing to do with the server.
(function () {
  "use strict";

  var ROLES = [
    { id: "zhu", name: "主公" }, { id: "zhong", name: "忠臣" },
    { id: "nei", name: "内奸" }, { id: "fan", name: "反贼" }
  ];
  var ROLE_NAME = { zhu: "主公", zhong: "忠臣", nei: "内奸", fan: "反贼" };
  var PHASE_NAME = { lobby: "大厅", identity: "报身份", draft: "选将", play: "对局中", ended: "已结束" };
  var KINGDOM = { wei: "魏", shu: "蜀", wu: "吴", qun: "群", jin: "晋", shen: "神" };
  var NOTICE = {
    invalid: "有人填错身份，请全部重新提交",
    split: "四连座，重开：重发身份牌后再提交",
    pass: "裁决通过，开始选将",
    passSmall: "身份已收齐，开始选将",      // 2-7 players: nothing was checked, so no "裁决"
    timeout: "选将时间到，没锁定的已由系统补齐"
  };
  var DEFAULT_API = "http://localhost:8787";
  var SLOTS = 5;
  var DEATH = "阵亡";        // the `skill` a death line is sent under, fixed by the protocol
  var SAY_GAP = 1100;       // the server drops a second `say` within one second
  var BUBBLE_MS = 6000, FADE_MS = 500, LOG_MAX = 20;
  var BGM_RATES = [1, 1.1, 1.25, 1.5];           // playback speed choices for the music bar
  var BGM_KEY = "sgs-table-bgm", BGM_NAMES = "sgs-table-bgm-names";
  var BGM_MODES = [["list", "列表循环"], ["one", "单曲循环"], ["shuffle", "随机"]];
  var BGM_GROUPS = [["cdn", "游戏内 BGM"], ["fan", "玩家二创"], ["song", "官方主题曲"]];
  var BGM_NAME_MAX = 16;
  var EMBED_SANDBOX = "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox";
  // what a framed player may ask the browser for; autoplay is deliberately not in it
  var EMBED_ALLOW = "fullscreen; encrypted-media; picture-in-picture";
  // The players this page will frame: [key, name on the row, the one address shape accepted,
  // kind]. Bilibili: its stock outside player for one video (BV id = "BV1" + 9 base58
  // characters), never autoplaying; a 16:9 video. Spotify: its embed for one track (22
  // base62 characters); a 152 px audio card that plays only a preview to someone not signed in.
  var EMBEDS = [
    ["spotify", "Spotify", /^https:\/\/open\.spotify\.com\/embed\/track\/[0-9A-Za-z]{22}$/, "audio"]
  ];
  var DUCK = 0.25;          // how far the music drops while a voice line plays on this device
  var STALL_MS = 15000;     // a track that has not started by then counts as failed

  // ================================================================ pure helpers
  // Nothing in this block touches the DOM; node loads the file and tests these directly.

  // "#k7qm " -> "K7QM"; anything that is not four letters/digits -> ""
  function normCode(text) {
    var t = String(text || "").replace(/^#/, "").trim().toUpperCase();
    return /^[A-Z0-9]{4}$/.test(t) ? t : "";
  }

  function cleanApi(url) {
    var t = String(url || "").trim();
    return /^https?:\/\/[^\s/]/i.test(t) ? t.replace(/\/+$/, "") : "";
  }

  // ?api= wins over the address baked in by build.py, so a local server can be tried
  // against the published page
  function pickApi(search, builtIn) {
    var q = "";
    try { q = new URLSearchParams(search || "").get("api") || ""; } catch (e) { q = ""; }
    return cleanApi(q) || cleanApi(builtIn) || DEFAULT_API;
  }

  function wsUrl(api, code) {
    return api.replace(/^http/i, "ws") + "/rooms/" + encodeURIComponent(code) + "/ws";
  }

  // How many seats a room has: `size` from the server, else (a server from before 2-8
  // players) the length of `seats`, else 8.
  function tableSize(state) {
    var n = state && typeof state.size === "number" ? state.size
      : state && Array.isArray(state.seats) ? state.seats.length : 8;
    return n === Math.floor(n) && n >= 2 && n <= 8 ? n : 8;
  }

  // Columns of the wide (two-row) layout for n seats: the top row holds ceil(n/2).
  // Two players sit side by side in one row.
  function seatCols(n) { return n <= 2 ? 2 : Math.ceil(n / 2); }

  // Where a seat sits in the grid so that 1..n run clockwise, as around the real table,
  // with seat n next to (under) seat 1. `cols` names the layout, n defaults to 8.
  // 4, wide, two rows: the top row runs left to right, the bottom row right to left.
  //    n=8: 1 2 3 4 / 8 7 6 5    n=5: 1 2 3 / 5 4 _    n=3: 1 2 / 3 _    n=2: 1 2
  // 2, phones, two columns: 1 top left, then down the right column and back up the left.
  //    n=8: 1 2 / 8 3 / 7 4 / 6 5    n=5: 1 2 / 5 3 / 4 _    n=3: 1 2 / 3 _
  function seatPos(seat, cols, n) {
    if (!(n >= 1)) n = 8;
    if (cols === 4) {
      var top = n <= 2 ? n : Math.ceil(n / 2);
      return seat <= top ? { row: 1, col: seat } : { row: 2, col: n + 1 - seat };
    }
    if (seat === 1) return { row: 1, col: 1 };
    return seat <= Math.floor(n / 2) + 1 ? { row: seat - 1, col: 2 } : { row: n + 2 - seat, col: 1 };
  }

  // Milliseconds left, by the server's clock: `offset` is server now minus local now,
  // measured when the state arrived, so a phone with a wrong clock still counts right.
  function remaining(deadline, offset, localNow) {
    if (deadline == null) return null;
    return Math.max(0, deadline - (localNow + offset));
  }

  function clock(ms) {
    var s = Math.ceil(ms / 1000);
    return Math.floor(s / 60) + ":" + ("0" + (s % 60)).slice(-2);
  }

  function backoff(attempt) { return Math.min(15000, 1000 * Math.pow(2, Math.max(0, attempt))); }

  function viewOf(code, missing, state) {
    if (!code) return "home";
    if (missing) return "missing";
    if (!state) return "connecting";
    return PHASE_NAME[state.phase] ? state.phase : "connecting";
  }

  function seatedCount(state) {
    return state.seats.filter(function (s) { return s.name != null; }).length;
  }

  function validName(text) {
    var t = String(text || "").trim();
    return Array.from(t).length >= 1 && Array.from(t).length <= 12 ? t : "";
  }

  // Same lookup as /draft/: exact name, then prefix, then substring, then pinyin/initials.
  function findCard(text, cards, bySlug) {
    var t = String(text || "").trim();
    if (!t) return null;
    if (bySlug[t]) return bySlug[t];
    var low = t.toLowerCase();
    var starts = null, has = null, py = null;
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i], n = c.name;
      if (n === t) return c;
      if (!starts && n.indexOf(t) === 0) starts = c;
      if (!has && n.indexOf(t) > -1) has = c;
      if (!py && /^[a-z]+$/.test(low) &&
        (c.py || "").split(" ").concat((c.ini || "").split(" ")).indexOf(low) > -1) py = c;
    }
    return starts || has || py;
  }

  // What the typed slots amount to: a slug per slot ("" when nothing matches), which
  // slots repeat an earlier one, and the list the server should hold.
  function resolveSlots(slots, find) {
    var slugs = [], dup = [], list = [];
    slots.forEach(function (text) {
      var c = find(text), slug = c ? c.slug : "";
      var again = !!slug && list.indexOf(slug) > -1;
      slugs.push(slug); dup.push(again);
      if (slug && !again) list.push(slug);
    });
    return { slugs: slugs, dup: dup, list: list };
  }

  // The server leaves out what this viewer may not see, so "null" has three meanings
  // that `picked`, `deployed` and the phase tell apart.
  function mainInfo(seat, phase) {
    if (seat.main) return { kind: "card", slug: seat.main };
    var shown = phase === "play" || phase === "ended";
    return { kind: shown && seat.picked ? "none" : "blank", slug: "" };
  }

  function backupInfo(seat, phase, isMe) {
    if (seat.backup) return { kind: seat.deployed ? "deployed" : "visible", slug: seat.backup };
    if (seat.deployed) return { kind: "none", slug: "" };
    if (seat.picked && (isMe || phase === "ended")) return { kind: "none", slug: "" };
    return { kind: "hidden", slug: "" };
  }

  // ---- deaths
  // The general a seat has on the table right now: the backup once the main one has died.
  // `swapped` says so; the main general is then drawn small and greyed.
  function standing(seat, phase) {
    var m = mainInfo(seat, phase);
    if (!(seat.mainDead && seat.deployed)) return { kind: m.kind, slug: m.slug, swapped: false };
    return { kind: seat.backup ? "card" : "none", slug: seat.backup || "", swapped: true };
  }

  // What the server will do when this player (their own seat, their own role) reports a
  // death: bring the backup on, or put the seat out and why ("none" no backup, "used" it
  // has been on already, "quota" the team has none left). `quota` is the state's
  // { zhu, fan } at a table of 8, null below; `left` is the team's count before this death.
  function deathPlan(seat, role, quota) {
    var team = role === "zhu" || role === "zhong" ? "zhu" : "fan";
    var left = quota && typeof quota[team] === "number" ? quota[team] : null;
    if (!seat.backup) return { deploy: false, why: "none", left: left };
    if (seat.deployed) return { deploy: false, why: "used", left: left };
    if (left !== null && left <= 0) return { deploy: false, why: "quota", left: left };
    return { deploy: true, why: "", left: left };
  }

  // The toast for a `death` notice; `label` turns a seat number into "3 号位 张三".
  // "" when the notice is not usable.
  function deathText(m, size, label) {
    var ok = function (n) { return typeof n === "number" && n === Math.floor(n) && n >= 1 && n <= size; };
    if (!m || !ok(m.seat)) return "";
    return label(m.seat) + " 阵亡" +
      (ok(m.killer) && m.killer !== m.seat ? "，由 " + label(m.killer) + " 击杀" : "") +
      (m.out ? "，出局" : m.deployed ? "，备用上场" : "");
  }

  // ---- turning the table
  // The new number of old seat `o` once old seat `from` has become seat 1 of n.
  function movedSeat(o, from, n) { return ((o - from) % n + n) % n + 1; }

  // ---- voice lines
  function clip(text, n) { return Array.from(String(text == null ? "" : text).trim()).slice(0, n).join(""); }

  // Names of the skills that have at least one line, in the order the card prints them.
  function voiceSkills(entry, card) {
    if (!entry || !entry.skills) return [];
    var order = card && card.skills ? card.skills.map(function (k) { return k.n; }) : [];
    var rank = function (n) { var i = order.indexOf(n); return i < 0 ? order.length : i; };
    return Object.keys(entry.skills)
      .filter(function (n) { return Array.isArray(entry.skills[n]) && entry.skills[n].length > 0; })
      .map(function (n, i) { return { n: n, r: rank(n), i: i }; })
      .sort(function (a, b) { return a.r - b.r || a.i - b.i; })
      .map(function (x) { return x.n; });
  }

  // Whose lines the buttons speak: the main general until the backup is deployed, then
  // the backup, unless the player switched back (`pick`). `both` says a switch exists.
  // A dead main general (`mainDead`) no longer speaks, and a seat that is out has nobody.
  function voiceChoice(main, backup, deployed, pick, mainDead, out) {
    if (out) return { slug: "", both: false };
    if (mainDead) main = "";
    var bk = deployed && backup ? backup : "";
    var both = !!(main && bk);
    return { slug: both ? (pick === "main" ? main : bk) : (bk || main || ""), both: both };
  }

  // Index of a random line out of n, never `last` again when there is a choice.
  // rnd is Math.random()'s result, passed in so this can be tested.
  function pickLine(n, last, rnd) {
    if (!(n > 0)) return -1;
    if (!(last >= 0 && last < n) || n === 1) return Math.min(n - 1, Math.floor(rnd * n));
    var j = Math.min(n - 2, Math.floor(rnd * (n - 1)));
    return j >= last ? j + 1 : j;
  }

  // A `said` from the server, checked and trimmed; null when it is not usable.
  // `size` is the number of seats at this table (8 when not given).
  function cleanSaid(m, size) {
    var seat = m && m.seat;
    if (!(size >= 1)) size = 8;
    if (typeof seat !== "number" || seat < 1 || seat > size || seat !== Math.floor(seat)) return null;
    var text = clip(m.text, 120);
    if (!text) return null;
    return { seat: seat, general: clip(m.general, 80), skill: clip(m.skill, 20), text: text };
  }

  // ---- background music
  // data/bgm.json as published by build.py, checked: only https audio is kept, and a
  // track without a title gets a numbered one.
  function cleanBgm(list) {
    var seen = {}, n = { cdn: 0, song: 0, fan: 0 }, res = [], web = /^https:\/\/[^\s"'<>]+$/i;
    (Array.isArray(list) ? list : []).forEach(function (t) {
      if (!t || typeof t !== "object") return;
      var id = clip(t.id, 60), audio = String(t.audio || ""), page = String(t.page || "");
      if (!id || seen[id] || !web.test(audio)) return;
      var group = t.group === "song" || t.group === "fan" ? t.group : "cdn";
      seen[id] = true;
      n[group]++;
      res.push({
        id: id, group: group,
        title: clip(t.title, 60) || (group === "cdn" ? "BGM " : group === "fan" ? "二创 " : "主题曲 ") + n[group],
        credits: clip(t.credits, 80), year: typeof t.year === "number" ? t.year : null,
        general: clip(t.general, 40), audio: audio, page: web.test(page) ? page : ""
      });
    });
    return res;
  }

  // Which of EMBEDS an address belongs to ("bilibili"), or "" when it matches none.
  function embedProvider(url) {
    var t = String(url == null ? "" : url), hit = "";
    EMBEDS.forEach(function (p) { if (!hit && p[2].test(t)) hit = p[0]; });
    return hit;
  }

  // The only addresses this page will ever put in an iframe: the players in EMBEDS, exactly
  // as the catalogue gives them. Anything else -> "" and the row keeps just its link.
  // (NetEase's outchain player used to be allowed; it showed but played none of these songs.)
  function embedUrl(url) {
    return embedProvider(url) ? String(url) : "";
  }

  function embedName(provider) {
    var name = "";
    EMBEDS.forEach(function (p) { if (p[0] === provider) name = p[1]; });
    return name;
  }

  // "video" (a 16:9 player), "audio" (a short card) or "" for a provider this page does not frame.
  function embedKind(provider) {
    var kind = "";
    EMBEDS.forEach(function (p) { if (p[0] === provider) kind = p[3]; });
    return kind;
  }

  // Songs the audio element cannot play (NetEase refuses the outer file link): listed
  // with a link to their own page and, when the catalogue has one, the official video's
  // embedded player. Rows with a player come first; otherwise the published order is kept.
  function linkBgm(list) {
    var seen = {}, res = [], web = /^https:\/\/[^\s"'<>]+$/i;
    (Array.isArray(list) ? list : []).forEach(function (t) {
      if (!t || typeof t !== "object" || t.group !== "link") return;
      var id = clip(t.id, 60), page = String(t.page || "");
      if (!id || seen[id] || !web.test(page) || !clip(t.title, 60)) return;
      seen[id] = true;
      res.push({ id: id, title: clip(t.title, 60), credits: clip(t.credits, 80),
                 year: typeof t.year === "number" ? t.year : null, note: clip(t.note, 60),
                 general: clip(t.general, 40), page: page, embed: embedUrl(t.embed),
                 provider: embedProvider(t.embed),
                 // only an explicit true counts as "plays the whole song without signing in"
                 full: !!embedUrl(t.embed) && t.embed_full === true });
    });
    return res.filter(function (t) { return t.embed; }).concat(res.filter(function (t) { return !t.embed; }));
  }

  // The name shown for a track: the one this device gave it, else the published title.
  function bgmName(t, names) {
    return clip(names && typeof names[t.id] === "string" ? names[t.id] : "", BGM_NAME_MAX) || t.title;
  }

  // The track to play after `cur`: one step forward or back (dir 1 / -1) in list order,
  // or a random other one when shuffling. Ids in `skip` are passed over (they have just
  // failed); "" means nothing is left to try.
  function bgmStep(ids, cur, dir, shuffle, skip, rnd) {
    var ok = ids.filter(function (id) { return !(skip && skip[id]); });
    if (!ok.length) return "";
    if (shuffle) {
      var others = ok.filter(function (id) { return id !== cur; });
      if (!others.length) return ok[0];
      return others[Math.min(others.length - 1, Math.floor(rnd * others.length))];
    }
    var n = ids.length, at = ids.indexOf(cur);
    if (at < 0) at = dir > 0 ? -1 : 0;
    for (var k = 1; k <= n; k++) {
      var id = ids[((at + dir * k) % n + n) % n];
      if (!(skip && skip[id])) return id;
    }
    return "";
  }

  var pure = {
    cleanBgm: cleanBgm, linkBgm: linkBgm, embedUrl: embedUrl, embedProvider: embedProvider, embedName: embedName, embedKind: embedKind, bgmName: bgmName, bgmStep: bgmStep,
    clip: clip, voiceSkills: voiceSkills, voiceChoice: voiceChoice, pickLine: pickLine, cleanSaid: cleanSaid,
    normCode: normCode, cleanApi: cleanApi, pickApi: pickApi, wsUrl: wsUrl, seatPos: seatPos, seatCols: seatCols, tableSize: tableSize,
    remaining: remaining, clock: clock, backoff: backoff, viewOf: viewOf, seatedCount: seatedCount,
    validName: validName, findCard: findCard, resolveSlots: resolveSlots,
    mainInfo: mainInfo, backupInfo: backupInfo, standing: standing, deathPlan: deathPlan, deathText: deathText, movedSeat: movedSeat
  };
  if (typeof document === "undefined") {
    if (typeof module !== "undefined") module.exports = pure;
    return;
  }

  // ================================================================ page state
  var API = DEFAULT_API;
  var code = "";            // room in the URL hash
  var S = null;             // last `state` from the server
  var offset = 0;           // server clock minus local clock
  var conn = "idle";        // idle | connecting | open | retrying | missing
  var ws = null, wsGen = 0, attempts = 0, retryTimer = null;

  var cards = [], bySlug = {}, cardsState = 0;      // 0 loading, 1 ready, -1 failed
  var ui = { role: "", stamp: "", sent: false };    // identity being chosen, not yet sent
  var D = null;                                     // draft being typed, see draftModel()
  var draftKey = "";                                // what the editor on screen was built for
  var syncTimer = null;
  var modal = null;
  var memory = {};                                  // stands in when localStorage is refused

  var lines = null, linesState = 0;                 // data/lines.json: 0 not asked, 1 loading, 2 ready, -1 failed
  var voice = { pick: "", last: {}, at: 0, err: false, errTimer: null };
  var player = null;                                // the one line playing on this device
  var bubbles = {};                                 // seat -> { skill, text, until }
  var said = [];                                    // newest first, at most LOG_MAX

  var R = {};                                       // page regions, see boot()

  // background music, see buildBgm(). Only vol, mode, last, open and names are stored.
  var B = {
    el: null, audio: null, list: null, linkList: null,
    tracks: [], links: [], embed: "",               // embed: id of the link row whose video player is open
    state: 0,                           // data/bgm.json: 0 not asked, 1 loading, 2 ready, -1 failed
    want: false,                                    // play was tapped before the list arrived
    cur: "", status: "idle",                        // idle | loading | playing | paused
    vol: 0.6, mode: "list", last: "", open: false, names: {},
    failed: {},                                     // id -> true, shown on the row until it plays again
    streak: {},                                     // ids that failed in a row since the last one that played
    history: [],                                    // what 上一首 goes back through when shuffling
    gen: 0, stallTimer: null, played: false, retried: false, stale: false,
    duck: 1, duckTo: 1, duckTimer: null, duckGuard: null
  };

  function $(s) { return document.querySelector(s); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function enc(s) { return encodeURIComponent(s); }
  function find(text) { return findCard(text, cards, bySlug); }

  function lsGet(k) {
    try { var v = localStorage.getItem(k); return v == null ? (memory[k] || null) : v; }
    catch (e) { return memory[k] || null; }
  }
  function lsSet(k, v) {
    memory[k] = v;
    try { localStorage.setItem(k, v); } catch (e) { /* private mode */ }
  }
  function lsDel(k) {
    delete memory[k];
    try { localStorage.removeItem(k); } catch (e) { /* private mode */ }
  }

  // ================================================================ toasts and dialogs
  function toast(msg, kind) {
    var box = $("#t-toasts");
    var el = document.createElement("div");
    el.className = "t-toast" + (kind ? " " + kind : "");
    el.textContent = msg;
    box.appendChild(el);
    while (box.children.length > 3) box.removeChild(box.firstChild);
    setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 4500);
  }

  // In-page stand-in for confirm()/prompt(): opts = { title, text, ok, danger, input, onOk }.
  // opts.html is ready-made markup placed under the text (the death dialog's choices);
  // opts.read(box) then returns what was chosen, or null with opts.readError shown.
  function openModal(opts) {
    closeModal();
    var box = $("#t-modal");
    var inp = opts.input
      ? '<input class="gen-input t-modal-input" id="t-modal-input" maxlength="' + (opts.input.max || 12) +
        '" placeholder="' + esc(opts.input.placeholder || "") + '" value="' + esc(opts.input.value || "") +
        '" autocomplete="off" enterkeyhint="done">'
      : "";
    box.innerHTML =
      '<form class="t-modal-box" role="dialog" aria-modal="true" aria-labelledby="t-modal-title">' +
        '<h2 id="t-modal-title">' + esc(opts.title) + "</h2>" +
        (opts.text ? '<p>' + esc(opts.text) + "</p>" : "") + (opts.html || "") + inp +
        '<p class="t-modal-err" id="t-modal-err" hidden></p>' +
        '<div class="t-modal-actions">' +
          '<button type="button" class="t-btn" data-m="cancel">取消</button>' +
          '<button type="submit" class="t-btn ' + (opts.danger ? "danger" : "primary") + '">' +
            esc(opts.ok || "确认") + "</button>" +
        "</div></form>";
    box.hidden = false;
    modal = { opts: opts, phase: S ? S.phase : "", back: document.activeElement };
    var first = box.querySelector("input") || box.querySelector('[type="submit"]');
    if (first) { first.focus(); if (first.select) first.select(); }
  }

  function closeModal() {
    if (!modal) return;
    var back = modal.back;
    modal = null;
    var box = $("#t-modal");
    box.hidden = true;
    box.innerHTML = "";
    if (back && document.contains(back) && back.focus) back.focus();
  }

  function wireModal() {
    var box = $("#t-modal");
    box.addEventListener("click", function (e) {
      if (e.target === box || e.target.closest('[data-m="cancel"]')) closeModal();
    });
    box.addEventListener("submit", function (e) {
      e.preventDefault();
      if (!modal) return;
      var opts = modal.opts, val = "";
      if (opts.input) {
        val = opts.input.check ? opts.input.check($("#t-modal-input").value) : $("#t-modal-input").value;
        if (!val && !opts.input.optional) {
          var err = $("#t-modal-err");
          err.textContent = opts.input.error || "请填写";
          err.hidden = false;
          return;
        }
      }
      if (opts.read) {
        val = opts.read(box);
        if (val == null) {
          var bad = $("#t-modal-err");
          bad.textContent = opts.readError || "请选择";
          bad.hidden = false;
          return;
        }
      }
      closeModal();
      opts.onOk(val);
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && modal) closeModal();
    });
  }

  function copy(text, btn, done) {
    var label = btn.dataset.label || btn.textContent;
    btn.dataset.label = label;
    function flash(ok) {
      btn.textContent = ok ? done : "复制失败";
      setTimeout(function () { btn.textContent = label; }, 1600);
    }
    function fallback() {
      var ta = document.createElement("textarea");
      ta.value = text; ta.style.cssText = "position:fixed;opacity:0";
      document.body.appendChild(ta); ta.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      flash(ok);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { flash(true); }, fallback);
    } else { fallback(); }
  }

  // ================================================================ connection
  function tokenKey() { return "sgs-table-token:" + code; }

  function send(msg) {
    if (!ws || ws.readyState !== 1 || conn !== "open") {
      toast("还没连上服务器，稍后再试", "bad");
      return false;
    }
    ws.send(JSON.stringify(msg));
    return true;
  }

  function disconnect() {
    wsGen++;
    clearTimeout(retryTimer);
    if (ws) { try { ws.close(); } catch (e) { /* already closed */ } }
    ws = null;
  }

  function connect() {
    clearTimeout(retryTimer);
    if (!code || conn === "missing") return;
    var gen = ++wsGen, sock, alive = false, room = code;
    if (ws) { try { ws.close(); } catch (e) { /* already closed */ } }
    ws = null;
    conn = S || attempts ? "retrying" : "connecting";
    paintConn();
    try { sock = new WebSocket(wsUrl(API, room)); }
    catch (e) { retry(); return; }
    ws = sock;
    sock.onopen = function () {
      if (gen !== wsGen) return;
      var token = lsGet(tokenKey());
      sock.send(JSON.stringify(token ? { t: "hello", token: token } : { t: "hello" }));
    };
    sock.onmessage = function (e) {
      if (gen !== wsGen) return;
      var m = null;
      try { m = JSON.parse(e.data); } catch (err) { m = null; }
      if (!m || typeof m !== "object") return;
      if (m.t === "state") alive = true;
      onMessage(m);
    };
    sock.onclose = function () {
      if (gen !== wsGen) return;
      ws = null;
      // a browser never says why a WebSocket handshake failed, so ask the same address
      // over plain HTTP: the server answers 404 there too when the room is gone
      if (!alive) probe(room);
      retry();
    };
  }

  function retry() {
    if (conn === "missing") return;
    conn = "retrying";
    paintConn();
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, backoff(attempts++));
  }

  function probe(room) {
    if (!window.fetch) return;
    fetch(API + "/rooms/" + enc(room) + "/ws").then(function (r) {
      if (r.status !== 404 || room !== code || conn === "open") return;
      disconnect();
      conn = "missing";
      S = null;
      closeModal();
      render();
    }).catch(function () { /* server unreachable: keep retrying */ });
  }

  function onMessage(m) {
    if (m.t === "welcome") {
      if (m.token) lsSet(tokenKey(), String(m.token));
    } else if (m.t === "state") {
      if (!Array.isArray(m.seats) || !m.you) return;
      m.size = tableSize(m);                           // a server from before 2-8 players sends none
      S = m;
      offset = (typeof m.now === "number" ? m.now : Date.now()) - Date.now();
      conn = "open";
      attempts = 0;
      render();
    } else if (m.t === "notice" && m.kind === "rotate") {
      onRotate(m);
    } else if (m.t === "notice" && m.kind === "death") {
      var dead = S ? deathText(m, S.seats.length, seatLabel) : "";
      if (dead) toast(dead);
    } else if (m.t === "notice") {
      var small = m.kind === "pass" && S && S.size !== 8;
      if (NOTICE[m.kind]) toast(small ? NOTICE.passSmall : NOTICE[m.kind], m.kind === "pass" ? "good" : "bad");
    } else if (m.t === "said") {
      onSaid(m);
    } else if (m.t === "error") {
      toast(m.msg || "操作被拒绝", "bad");
    }
  }

  // The table was turned: old seat `from` is seat 1 now, and the state that came just
  // before this notice already has the new numbers. Move what is kept per seat number.
  function onRotate(m) {
    if (!S) return;
    var n = S.seats.length, from = m.from;
    if (typeof from !== "number" || from !== Math.floor(from) || from < 1 || from > n) return;
    if (from !== 1) {
      closeModal();                                    // a dialog may name seats by their old numbers
      var next = {};
      Object.keys(bubbles).forEach(function (k) { next[movedSeat(+k, from, n)] = bubbles[k]; });
      bubbles = next;
      said.forEach(function (x) { x.seat = movedSeat(x.seat, from, n); });
      paintBubbles();
      put(R.log, logHTML());
    }
    var first = S.seats[0], who = "原 " + from + " 号位" + (first && first.name ? " " + first.name : "");
    toast(from === 1 ? (m.random ? "随机一号位：抽到的还是 1 号位，座次不变" : "座次不变")
      : "座次已" + (m.random ? "随机" : "") + "平移：" + who + " 现在是 1 号位", "good");
  }

  // phones drop the socket when the screen sleeps; come back at once instead of waiting
  // out the backoff
  function wake() {
    if (!code || conn === "missing" || document.hidden) return;
    if (ws && ws.readyState <= 1) return;
    attempts = 0;
    connect();
  }

  function setRoom(next) {
    disconnect();
    code = next;
    S = null;
    conn = "idle";
    attempts = 0;
    ui = { role: "", stamp: "", sent: false };
    D = null;
    draftKey = "";
    clearTimeout(syncTimer);
    closeModal();
    stopAudio();
    voice.pick = ""; voice.last = {};
    bubbles = {}; said = [];
    if (code) connect();
    render();
  }

  function paintConn() {
    var el = $("#t-conn");
    put(el, conn !== "retrying" ? "" :
      "<span>" + (S ? "连接中断，正在重连…" : "连不上服务器，正在重试…") + "</span>" +
      '<button type="button" class="chip" id="t-retry" data-fk="retry">立即重试</button>');
    R.app.classList.toggle("t-stale", conn === "retrying" && !!S);
  }

  // ================================================================ drawing
  // Each region is only touched when its HTML actually changes, and focus is carried
  // across by data-fk, so a state pushed by somebody else's action does not disturb
  // what this player is doing.
  function put(el, html) {
    if (el._html === html) return;
    var fk = document.activeElement && el.contains(document.activeElement)
      ? document.activeElement.getAttribute("data-fk") : null;
    el._html = html;
    el.innerHTML = html;
    el.hidden = !html;
    if (fk) {
      var again = el.querySelector('[data-fk="' + fk + '"]');
      if (again && !again.disabled) again.focus();
    }
  }

  function me() { return S && S.you ? S.you : { seat: null }; }
  // A server from before deaths were tracked sends no `quota` at all (a current one sends
  // null below 8): the page then keeps the old 「备用上场」 button and 「阵亡」 voice line.
  function tracksDeaths() { return !!S && S.quota !== undefined; }
  function quotaHTML() {
    var q = S.quota;
    if (S.phase !== "play" || !q || typeof q.zhu !== "number" || typeof q.fan !== "number") return "";
    return '<span class="t-quota">换将名额：主忠方 <b>' + q.zhu + "</b> · 内反方 <b>" + q.fan + "</b></span>";
  }
  function cardName(slug) { return bySlug[slug] ? bySlug[slug].name : slug; }
  function seatLabel(seat) {
    var s = S.seats[seat - 1];
    return seat + " 号位" + (s && s.name ? " " + s.name : "");
  }

  function homeHTML(note) {
    return '<section class="filters t-home">' +
      (note ? '<p class="t-banner bad">' + esc(note) + "</p>" : "") +
      '<div class="t-home-row"><button type="button" class="t-btn primary big" data-act="create">创建牌局</button>' +
        '<span class="muted">创建后把链接发给同桌，各自用手机打开。2–8 人都能开，人数由房主在大厅里定。</span></div>' +
      '<form class="t-home-row" id="t-join">' +
        '<label for="t-code">已有房间码</label>' +
        '<input class="gen-input t-code" id="t-code" maxlength="4" autocomplete="off" autocapitalize="characters" ' +
          'spellcheck="false" placeholder="如 K7QM" enterkeyhint="go">' +
        '<button type="submit" class="t-btn">进入</button>' +
      "</form>" +
      '<p class="muted t-small">流程：入座 → 各自上报实体身份牌 → 限时选将 → 同看一张牌桌。' +
        "满 8 人时服务器会检查身份人数和四连座，2–7 人不检查。身份、备用武将和落选武将只有本人看得到。</p>" +
      "</section>";
  }

  function barHTML() {
    var you = me();
    var who = you.seat ? "你在 " + you.seat + " 号位" + (you.isHost ? "（房主）" : "") : "你还没入座";
    return '<div class="t-bar">' +
      '<span class="t-room">牌局 <b>' + esc(S.code || code) + "</b></span>" +
      '<span class="tag">' + PHASE_NAME[S.phase] + "</span>" +
      '<span class="t-who">' + who + "</span>" +
      '<span class="t-bar-actions">' +
        '<button type="button" class="chip" data-act="share" data-fk="share">复制邀请链接</button>' +
        '<button type="button" class="chip" data-act="exit" data-fk="exit">换房间</button>' +
      "</span></div>";
  }

  function bannerHTML() {
    var p = S.phase, v = S.lastVerdict, full = S.size === 8;     // only a table of 8 is checked
    if (full && p === "identity" && v === "invalid") {
      return '<div class="t-banner bad" role="alert"><b>有人填错了</b>人数不是 1 主 3 忠 1 内 3 反。' +
        "请所有人对照自己的身份牌重新提交。</div>";
    }
    if (full && p === "identity" && v === "split") {
      return '<div class="t-banner bad" role="alert"><b>四连座，重开</b>有一队 4 人座位相连。' +
        "请收回并重发实体身份牌，然后所有人重新提交。</div>";
    }
    if (p === "draft" && v === "pass") {
      // every seat that reported 主公 is public now: exactly one at 8, any number below 8
      var lords = S.seats.filter(function (s) { return s.role === "zhu"; })
        .map(function (s) { return esc(seatLabel(s.seat)); }).join("、");
      return '<div class="t-banner good">' +
        (full ? "<b>裁决通过</b>座位没有被劈成两半。" : "<b>身份已收齐</b>开始选将。") +
        (lords ? "主公是 " + lords + "。" : "") + "</div>";
    }
    if (p === "ended") {
      return '<div class="t-banner good"><b>牌局结束</b>所有身份和备用武将已揭晓。</div>';
    }
    return "";
  }

  function mainHTML() {
    var you = me(), p = S.phase, n;
    if (p === "lobby") {
      n = seatedCount(S);
      return '<section class="filters"><div class="frow">' +
        '<span class="t-count">已入座 <b>' + n + "/" + S.size + "</b></span>" +
        (you.seat
          ? '<button type="button" class="chip" data-act="rename" data-fk="rename">改昵称</button>' +
            '<button type="button" class="chip" data-act="leave" data-fk="leave">离座</button>'
          : '<span class="muted">点一个空座位入座，座次要和实际座位一致。</span>') +
        '<span class="muted t-push">' + S.size + " 人局，选将时长 " + S.draftMinutes + " 分钟" +
          (you.isHost ? "" : "，等房主开始") + "</span>" +
        "</div></section>";
    }
    if (!you.seat) {
      return '<section class="filters"><p class="muted t-plain">牌局已经开始，你不在座位上，只能看到公开的内容。</p>' +
        (quotaHTML() ? '<div class="frow">' + quotaHTML() + "</div>" : "") + "</section>";
    }
    if (p === "identity") {
      var prog = '<span class="t-count">已提交 <b>' + S.progress.identity + "/" + S.size + "</b></span>";
      var small = S.size !== 8;                        // 2-7 players: the server checks nothing
      if (you.role) {
        return '<section class="filters t-id"><div class="frow">' +
          '<span>你已提交：<b class="t-role r-' + you.role + '">' + ROLE_NAME[you.role] + "</b></span>" +
          '<span class="muted">' + (small ? "等其他人提交，齐了直接选将。" : "等其他人提交，齐了自动裁决。") +
          '</span><span class="t-push">' + prog + "</span>" +
          "</div></section>";
      }
      return '<section class="filters t-id">' +
        '<div class="frow"><span>按你拿到的身份牌如实选择，别人看不到：</span><span class="t-push">' + prog + "</span></div>" +
        '<div class="t-roles">' + ROLES.map(function (r) {
          return '<button type="button" class="t-rolebtn r-' + r.id + '" data-act="role" data-role="' + r.id +
            '" data-fk="role-' + r.id + '" aria-pressed="' + (ui.role === r.id) + '">' + r.name + "</button>";
        }).join("") + "</div>" +
        '<div class="frow"><button type="button" class="t-btn primary" data-act="identity" data-fk="identity"' +
          (ui.role ? "" : " disabled") + ">提交身份</button>" +
          '<span class="muted">提交后不能更改。</span></div>' +
        (small ? '<p class="muted t-small t-idnote">' + S.size + " 人局不做身份检查，全员提交后直接选将。</p>" : "") +
        "</section>";
    }
    if (p === "draft") {
      return '<section class="filters t-draftbar"><div class="frow">' +
        '<span class="t-clock" id="t-clock" aria-label="剩余时间"></span>' +
        '<span class="t-count">已锁定 <b>' + S.progress.locked + "/" + S.size + "</b></span>" +
        '<span class="muted t-push">' + (you.locked
          ? "你已锁定，等其他人选完或时间到。"
          : "时间到没锁定的，由系统从候选里补齐。") + "</span>" +
        "</div></section>";
    }
    if (p === "play") {
      return '<section class="filters"><div class="frow">' +
        "<span>你的身份：" + (you.role ? '<b class="t-role r-' + you.role + '">' + ROLE_NAME[you.role] + "</b>" : "—") + "</span>" +
        quotaHTML() +
        '<span class="muted">' + (!tracksDeaths() ? "备用武将只有你自己看得到，点「备用上场」后才公开。"
          : S.seats[you.seat - 1].out ? "你已出局，可以继续看牌桌。"
          : "备用武将只有你自己看得到。武将阵亡时点你座位上的「阵亡」，备用武将会自动上场，同时亮出身份。") + "点卡图看技能。" +
          (linesState === 2 && !S.seats[you.seat - 1].out ? "点你座位上的技能名念台词，配音只在你这部手机响。" : "") + "</span>" +
        "</div></section>";
    }
    return "";
  }

  // ---------------------------------------------------------------- seats
  function thumb(slug, cls) {
    var c = bySlug[slug];
    if (!c) return '<div class="' + cls + ' empty">' + esc(slug) + "</div>";
    return '<a class="' + cls + '" href="../generals/' + enc(slug) + '/" target="_blank" rel="noopener" title="' +
      esc(c.name + (c.title ? "「" + c.title + "」" : "")) + '"><img src="../img/thumb/' + enc(slug) +
      '.webp" alt="' + esc(c.name) + '" decoding="async"></a>';
  }

  function seatHTML(s, mode, n) {
    var you = me(), p = S.phase, mine = you.seat === s.seat, taken = s.name != null;
    var p4 = seatPos(s.seat, 4, n), p2 = seatPos(s.seat, 2, n);
    var cls = "seat tseat" + (mine ? " me" : "") + (taken ? "" : " vacant") +
      (taken && !s.connected ? " off" : "") + (s.role ? " id-" + s.role : "") + (mode === "table" && s.out ? " out" : "");
    var head = '<header class="seat-head"><span class="seat-no">' + s.seat + "</span>" +
      '<b class="tseat-name">' + (taken ? esc(s.name) : "空座") + "</b>" +
      (taken ? '<span class="t-dot' + (s.connected ? " on" : "") + '" title="' + (s.connected ? "在线" : "离线") + '"></span>' : "") +
      "</header>";
    var tags = "";
    if (mine) tags += '<span class="tag">我</span>';
    if (S.hostSeat === s.seat) tags += '<span class="tag tag-derived">房主</span>';
    if (taken && !s.connected) tags += '<span class="tag tag-derived">离线</span>';
    var body = "";

    if (mode === "lobby") {
      if (!taken) {
        body = '<button type="button" class="t-sit" data-act="sit" data-seat="' + s.seat + '" data-fk="sit-' + s.seat + '">' +
          (you.seat ? "换到这里" : "点此入座") + "</button>";
      } else if (you.isHost && !mine) {
        tags += '<button type="button" class="linkbtn" data-act="kick" data-seat="' + s.seat + '" data-fk="kick-' + s.seat + '">请离</button>';
      }
    } else if (mode === "roster") {
      if (s.role) tags = '<span class="tag t-roletag r-' + s.role + '">' + ROLE_NAME[s.role] + "</span>" + tags;
    } else if (mode === "table") {
      var role = s.role ? ROLE_NAME[s.role] : "？";
      tags = '<span class="tag t-roletag' + (s.role ? " r-" + s.role : " unknown") + '">' + role + "</span>" + tags;
      if (s.out) tags += '<span class="tag t-deadtag">出局</span>';
      if (p === "play" && you.isHost && tracksDeaths() && (s.out || s.mainDead)) {
        tags += '<button type="button" class="linkbtn" data-act="revive" data-seat="' + s.seat + '" data-fk="revive-' + s.seat + '">撤销阵亡</button>';
      }
      // `m` is the general on the table: the backup once the main one has died
      var m = standing(s, p), b = backupInfo(s, p, mine);
      // the wrapper is what a speech bubble is laid over, see paintBubbles()
      body = '<div class="tseat-stage">' + (m.kind === "card" ? thumb(m.slug, "seat-pic")
        : '<div class="seat-pic empty">' + (m.kind === "none" ? "未选" : "—") + "</div>") +
        (s.out ? '<span class="t-outmark" aria-hidden="true">出局</span>' : "") + "</div>";
      body += '<div class="tseat-gname">' + (m.kind === "card" ? esc(cardName(m.slug)) : "&nbsp;") + "</div>";
      var line;
      if (m.swapped) {
        // the dead main general, small and greyed, where the backup used to be listed
        line = (s.main ? thumb(s.main, "t-mini") : '<span class="t-mini empty"></span>') +
          '<span class="t-bk-text"><b>' + (s.main ? esc(cardName(s.main)) : "登场未选") + '</b></span><span class="tag t-deadtag">阵亡</span>';
      } else if (b.kind === "deployed") {
        line = thumb(b.slug, "t-mini") + '<span class="t-bk-text">备用 <b>' + esc(cardName(b.slug)) + '</b></span><span class="tag">已上场</span>';
      } else if (b.kind === "visible") {
        line = thumb(b.slug, "t-mini") + '<span class="t-bk-text">备用 <b>' + esc(cardName(b.slug)) + "</b>" +
          (p === "play" && mine ? '<small class="muted">仅你可见</small>' : "") + "</span>";
      } else if (b.kind === "none") {
        line = '<span class="t-mini empty"></span><span class="t-bk-text muted">备用 未选</span>';
      } else {
        line = '<span class="t-mini empty">？</span><span class="t-bk-text muted">备用 未公开</span>';
      }
      body += '<div class="tseat-backup' + (m.swapped ? " dead" : b.kind === "deployed" ? " deployed" : "") + '">' + line + "</div>";
      if (mine && p === "play" && tracksDeaths()) {
        if (!s.out) body += '<button type="button" class="t-btn small danger" data-act="die" data-fk="die">阵亡</button>';
      } else if (mine && p === "play" && b.kind === "visible") {
        body += '<button type="button" class="t-btn small" data-act="deploy" data-fk="deploy">备用上场</button>';
      }
      if (mine && p === "play") body += voiceHTML(s);
    }
    return '<article class="' + cls + '" data-s="' + s.seat + '" style="--r4:' + p4.row + ";--c4:" + p4.col + ";--r2:" + p2.row + ";--c2:" + p2.col + '">' +
      head + (tags ? '<div class="tseat-tags">' + tags + "</div>" : "") + body + "</article>";
  }

  function seatsHTML() {
    var p = S.phase;
    var mode = p === "lobby" ? "lobby" : (p === "play" || p === "ended" ? "table" : "roster");
    var n = S.seats.length;                            // laid out by what is actually drawn
    return '<div class="tseats m-' + mode + '" data-n="' + n + '" style="--w:' + seatCols(n) + '">' +
      S.seats.map(function (s) { return seatHTML(s, mode, n); }).join("") + "</div>" +
      '<p class="muted t-small">座位按顺时针排列，和实际牌桌一致。' +
        (mode === "table" ? "" : "圆点表示是否在线。") + "</p>";
  }

  // ---------------------------------------------------------------- voice lines
  function muted() { return lsGet("sgs-table-mute") === "1"; }

  function loadLines() {
    if (linesState) return;
    linesState = 1;
    fetch("../data/lines.json?v=" + (document.body.dataset.build || ""), { cache: "no-cache" })
      .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .then(function (d) {
        if (!d || typeof d !== "object" || Array.isArray(d)) throw new Error("bad lines");
        lines = d;
        linesState = 2;
        render();
      })
      .catch(function () { linesState = -1; });      // no buttons; the rest of the table is unaffected
  }

  function myVoice() {
    var you = me(), s = S && you.seat ? S.seats[you.seat - 1] : null;
    if (!s || S.phase !== "play" || linesState !== 2) return null;
    var ch = voiceChoice(s.main, s.backup, s.deployed, voice.pick, s.mainDead, s.out);
    if (!ch.slug) return null;
    var entry = lines[ch.slug] || null;
    return { seat: s, slug: ch.slug, both: ch.both, entry: entry,
      skills: voiceSkills(entry, bySlug[ch.slug]),
      death: !!entry && Array.isArray(entry.death) && entry.death.length > 0 };
  }

  // The buttons on this player's own seat card.
  function voiceHTML() {
    var v = myVoice();
    if (!v) return "";
    var who = !v.both ? "" : '<div class="t-voice-who" role="group" aria-label="念谁的台词">' +
      [["main", v.seat.main], ["backup", v.seat.backup]].map(function (w) {
        return '<button type="button" class="chip" data-act="voice-who" data-who="' + w[0] + '" data-fk="who-' + w[0] +
          '" aria-pressed="' + (v.slug === w[1]) + '">' + esc(cardName(w[1])) + "</button>";
      }).join("") + "</div>";
    // with deaths tracked the death line is spoken by the 「阵亡」 button, see askDie()
    var deathBtn = v.death && !tracksDeaths();
    if (!v.skills.length && !deathBtn) return '<div class="t-voice">' + who + '<p class="muted t-voice-none">暂无台词</p></div>';
    var btns = v.skills.map(function (n, i) {
      return '<button type="button" class="chip" data-act="say" data-skill="' + esc(n) + '" data-fk="say-' + i + '">' + esc(n) + "</button>";
    }).join("") + (deathBtn
      ? '<button type="button" class="chip t-say-death" data-act="say" data-death="1" data-fk="say-death">' + DEATH + "</button>" : "");
    var off = muted();
    return '<div class="t-voice">' + who + '<div class="t-voice-btns" role="group" aria-label="念台词">' + btns + "</div>" +
      '<div class="t-voice-foot"><button type="button" class="linkbtn t-mute" data-act="mute" data-fk="mute" aria-pressed="' + off +
        '" title="只关掉这部手机的配音，台词文字照常发出">' + (off ? "已静音" : "静音") + "</button>" +
        (voice.err ? '<span class="t-voice-err" role="status">配音加载失败</span>' : "") + "</div></div>";
  }

  function stopAudio() {
    var a = player;
    player = null;
    if (!a) return;
    a.onerror = null;
    try { a.pause(); } catch (e) { /* never started */ }
    syncDuck();
  }

  // The recording could not be fetched or the browser refused to play it. The text has
  // already gone out, so this is only a hint next to the buttons.
  function voiceFail() {
    voice.err = true;
    clearTimeout(voice.errTimer);
    voice.errTimer = setTimeout(function () { voice.err = false; if (S) render(); }, 4000);
    if (S) render();
  }

  function playLine(url) {
    stopAudio();
    if (!url || muted() || !/^https:\/\//i.test(url) || typeof Audio === "undefined") return;
    var a = new Audio(), p;
    player = a;
    syncDuck();                                        // the music steps back while the line plays
    a.preload = "auto";
    a.onerror = function () { if (player === a) { player = null; syncDuck(); voiceFail(); } };
    a.onended = function () { if (player === a) { player = null; syncDuck(); } };
    a.src = url;
    try { p = a.play(); } catch (e) { p = null; a.onerror(); }
    // AbortError only means a newer line cut this one off
    if (p && p.catch) p.catch(function (e) { if (player === a && !(e && e.name === "AbortError")) a.onerror(); });
  }

  function sayLine(b) { speak(b.dataset.death === "1", String(b.dataset.skill || "")); }

  // One random line of a skill, or the death line, of the general this player has on the
  // table: the text goes to the whole table, the recording plays here.
  function speak(death, skill) {
    var v = myVoice();
    if (!v || !v.entry) return;
    if (death) skill = DEATH;
    var list = death ? v.entry.death : v.entry.skills && v.entry.skills[skill];
    if (!Array.isArray(list) || !list.length) return;
    var now = Date.now();
    if (now - voice.at < SAY_GAP) return;              // the server would drop it; keep sound and text together
    var key = v.slug + (death ? "\n" : "\t" + skill);
    var i = pickLine(list.length, voice.last[key], Math.random());
    var text = clip(list[i] && list[i].text, 120);
    if (!text) return;
    if (!send({ t: "say", general: v.slug, skill: clip(skill, 20), text: text })) return;
    voice.at = now;
    voice.last[key] = i;
    if (voice.err) { voice.err = false; clearTimeout(voice.errTimer); render(); }
    playLine(list[i].audio);
  }

  function onSaid(m) {
    if (!S) return;
    var c = cleanSaid(m, S.seats.length);
    if (!c) return;
    var s = S.seats[c.seat - 1];
    bubbles[c.seat] = { skill: c.skill, text: c.text, until: Date.now() + BUBBLE_MS };
    said.unshift({ seat: c.seat, name: s && s.name ? s.name : "", general: c.general, skill: c.skill, text: c.text });
    if (said.length > LOG_MAX) said.length = LOG_MAX;
    paintBubbles();
    put(R.log, logHTML());
    setTimeout(paintBubbles, BUBBLE_MS + 30);
    setTimeout(paintBubbles, BUBBLE_MS + FADE_MS + 60);
  }

  // Bubbles are laid over the seat pictures after the seats are drawn, outside put()'s
  // HTML, so a line neither redraws the table nor moves anything in it. Called again
  // after every redraw and when a bubble is due to fade or go.
  function paintBubbles() {
    var now = Date.now(), n = S ? S.seats.length : 0;
    for (var seat = 1; seat <= n; seat++) {
      var b = bubbles[seat];
      if (b && now >= b.until + FADE_MS) { delete bubbles[seat]; b = null; }
      var stage = R.seats.querySelector('.m-table [data-s="' + seat + '"] .tseat-stage');
      if (!stage) continue;
      var el = stage.querySelector(".t-bubble");
      if (el && el._b !== b) { stage.removeChild(el); el = null; }
      if (!b) continue;
      if (!el) {
        el = document.createElement("div");
        el.className = "t-bubble";
        el._b = b;
        el.innerHTML = (b.skill ? "<b>" + esc(b.skill) + "</b>" : "") + "<span>" + esc(b.text) + "</span>";
        stage.appendChild(el);
      }
      el.classList.toggle("out", now >= b.until);
    }
  }

  function logHTML() {
    if (!S || !said.length || (S.phase !== "play" && S.phase !== "ended")) return "";
    return '<section class="filters t-logbox"><h2 class="t-log-head">台词记录</h2><ol class="t-log">' +
      said.map(function (x) {
        return '<li><span class="seat-no">' + x.seat + '</span><span class="t-log-who">' + esc(x.name || x.seat + " 号位") +
          (x.general ? " · " + esc(cardName(x.general)) : "") + '</span><span class="t-log-line">' +
          (x.skill ? "<b>" + esc(x.skill) + "</b>" : "") + esc(x.text) + "</span></li>";
      }).join("") + "</ol></section>";
  }

  // ---------------------------------------------------------------- background music
  // Per device and off until tapped: at a real table one phone plays it through a
  // speaker, so nothing is synced and the server never hears of it. The bar and its
  // audio element sit outside #t-app, where no redraw of the room reaches them, so a
  // phase change does not restart the music. The files are large (2-9 MB) and come from
  // other people's servers: preload is "none" and `src` is only set once a track is chosen.
  function bgmSave() {
    lsSet(BGM_KEY, JSON.stringify({ vol: B.vol, mode: B.mode, last: B.last, open: B.open, rate: B.rate || 1 }));
  }

  // "Was playing" is deliberately not stored: a reload always starts silent.
  // Playback speed for the music only; pitch is kept where the browser supports it.
  function bgmRate() {
    if (!B.audio) return;
    try {
      B.audio.preservesPitch = true;
      B.audio.defaultPlaybackRate = B.rate || 1;
      B.audio.playbackRate = B.rate || 1;
    } catch (e) { /* not supported: plays at normal speed */ }
  }

  function bgmRestore() {
    var s = null, n = null;
    try { s = JSON.parse(lsGet(BGM_KEY) || "null"); } catch (e) { s = null; }
    try { n = JSON.parse(lsGet(BGM_NAMES) || "null"); } catch (e) { n = null; }
    if (s && typeof s === "object") {
      if (typeof s.vol === "number" && s.vol >= 0 && s.vol <= 1) B.vol = s.vol;
      if (BGM_MODES.some(function (m) { return m[0] === s.mode; })) B.mode = s.mode;
      if (typeof s.last === "string") B.last = s.last;
      if (BGM_RATES.indexOf(s.rate) > -1) B.rate = s.rate;
      B.open = s.open === true;
    }
    if (n && typeof n === "object" && !Array.isArray(n)) B.names = n;
  }

  function bgmTrack(id) {
    for (var i = 0; i < B.tracks.length; i++) if (B.tracks[i].id === id) return B.tracks[i];
    return null;
  }
  function bgmIds() { return B.tracks.map(function (t) { return t.id; }); }

  // Asked for the first time the bar is opened or play is tapped, never on page load.
  function loadBgm() {
    if (B.state === 1 || B.state === 2) return;
    B.state = 1;
    fetch("../data/bgm.json?v=" + (document.body.dataset.build || ""), { cache: "no-cache" })
      .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .then(function (d) {
        var list = cleanBgm(d);
        B.links = linkBgm(d);
        if (!list.length) throw new Error("no tracks");
        B.tracks = list;
        B.state = 2;
      })
      .catch(function () { B.state = -1; })           // the bar says so; the rest of the page is unaffected
      .then(function () {
        var want = B.want;
        B.want = false;
        paintBgm();
        if (want && B.state === 2) bgmToggle();
      });
  }

  function bgmVolume() {
    if (!B.audio) return;
    try { B.audio.volume = Math.max(0, Math.min(1, B.vol * B.duck)); } catch (e) { /* iOS: volume is read-only */ }
  }

  // Ducking: the music drops to DUCK of its volume while a voice line plays on this
  // device and glides back when the line ends, fails or is cut off. Called wherever the
  // voice-line code changes `player`.
  function syncDuck() {
    B.duckTo = player ? DUCK : 1;
    clearTimeout(B.duckGuard);
    // a recording that stalls fires neither `ended` nor `error`; do not stay quiet for ever
    if (player) B.duckGuard = setTimeout(function () { B.duckTo = 1; duckRun(); }, 20000);
    duckRun();
  }

  function duckRun() {
    if (B.duckTimer || B.duck === B.duckTo) return;
    B.duckTimer = setInterval(function () {
      var d = B.duckTo - B.duck, step = d < 0 ? 0.15 : 0.05;     // down in a quarter second, back up in under one
      if (Math.abs(d) <= step) {
        B.duck = B.duckTo;
        clearInterval(B.duckTimer);
        B.duckTimer = null;
      } else B.duck += d < 0 ? -step : step;
      bgmVolume();
    }, 50);
  }

  function bgmMeta(t) {
    try {
      if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: bgmName(t, B.names), artist: t.credits || "三国杀", album: "牌桌背景音乐"
      });
    } catch (e) { /* no lock-screen controls, nothing else changes */ }
  }

  // Start (or resume) what is in the audio element. `fresh` sets the address again.
  function bgmPlay(t, fresh) {
    var a = B.audio, gen = ++B.gen, p;
    B.status = "loading";
    clearTimeout(B.stallTimer);
    B.stallTimer = setTimeout(function () { if (gen === B.gen && B.status === "loading") bgmFail(); }, STALL_MS);
    a.loop = B.mode === "one";
    bgmVolume();
    if (fresh) { B.stale = false; B.played = false; a.src = t.audio; }
    B.embed = "";                                      // one thing at a time: the video player goes
    try { p = a.play(); } catch (e) { p = null; }
    // AbortError: cut off by a newer choice or by pause. A file that cannot be fetched or
    // decoded also arrives as an `error` event, which is where it is handled.
    if (p && p.catch) p.catch(function (e) {
      if (gen !== B.gen || !e || e.name !== "NotAllowedError") return;
      clearTimeout(B.stallTimer);                      // the browser wants a tap first; wait for one
      B.status = "paused";
      paintBgm();
    });
    bgmMeta(t);
    paintBgm();
  }

  function bgmStart(id, byUser, back) {
    var t = bgmTrack(id);
    if (!t || !B.audio) return;
    if (byUser) B.streak = {};
    if (!back && B.cur && B.cur !== id) {
      B.history.push(B.cur);
      if (B.history.length > 50) B.history.shift();
    }
    B.cur = id;
    B.last = id;
    B.retried = false;
    bgmSave();
    bgmPlay(t, true);
  }

  function bgmStop() {
    var a = B.audio;
    B.gen++;
    clearTimeout(B.stallTimer);
    B.status = "idle";
    try { a.pause(); a.removeAttribute("src"); a.load(); } catch (e) { /* nothing was loading */ }
  }

  // The current track errored or never started. Say so on its row; in list and shuffle
  // mode move on, but give up once every track has failed in a row.
  function bgmFail() {
    var id = B.cur, t = bgmTrack(id);
    if (!t) return;
    // a NetEase address only resolves to a file for a while, so one that was playing and
    // then broke (a long pause, usually) is asked for once more before it counts
    if (B.played && !B.retried) { B.retried = true; bgmPlay(t, true); return; }
    bgmStop();                                         // also ends a download that is still stalling
    B.failed[id] = true;
    B.streak[id] = true;
    var next = B.mode === "one" ? "" : bgmStep(bgmIds(), id, 1, B.mode === "shuffle", B.streak, Math.random());
    if (next) bgmStart(next, false);
    else { B.streak = {}; paintBgm(); }
  }

  function bgmPause() {
    B.gen++;
    clearTimeout(B.stallTimer);
    B.status = "paused";
    try { B.audio.pause(); } catch (e) { /* not started yet */ }
  }

  function bgmToggle() {
    var t;
    if (!B.audio) return;
    if (B.state !== 2) {                               // first tap: fetch the list, then come back here
      B.want = true;
      if (B.state === -1) B.state = 0;
      loadBgm();
      paintBgm();
      return;
    }
    if (B.status === "loading" || B.status === "playing") {
      bgmPause();
      paintBgm();
      return;
    }
    t = bgmTrack(B.cur);
    if (B.status === "paused" && t) return bgmPlay(t, B.stale);
    bgmStart(t ? t.id : bgmTrack(B.last) ? B.last : B.tracks[0].id, true);
  }

  function bgmSkip(dir) {
    if (B.state !== 2) return;
    var shuffle = B.mode === "shuffle";
    if (dir < 0 && shuffle && B.history.length) return bgmStart(B.history.pop(), true, true);
    var next = bgmStep(bgmIds(), B.cur || B.last, dir, shuffle, null, Math.random());
    if (next) bgmStart(next, true);
  }

  // The official video's player for one link row: open it (and only it), or close it again. The
  // frame is somebody else's page, so nothing here can start, stop, skip or quieten it;
  // closing takes the iframe out of the document, which is the only way to silence it.
  function bgmEmbed(id) {
    var t = null;
    B.links.forEach(function (x) { if (x.id === id && x.embed) t = x; });
    B.embed = t && B.embed !== id ? id : "";
    if (B.embed && (B.status === "loading" || B.status === "playing")) bgmPause();
    paintBgm();
  }

  function bgmRename(id) {
    var t = bgmTrack(id);
    if (!t) return;
    openModal({
      title: "给「" + t.title + "」改名",
      text: "只存在这部手机上，留空恢复原名。",
      ok: "保存",
      input: { value: bgmName(t, B.names) === t.title ? "" : bgmName(t, B.names), placeholder: "如 登录、战斗",
        max: BGM_NAME_MAX, optional: true, check: function (v) { return clip(v, BGM_NAME_MAX); } },
      onOk: function (name) {
        if (name && name !== t.title) B.names[id] = name; else delete B.names[id];
        lsSet(BGM_NAMES, JSON.stringify(B.names));
        if (B.cur === id) bgmMeta(t);
        paintBgm();
      }
    });
  }

  function bgmListHTML() {
    if (B.state === -1) {
      return '<p class="t-bgm-msg" role="status">曲目加载失败<button type="button" class="linkbtn" data-b="reload" data-fk="bgm-reload">重试</button></p>';
    }
    if (B.state !== 2) return '<p class="t-bgm-msg muted">正在加载曲目…</p>';
    return BGM_GROUPS.map(function (g) {
      var items = B.tracks.filter(function (t) { return t.group === g[0]; });
      if (!items.length) return "";
      return '<h3 class="t-bgm-group">' + g[1] + '</h3><ul class="t-bgm-items">' + items.map(function (t) {
        var name = bgmName(t, B.names), on = B.cur === t.id && B.status !== "idle";
        var sub = [t.general, name === t.title ? "" : t.title, t.credits, t.year].filter(Boolean).join(" · ");
        return '<li class="t-bgm-item' + (on ? " on" : "") + '">' +
          '<button type="button" class="t-bgm-pick" data-b="pick" data-id="' + esc(t.id) + '" data-fk="bgm-' + esc(t.id) +
            '" aria-pressed="' + on + '"><b>' + esc(name) + "</b>" + (sub ? "<small>" + esc(sub) + "</small>" : "") + "</button>" +
          '<button type="button" class="linkbtn" data-b="rename" data-id="' + esc(t.id) + '" data-fk="bgm-name-' + esc(t.id) +
            '" aria-label="给 ' + esc(name) + ' 改名">改名</button>' +
          (B.failed[t.id] ? '<p class="t-bgm-bad" role="status">这首暂时放不了' +
            (t.page ? '<a href="' + esc(t.page) + '" target="_blank" rel="noopener noreferrer">去网易云听</a>' : "") + "</p>" : "") +
          "</li>";
      }).join("") + "</ul>";
    }).join("");
  }

  // The link rows are a region of their own, so that the open iframe is only rebuilt
  // when a player is opened or closed, never because the audio element changed state.
  // The iframe exists only while B.embed names its row: none before a tap, none after 关闭.
  // sandbox: scripts + its own origin are what the player needs to run and fetch the video;
  // popups (escaping the sandbox) let its "watch on the site" links work. It gets no
  // top-navigation, forms, downloads or modals. `allow` (EMBED_ALLOW) lets it go fullscreen
  // and play protected media; it is never given autoplay, and no referrer is sent.
  // Three groups: official videos to play here, songs with an audio card that only
  // previews unless the listener is signed in to that service, then the rows that only link out.
  function bgmLinkRow(t) {
    var open = B.embed === t.id && !!t.embed, name = embedName(t.provider), video = embedKind(t.provider) === "video";
    var verb = video ? "在这里看" : "在这里听";
    var tag = !t.embed ? "" : video ? name + "视频" : name + (t.full ? "" : " 试听");
    var sub = [tag, t.general, t.note, t.credits, t.year].filter(Boolean).join(" · ");
    return '<li class="t-bgm-item link' + (open ? " on" : "") + '">' +
      '<div class="t-bgm-pick"><b>' + esc(t.title) + "</b>" + (sub ? "<small>" + esc(sub) + "</small>" : "") + "</div>" +
      (t.embed ? '<button type="button" class="linkbtn t-bgm-here" data-b="embed" data-id="' + esc(t.id) + '" data-fk="bgm-embed-' +
        esc(t.id) + '" aria-expanded="' + open + '" aria-label="' + (open ? "关闭 " : verb + " ") + esc(t.title) + '">' +
        (open ? "关闭" : verb) + "</button>" : "") +
      '<a class="linkbtn" href="' + esc(t.page) + '" target="_blank" rel="noopener noreferrer" aria-label="去网易云听 ' +
        esc(t.title) + '">' + (t.embed ? "网易云 ↗" : "去网易云听 ↗") + "</a>" +
      (open ? '<div class="t-bgm-embed ' + (video ? "video" : "audio") + '"><iframe src="' + esc(t.embed) + '" title="' + esc(name) +
        (video ? "官方视频：" : " 播放器：") + esc(t.title) +
        '" loading="lazy" referrerpolicy="no-referrer" allow="' + EMBED_ALLOW + '" allowfullscreen sandbox="' + EMBED_SANDBOX +
        '"></iframe></div>' : "") +
      "</li>";
  }

  function bgmLinksHTML() {
    if (B.state !== 2 || !B.links.length) return "";
    var video = B.links.filter(function (t) { return t.embed && embedKind(t.provider) === "video"; });
    var audio = B.links.filter(function (t) { return t.embed && embedKind(t.provider) !== "video"; });
    var rest = B.links.filter(function (t) { return !t.embed; });
    var group = function (label, hint, rows) {
      return rows.length ? '<h3 class="t-bgm-group">' + label + '</h3><p class="muted t-bgm-hint">' + hint + "</p>" +
        '<ul class="t-bgm-items">' + rows.map(bgmLinkRow).join("") + "</ul>" : "";
    };
    return group("官方视频", "点「在这里看」打开官方上传的视频，要在视频里再点一下播放。下面的播放键和音量管不到它，点「关闭」才会停。", video) +
      group("Spotify 试听", "点「在这里听」打开 Spotify 的播放器。没登录 Spotify 只能试听一小段，登录后才是整首。下面的播放键和音量管不到它，点「关闭」才会停。", audio) +
      group("只能去网易云听", "这些歌网易云不让外站播放，别的平台也没找到能嵌进来的，点开会跳到网易云。", rest);
  }

  // The bar shows once this device is in a room, and stays while a track is loaded.
  function paintBgm() {
    var el = B.el;
    if (!el) return;
    var show = !!B.audio && (!!S || !!B.cur || !!B.embed);
    if (el.hidden === show) {
      el.hidden = !show;
      if (show) document.body.dataset.bgm = "1"; else delete document.body.dataset.bgm;
    }
    if (!show) return;
    if (B.open && B.state === 0) loadBgm();            // left open last time
    var t = bgmTrack(B.cur) || bgmTrack(B.last);
    var busy = B.status === "loading" || B.status === "playing" || B.want;
    var say = B.state === -1 ? "曲目加载失败"
      : B.state === 1 ? "正在加载曲目…"
      : B.status === "loading" ? "加载中…"
      : B.status === "playing" ? "播放中"
      : B.embed ? "别家的播放器开着，要在它里面点播放"
      : B.status === "paused" ? "已暂停"
      : t && B.failed[t.id] ? "这首暂时放不了"
      : "点 ▶ 播放，只在这部手机上响";
    var play = el.querySelector(".t-bgm-play"), more = el.querySelector(".t-bgm-more");
    play.textContent = busy ? "❚❚" : "▶︎";
    play.setAttribute("aria-label", busy ? "暂停背景音乐" : "播放背景音乐");
    el.querySelector(".t-bgm-title").textContent = t ? bgmName(t, B.names) : "背景音乐";
    el.querySelector(".t-bgm-say").textContent = say;
    el.classList.toggle("bad", say === "曲目加载失败" || say === "这首暂时放不了");
    el.classList.toggle("on", B.status === "playing");
    el.querySelector(".t-bgm-panel").hidden = !B.open;
    more.textContent = B.open ? "收起" : "曲目";
    more.setAttribute("aria-expanded", String(B.open));
    BGM_MODES.forEach(function (m) {
      el.querySelector('[data-mode="' + m[0] + '"]').setAttribute("aria-pressed", String(B.mode === m[0]));
    });
    BGM_RATES.forEach(function (r) {
      var rb = el.querySelector('[data-rate="' + r + '"]');
      if (rb) rb.setAttribute("aria-pressed", String((B.rate || 1) === r));
    });
    if (B.open) put(B.list, bgmListHTML());
    // also while the panel is shut: starting a track from the bar has to remove an open player
    if (B.open || B.linkList._html) put(B.linkList, bgmLinksHTML());
    try {
      if ("mediaSession" in navigator) {
        navigator.mediaSession.playbackState = B.status === "idle" ? "none" : B.status === "paused" ? "paused" : "playing";
      }
    } catch (e) { /* older browsers */ }
  }

  function onBgm(b) {
    var act = b.dataset.b;
    if (act === "toggle") return bgmToggle();
    if (act === "open") {
      B.open = !B.open;
      bgmSave();
      if (B.open && B.state === -1) B.state = 0;       // opening again is also a retry
      return paintBgm();
    }
    if (act === "reload") { B.state = 0; loadBgm(); return paintBgm(); }
    if (act === "prev") return bgmSkip(-1);
    if (act === "next") return bgmSkip(1);
    if (act === "mode") {
      B.mode = b.dataset.mode;
      if (B.audio) B.audio.loop = B.mode === "one";
      bgmSave();
      return paintBgm();
    }
    if (act === "rate") {
      B.rate = BGM_RATES.indexOf(Number(b.dataset.rate)) > -1 ? Number(b.dataset.rate) : 1;
      bgmRate();
      bgmSave();
      return paintBgm();
    }
    if (act === "pick") {
      if (B.cur === b.dataset.id && B.status !== "idle") return bgmToggle();
      return bgmStart(b.dataset.id, true);
    }
    if (act === "rename") return bgmRename(b.dataset.id);
    if (act === "embed") return bgmEmbed(b.dataset.id);
  }

  function buildBgm() {
    if (typeof Audio === "undefined") return;          // no bar at all on a browser that cannot play
    bgmRestore();
    var el = document.createElement("aside"), a = document.createElement("audio");
    el.className = "t-bgm";
    el.id = "t-bgm";
    el.hidden = true;
    el.setAttribute("aria-label", "背景音乐");
    el.innerHTML = '<div class="t-bgm-inner">' +
      '<div class="t-bgm-panel" id="t-bgm-panel" hidden>' +
        '<div class="t-bgm-ctl">' +
          '<button type="button" class="chip" data-b="prev">上一首</button>' +
          '<button type="button" class="chip" data-b="next">下一首</button>' +
          '<span class="t-bgm-modes" role="group" aria-label="播放方式">' + BGM_MODES.map(function (m) {
            return '<button type="button" class="chip" data-b="mode" data-mode="' + m[0] + '" aria-pressed="false">' + m[1] + "</button>";
          }).join("") + "</span>" +
        "</div>" +
        '<div class="t-bgm-ctl"><span class="t-bgm-modes" role="group" aria-label="播放速度"><span class="muted">速度</span>' + BGM_RATES.map(function (r) {
            return '<button type="button" class="chip" data-b="rate" data-rate="' + r + '" aria-pressed="false">' + r + "×</button>";
          }).join("") + "</span></div>" +
        '<label class="t-bgm-vol"><span>音量</span><input type="range" id="t-bgm-vol" min="0" max="100" step="1" value="' +
          Math.round(B.vol * 100) + '"></label>' +
        '<div class="t-bgm-list"><div class="t-bgm-tracks"></div><div class="t-bgm-links" hidden></div></div>' +
        '<p class="muted t-bgm-note">音乐直接取自三国杀网页版和网易云音乐，试听来自 Spotify 上的官方发布，本站不存音频。只在这部手机上响，别人听不到。</p>' +
      "</div>" +
      '<div class="t-bgm-row">' +
        '<button type="button" class="t-bgm-play" data-b="toggle" aria-label="播放背景音乐">▶︎</button>' +
        '<div class="t-bgm-now"><b class="t-bgm-title">背景音乐</b><small class="t-bgm-say" role="status"></small></div>' +
        '<button type="button" class="chip t-bgm-more" data-b="open" aria-expanded="false" aria-controls="t-bgm-panel">曲目</button>' +
      "</div></div>";
    a.preload = "none";
    el.appendChild(a);                                 // no controls, so it draws nothing; put() never touches the bar
    document.body.appendChild(el);
    B.el = el;
    B.list = el.querySelector(".t-bgm-tracks");
    B.linkList = el.querySelector(".t-bgm-links");
    B.audio = a;
    // A new track resets the speed in some browsers, so it is put back whenever one loads or starts.
    a.addEventListener("loadedmetadata", bgmRate);
    a.addEventListener("play", bgmRate);

    el.addEventListener("click", function (e) {
      var b = e.target.closest("[data-b]");
      if (b && !b.disabled) onBgm(b);
    });
    el.addEventListener("input", function (e) {
      if (e.target.id !== "t-bgm-vol") return;
      B.vol = Math.max(0, Math.min(100, +e.target.value || 0)) / 100;
      bgmVolume();
      bgmSave();
    });

    a.addEventListener("playing", function () {
      clearTimeout(B.stallTimer);
      B.status = "playing";
      B.played = true;
      B.streak = {};
      delete B.failed[B.cur];
      paintBgm();
    });
    // the system or a headset can pause it too; at the end of a track `ended` follows
    a.addEventListener("pause", function () {
      if (B.status !== "playing" || a.ended) return;
      B.status = "paused";
      paintBgm();
    });
    a.addEventListener("ended", function () {         // never fires in 单曲循环: the element loops by itself
      if (B.status !== "playing") return;
      var next = bgmStep(bgmIds(), B.cur, 1, B.mode === "shuffle", null, Math.random());
      if (next) bgmStart(next, false);
    });
    a.addEventListener("error", function () {
      if (B.status === "paused") { B.stale = true; return; }      // found out on the next tap of play
      if (B.status !== "idle") bgmFail();
    });

    try {
      if ("mediaSession" in navigator) {
        [["play", function () { if (B.status === "paused" || B.status === "idle") bgmToggle(); }],
          ["pause", function () { if (B.status === "loading" || B.status === "playing") bgmToggle(); }],
          ["previoustrack", function () { bgmSkip(-1); }],
          ["nexttrack", function () { bgmSkip(1); }]].forEach(function (h) {
          try { navigator.mediaSession.setActionHandler(h[0], h[1]); } catch (e) { /* this action is not offered here */ }
        });
      }
    } catch (e) { /* no Media Session, skip silently */ }
  }

  function hostHTML() {
    if (!me().isHost) return "";
    var p = S.phase, main = "";
    if (p === "lobby") {
      var n = seatedCount(S), m = S.draftMinutes, size = S.size;
      main = '<span class="t-step">人数 ' +
        '<button type="button" class="chip" data-act="size" data-d="-1" data-fk="size-"' + (size <= 2 ? " disabled" : "") + ' aria-label="减一人">−</button>' +
        "<b>" + size + " 人</b>" +
        '<button type="button" class="chip" data-act="size" data-d="1" data-fk="size+"' + (size >= 8 ? " disabled" : "") + ' aria-label="加一人">＋</button></span>' +
        '<span class="t-step">选将时长 ' +
        '<button type="button" class="chip" data-act="min" data-d="-1" data-fk="min-"' + (m <= 1 ? " disabled" : "") + ' aria-label="减一分钟">−</button>' +
        "<b>" + m + " 分钟</b>" +
        '<button type="button" class="chip" data-act="min" data-d="1" data-fk="min+"' + (m >= 30 ? " disabled" : "") + ' aria-label="加一分钟">＋</button></span>' +
        '<button type="button" class="t-btn primary" data-act="start" data-fk="start"' + (n === size ? "" : " disabled") + ">" +
        (n === size ? "开始" : "开始（还差 " + (size - n) + " 人）") + "</button>";
    } else if (p === "play") {
      main = '<button type="button" class="t-btn primary" data-act="end" data-fk="end">结束并揭晓</button>';
    } else if (p === "ended") {
      main = '<button type="button" class="t-btn primary" data-act="again" data-fk="again">再来一局</button>';
    } else {
      main = '<span class="muted">' + (p === "identity" ? "有人迟迟不交，可以重置回大厅换人。" : "选将中，时间到自动进入对局。") + "</span>";
    }
    // turning the table is allowed until the game has ended
    var turn = p === "ended" ? "" : '<div class="frow t-turn"><span class="flabel">座次</span>' +
      '<button type="button" class="chip" data-act="rotate-random" data-fk="rotate-random">随机一号位</button>' +
      '<button type="button" class="chip" data-act="rotate-pick" data-fk="rotate-pick"' +
        (S.seats.some(function (x) { return x.seat !== 1 && x.name != null; }) ? "" : " disabled") + ">指定一号位</button></div>";
    return '<section class="filters t-host"><div class="frow"><span class="flabel">房主</span>' + main + "</div>" + turn +
      '<details class="t-more"><summary>更多</summary><div class="frow">' +
        '<button type="button" class="chip" data-act="reset" data-fk="reset">重置回大厅</button>' +
        '<span class="muted t-small">保留座位，清空身份和选将。</span></div></details>' +
      "</section>";
  }

  // ---------------------------------------------------------------- draft editor
  function draftStoreKey() { return "sgs-table-draft:" + code; }

  // The five boxes hold what was typed; slugs are derived from them on every change.
  // Typed text survives a reload from localStorage; failing that the server's copy of
  // the candidates is turned back into names.
  function draftModel() {
    var saved = null;
    try { saved = JSON.parse(lsGet(draftStoreKey()) || "null"); } catch (e) { saved = null; }
    var d = { round: S.round, slots: [], main: "", backup: "", auto: false, dirty: false, sent: "", sentGen: 0 };
    if (saved && saved.round === S.round && Array.isArray(saved.slots)) {
      d.dirty = true;         // may hold typing the server never received; drawDraft() settles it
      d.slots = saved.slots.map(function (x) { return String(x || ""); });
      d.main = String(saved.main || "");
      d.backup = String(saved.backup || "");
    } else {
      d.slots = (S.you.candidates || []).map(cardName);
      d.main = S.you.main || "";
      d.backup = S.you.backup || "";
    }
    while (d.slots.length < SLOTS) d.slots.push("");
    d.slots.length = SLOTS;
    return d;
  }

  function saveDraft() {
    lsSet(draftStoreKey(), JSON.stringify({ round: D.round, slots: D.slots, main: D.main, backup: D.backup }));
  }

  // a mark on a general that is no longer among the candidates means nothing
  function pruneMarks(res) {
    if (D.main && res.list.indexOf(D.main) < 0) D.main = "";
    if (D.backup && res.list.indexOf(D.backup) < 0) D.backup = "";
  }

  function cardHead(c) {
    return '<span class="kb k-' + c.kingdom + '">' + esc(KINGDOM[c.kingdom] || c.kingdom) + "</span>" +
      '<b class="draft-name">' + esc(c.name) + "</b>" +
      '<span class="hp"><span class="heart">♥</span>' + (c.hp === c.maxHp ? c.maxHp : c.hp + "/" + c.maxHp) + "</span>" +
      (c.lord ? '<span class="tag">主公</span>' : "");
  }
  function cardPic(c) {
    return '<a class="draft-pic" href="../generals/' + enc(c.slug) + '/" target="_blank" rel="noopener" title="查看详情">' +
      '<img src="../img/card/' + enc(c.slug) + '.webp" alt="' + esc(c.name) + '" decoding="async"></a>';
  }
  function cardSkills(c) {
    return '<div class="draft-skills">' + c.skills.map(function (s) {
      return '<div class="draft-skill"><b>' + esc(s.n) + "</b>" + esc(s.t) + "</div>";
    }).join("") + "</div>";
  }

  function slotTop(i, res) {
    var text = D.slots[i], c = res.slugs[i] ? bySlug[res.slugs[i]] : null;
    if (!c) {
      return '<div class="draft-head"><span class="muted">第 ' + (i + 1) + " 个</span></div>" +
        '<div class="draft-pic empty">' + (text.trim() ? "找不到「" + esc(text.trim()) + "」" : "输入武将名") + "</div>";
    }
    return '<div class="draft-head">' + cardHead(c) + "</div>" + cardPic(c);
  }

  function slotBottom(i, res) {
    var slug = res.slugs[i], c = slug ? bySlug[slug] : null;
    if (!c) return "";
    if (res.dup[i]) return '<p class="t-dup">和前面重复了，换一个。</p>';
    return '<div class="t-picks">' +
      '<button type="button" class="chip" data-pick="main" data-i="' + i + '" aria-pressed="' + (D.main === slug) + '">登场</button>' +
      '<button type="button" class="chip" data-pick="backup" data-i="' + i + '" aria-pressed="' + (D.backup === slug) + '">备用</button>' +
      "</div>" + cardSkills(c);
  }

  function lockHTML(res) {
    var ready = !!(D.main && D.backup);
    var say = "候选 " + res.list.length + "/" + SLOTS + "　登场：" + (D.main ? "<b>" + esc(cardName(D.main)) + "</b>" : "未指定") +
      "　备用：" + (D.backup ? "<b>" + esc(cardName(D.backup)) + "</b>" : "未指定");
    return '<span class="t-lock-say">' + say + "</span>" +
      '<button type="button" class="t-btn primary" data-act="lock"' + (ready ? "" : " disabled") + ">锁定</button>";
  }

  // Redraws everything around the inputs, never the inputs, so typing keeps its focus.
  function paintDraft() {
    var res = resolveSlots(D.slots, find);
    pruneMarks(res);
    var els = R.draft.querySelectorAll(".t-slot");
    for (var i = 0; i < els.length; i++) {
      var slug = res.slugs[i], live = slug && !res.dup[i];
      els[i].className = "draft-card t-slot" + (live && D.main === slug ? " is-main" : "") +
        (live && D.backup === slug ? " is-backup" : "");
      put(els[i].querySelector(".t-slot-top"), slotTop(i, res));
      put(els[i].querySelector(".t-slot-bottom"), slotBottom(i, res));
    }
    put(R.draft.querySelector(".t-lock"), lockHTML(res));
    return res;
  }

  function buildEditor() {
    R.draft.innerHTML =
      '<p class="muted t-small">输入最多 5 名候选（中文或拼音，如 zgl），在其中指定 1 名登场、1 名备用，然后锁定。候选会自动保存。</p>' +
      '<div class="draft t-editor" style="--cols:' + SLOTS + '">' + D.slots.map(function (text, i) {
        return '<article class="draft-card t-slot" data-i="' + i + '"><div class="t-slot-top"></div>' +
          '<input class="gen-input" list="gen-list" placeholder="武将名 / 拼音" value="' + esc(text) +
          '" aria-label="第 ' + (i + 1) + ' 个候选" autocomplete="off"><div class="t-slot-bottom"></div></article>';
      }).join("") + "</div>" +
      '<div class="t-lock"></div>';
    R.draft.hidden = false;
    paintDraft();
  }

  function lockedHTML() {
    var you = S.you, list = (you.candidates || []).slice();
    var rank = function (slug) { return slug === you.main ? 0 : slug === you.backup ? 1 : 2; };
    list.sort(function (a, b) { return rank(a) - rank(b); });
    return '<p class="muted t-small">你的选择已锁定，只有你看得到。进入对局后登场武将公开，备用武将由你决定何时上场。</p>' +
      '<div class="draft t-editor" style="--cols:' + Math.max(2, list.length) + '">' + list.map(function (slug) {
        var c = bySlug[slug], r = rank(slug);
        var tag = '<span class="tag' + (r === 2 ? " tag-derived" : "") + '">' + ["登场", "备用", "落选"][r] + "</span>";
        return '<article class="draft-card t-slot' + (r === 0 ? " is-main" : r === 1 ? " is-backup" : " is-out") + '">' +
          '<div class="draft-head">' + tag + (c ? cardHead(c) : esc(slug)) + "</div>" +
          (c ? cardPic(c) + cardSkills(c) : "") + "</article>";
      }).join("") + "</div>";
  }

  function drawDraft() {
    var you = me();
    if (!S || S.phase !== "draft" || !you.seat) {
      draftKey = ""; R.draft._html = null; R.draft.innerHTML = ""; R.draft.hidden = true;
      return;
    }
    if (cardsState !== 1) {
      draftKey = "";
      put(R.draft, '<p class="muted t-plain">' + (cardsState ? "武将数据加载失败，请刷新页面。" : "正在加载武将数据…") + "</p>");
      return;
    }
    if (you.locked) {
      draftKey = "locked";
      put(R.draft, lockedHTML());
      return;
    }
    var key = code + ":" + S.round;
    if (draftKey !== key || !D) {
      draftKey = key;
      D = draftModel();
      R.draft._html = null;
      buildEditor();
    }
    // Local and server copies disagree. With unsent typing here the server is behind (a
    // send lost with the connection): send again. Otherwise the list was changed from
    // another tab of the same player, and that one wins -- two tabs must not fight.
    var mineNow = JSON.stringify(resolveSlots(D.slots, find).list);
    if (mineNow === JSON.stringify(you.candidates || [])) D.dirty = false;
    else if (D.dirty) scheduleSync(600);
    else {
      D.slots = (you.candidates || []).map(cardName);
      while (D.slots.length < SLOTS) D.slots.push("");
      D.slots.length = SLOTS;
      buildEditor();
      saveDraft();
    }
  }

  function scheduleSync(ms) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(sync, ms);
  }

  function sync() {
    clearTimeout(syncTimer);
    if (!S || S.phase !== "draft" || !D || me().locked || cardsState !== 1) return;
    if (!ws || ws.readyState !== 1 || conn !== "open") return;
    var list = resolveSlots(D.slots, find).list, payload = JSON.stringify(list);
    if (!D.dirty || payload === JSON.stringify(S.you.candidates || [])) return;
    if (D.sent === payload && D.sentGen === wsGen) return;      // already said so on this connection
    D.sent = payload;
    D.sentGen = wsGen;
    ws.send(JSON.stringify({ t: "candidates", list: list }));
  }

  function lockNow() {
    sync();
    return send({ t: "lock", main: D.main, backup: D.backup });
  }

  // ---------------------------------------------------------------- clock
  function tick() {
    if (!S || S.phase !== "draft") return;
    var el = $("#t-clock");
    var left = remaining(S.deadline, offset, Date.now());
    if (el && left != null) {
      el.textContent = left > 0 ? "剩余 " + clock(left) : "时间到，等待结算…";
      el.classList.toggle("soon", left <= 60000);
    }
    // The protocol carries the two marks only inside `lock`, so the server cannot know
    // them at the deadline. If both are set and time is about to run out, lock for the
    // player rather than let the server draw at random.
    if (left != null && left <= 2000 && D && !D.auto && !me().locked && draftKey === code + ":" + S.round &&
      D.main && D.backup && conn === "open" && ws && ws.readyState === 1) {
      D.auto = true;
      closeModal();
      if (lockNow()) toast("时间到，已按你标记的登场和备用锁定", "good");
    }
  }

  // ---------------------------------------------------------------- render
  function render() {
    paintConn();
    paintBgm();
    var view = viewOf(code, conn === "missing", S);
    document.body.dataset.view = view;
    var room = view !== "home" && view !== "missing" && view !== "connecting";

    if (view === "home") put(R.home, homeHTML(location.hash.length > 1 ? "房间码应为 4 位字母或数字。" : ""));
    else if (view === "missing") {
      put(R.home, '<section class="filters t-home"><p class="t-banner bad"><b>牌局不存在或已过期</b>房间码 ' + esc(code) +
        " 找不到，房间在 24 小时没人操作后会被删除。</p>" +
        '<div class="t-home-row"><button type="button" class="t-btn primary" data-act="exit">返回</button></div></section>');
    } else if (view === "connecting") {
      put(R.home, '<section class="filters t-home"><p class="t-plain">正在连接牌局 <b>' + esc(code) + "</b>…</p>" +
        '<div class="t-home-row"><button type="button" class="chip" data-act="exit">换房间</button></div></section>');
    } else put(R.home, "");

    if (!room) {
      put(R.bar, ""); put(R.banner, ""); put(R.main, ""); put(R.seats, ""); put(R.log, ""); put(R.host, "");
      drawDraft();
      return;
    }

    // a choice or a question left over from an earlier phase or round must not be sent
    var stamp = S.phase + ":" + S.round + ":" + (S.lastVerdict || "");
    if (ui.stamp !== stamp || (ui.sent && !S.you.role)) { ui.stamp = stamp; ui.role = ""; voice.pick = ""; }
    ui.sent = !!S.you.role;
    if (modal && modal.phase !== S.phase) closeModal();
    // a typed draft belongs to one draft phase; a reset may reuse the round number
    if (S.phase !== "draft") { D = null; lsDel(draftStoreKey()); }
    // lines belong to one game: gone once the table goes back to identity or the lobby
    if (S.phase !== "play" && S.phase !== "ended") { bubbles = {}; said = []; }
    if (S.phase !== "play") stopAudio();
    else if (S.you.seat) loadLines();

    put(R.bar, barHTML());
    put(R.banner, bannerHTML());
    put(R.main, mainHTML());
    drawDraft();
    put(R.seats, seatsHTML());
    paintBubbles();
    put(R.log, logHTML());
    put(R.host, hostHTML());
    tick();
  }

  // ================================================================ actions
  function askSit(seat, title) {
    openModal({
      title: title,
      text: "昵称 1–12 个字，同桌都能看到。",
      ok: "确定",
      input: { value: lsGet("sgs-table-name") || (me().seat ? S.seats[me().seat - 1].name : "") || "",
        placeholder: "昵称", max: 12, check: validName, error: "昵称要 1–12 个字" },
      onOk: function (name) {
        lsSet("sgs-table-name", name);
        send({ t: "sit", seat: seat, name: name });
      }
    });
  }

  function confirmSend(title, text, ok, msg, danger) {
    openModal({ title: title, text: text, ok: ok, danger: danger, onOk: function () { send(msg); } });
  }

  // 「阵亡」 on the player's own seat. The server decides what follows (backup on, or out);
  // the dialog says which it will be and asks only for the killer.
  function askDie() {
    var you = me(), s = you.seat ? S.seats[you.seat - 1] : null;
    if (!s || S.phase !== "play" || s.out) return;
    var cur = standing(s, S.phase), plan = deathPlan(s, you.role, S.quota);
    var what = plan.deploy
      ? "备用武将「" + cardName(s.backup) + "」将自动上场" +
        (plan.left !== null ? "（本方还剩 " + plan.left + " 个名额，用掉 1 个）" : "") + "。"
      : (plan.why === "none" ? "没有备用武将" : plan.why === "used" ? "备用武将已经用过" : "本方换将名额已用完") + "，你将出局。";
    var opt = function (value, label) {
      return '<label class="t-opt"><input type="radio" name="t-killer" value="' + value + '"><span>' + esc(label) + "</span></label>";
    };
    var who = S.seats.filter(function (x) { return x.seat !== s.seat && x.name != null && !x.out; })
      .map(function (x) { return opt(x.seat, seatLabel(x.seat)); }).join("");
    openModal({
      title: cur.kind === "card" ? "「" + cardName(cur.slug) + "」阵亡？" : "阵亡？",
      text: what,
      html: '<fieldset class="t-die-who"><legend>谁击杀了你？</legend>' + opt("", "无人击杀") + who + "</fieldset>" +
        '<p class="t-die-warn">阵亡会亮出你的身份；有击杀者时对方的身份也会亮出。确认后你自己不能撤销，只有房主可以。</p>',
      ok: "确认阵亡", danger: true,
      readError: "请选击杀者，没有就选「无人击杀」。",
      read: function (box) {
        var r = box.querySelector('input[name="t-killer"]:checked');
        return r ? { killer: r.value ? +r.value : null } : null;
      },
      onOk: function (val) {
        if (!ws || ws.readyState !== 1 || conn !== "open") { toast("还没连上服务器，稍后再试", "bad"); return; }
        speak(true);                                   // the death line, if this general has one
        send({ t: "die", killer: val.killer });
      }
    });
  }

  function createRoom(btn) {
    btn.disabled = true;
    fetch(API + "/rooms", { method: "POST" })
      .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .then(function (d) {
        var c = normCode(d && d.code);
        if (!c) throw new Error("bad code");
        location.hash = c;
      })
      .catch(function () { btn.disabled = false; toast("创建失败，连不上服务器", "bad"); });
  }

  function shareLink() { return location.origin + location.pathname + location.search + "#" + code; }

  function onAct(b) {
    var act = b.dataset.act, you = me(), seat = +b.dataset.seat;
    if (act === "create") return createRoom(b);
    if (act === "exit") {
      history.pushState(null, "", location.pathname + location.search);
      return setRoom("");
    }
    if (act === "share") return copy(shareLink(), b, "链接已复制");
    if (!S) return;
    if (act === "sit") return askSit(seat, (you.seat ? "换到 " : "入座 ") + seat + " 号位");
    if (act === "rename") return askSit(you.seat, "改昵称");
    if (act === "leave") return send({ t: "leave" });
    if (act === "kick") {
      return confirmSend("请离 " + seatLabel(seat) + "？", "这个座位会被清空，对方可以重新入座。", "请离",
        { t: "kick", seat: seat }, true);
    }
    if (act === "min") {
      var m = Math.min(30, Math.max(1, S.draftMinutes + (+b.dataset.d)));
      return m === S.draftMinutes ? null : send({ t: "config", draftMinutes: m });
    }
    if (act === "size") {
      var size = Math.min(8, Math.max(2, S.size + (+b.dataset.d)));
      // shrinking below an occupied seat is refused by the server, whose message names the seats
      return size === S.size ? null : send({ t: "config", size: size });
    }
    if (act === "start") {
      return confirmSend("开始报身份？", S.size + " 人已就座。开始后不能再换座位和改人数，请先发好实体身份牌。", "开始", { t: "start" });
    }
    if (act === "role") { ui.role = b.dataset.role; return render(); }
    if (act === "identity") {
      if (!ui.role) return;
      return confirmSend("提交身份「" + ROLE_NAME[ui.role] + "」？", "提交后不能更改，请对照身份牌确认。", "提交",
        { t: "identity", role: ui.role });
    }
    if (act === "lock") {
      if (!D || !D.main || !D.backup) return;
      return openModal({
        title: "锁定选将？",
        text: "登场：" + cardName(D.main) + "；备用：" + cardName(D.backup) + "。锁定后不能更改。",
        ok: "锁定", onOk: lockNow
      });
    }
    if (act === "deploy") {
      return confirmSend("备用武将上场？", "「" + cardName(you.backup || "") + "」会向所有人公开，不能撤回。", "上场", { t: "deploy" });
    }
    if (act === "rotate-random") {
      return confirmSend("随机一号位？", "由服务器在有人的座位里随机抽一个作为 1 号位，全桌座次一起平移，相邻关系和顺时针顺序不变。",
        "随机", { t: "rotate", first: null });
    }
    if (act === "rotate-pick") {
      return openModal({
        title: "指定一号位",
        text: "选中的座位变成 1 号位，全桌座次一起平移，相邻关系和顺时针顺序不变。",
        html: '<fieldset class="t-die-who"><legend>谁坐 1 号位？</legend>' +
          S.seats.filter(function (x) { return x.seat !== 1 && x.name != null; }).map(function (x) {
            return '<label class="t-opt"><input type="radio" name="t-first" value="' + x.seat + '"><span>' +
              esc(seatLabel(x.seat)) + "</span></label>";
          }).join("") + "</fieldset>",
        ok: "平移", readError: "请选一个座位。",
        read: function (box) {
          var r = box.querySelector('input[name="t-first"]:checked');
          return r ? +r.value : null;
        },
        onOk: function (first) { send({ t: "rotate", first: first }); }
      });
    }
    if (act === "die") return askDie();
    if (act === "revive") {
      var dead = S.seats[seat - 1];
      if (!dead) return;
      return confirmSend("撤销 " + seatLabel(seat) + " 的阵亡？",
        (dead.out ? "这个座位恢复为未出局。" : "登场武将复活，备用武将退回未上场" + (S.quota ? "，本方换将名额加回 1 个。" : "。")) +
        "已经亮出的身份不会收回。", "撤销", { t: "revive", seat: seat }, true);
    }
    if (act === "say") return sayLine(b);
    if (act === "voice-who") { voice.pick = b.dataset.who === "main" ? "main" : "backup"; return render(); }
    if (act === "mute") {
      if (muted()) lsDel("sgs-table-mute");
      else { lsSet("sgs-table-mute", "1"); stopAudio(); }
      return render();
    }
    if (act === "end") {
      return confirmSend("结束并揭晓？", "所有人的身份和备用武将会向全桌公开，不能撤回。", "结束并揭晓", { t: "end" }, true);
    }
    if (act === "again") {
      return confirmSend("再来一局？", "保留座位和昵称，清空身份和选将，回到报身份。", "再来一局", { t: "again" });
    }
    if (act === "reset") {
      return confirmSend("重置回大厅？", "保留座位，清空所有身份和选将，当前这局作废。", "重置", { t: "reset" }, true);
    }
  }

  function wire() {
    R.app.addEventListener("click", function (e) {
      var b = e.target.closest("[data-act]");
      if (b && !b.disabled) { onAct(b); return; }
      var p = e.target.closest("[data-pick]");
      if (p && D && draftKey !== "locked") {
        var slug = resolveSlots(D.slots, find).slugs[+p.dataset.i], which = p.dataset.pick, other = which === "main" ? "backup" : "main";
        if (!slug) return;
        if (D[which] === slug) D[which] = "";
        else { D[which] = slug; if (D[other] === slug) D[other] = ""; }
        paintDraft();
        saveDraft();
      }
    });
    R.app.addEventListener("input", function (e) {
      var card = e.target.closest(".t-slot");
      if (card && D && e.target.classList.contains("gen-input")) {
        D.slots[+card.dataset.i] = e.target.value;
        var res = paintDraft();
        saveDraft();
        D.dirty = JSON.stringify(res.list) !== JSON.stringify(S.you.candidates || []);
        if (D.dirty) scheduleSync(400);
      } else if (e.target.id === "t-code") {
        e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
      }
    });
    R.app.addEventListener("submit", function (e) {
      if (e.target.id !== "t-join") return;
      e.preventDefault();
      var c = normCode($("#t-code").value);
      if (!c) { toast("房间码是 4 位字母或数字", "bad"); return; }
      location.hash = c;
    });
    $("#t-conn").addEventListener("click", function (e) {
      if (e.target.id === "t-retry") { attempts = 0; connect(); }
    });
    window.addEventListener("hashchange", function () {
      var next = normCode(location.hash);
      if (next !== code) setRoom(next); else render();
    });
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    window.addEventListener("pageshow", wake);
  }

  // ================================================================ boot
  document.addEventListener("DOMContentLoaded", function () {
    API = pickApi(location.search, document.body.dataset.api);
    R.app = $("#t-app");
    R.app.innerHTML = "";
    ["home", "bar", "banner", "main", "draft", "seats", "log", "host"].forEach(function (name) {
      var el = document.createElement("div");
      el.className = "t-region t-r-" + name;
      el.hidden = true;
      R.app.appendChild(el);
      R[name] = el;
    });
    wireModal();
    wire();
    buildBgm();
    setRoom(normCode(location.hash));
    setInterval(tick, 500);

    fetch("../data/generals.json?v=" + (document.body.dataset.build || ""))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        cards = d.cards.filter(function (c) { return c.kind === "general"; });
        cards.forEach(function (c) { bySlug[c.slug] = c; });
        var list = document.createElement("datalist");
        list.id = "gen-list";
        list.innerHTML = cards.map(function (c) {
          return '<option value="' + esc(c.name) + '">' + esc(c.title) + "</option>";
        }).join("");
        document.body.appendChild(list);
        cardsState = 1;
        render();
      })
      .catch(function () { cardsState = -1; render(); });
  });
})();
