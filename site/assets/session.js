// 牌局记录: each seat holds just an identity and a general's card image.
// State lives in localStorage and can be encoded into the URL hash to share a board.
(function () {
  "use strict";

  var IDENTITIES = [
    { id: "zhu", name: "主公" }, { id: "zhong", name: "忠臣" },
    { id: "nei", name: "内奸" }, { id: "fan", name: "反贼" }, { id: "", name: "未知" }
  ];
  var COUNTS = [2, 3, 4, 5, 6, 7, 8, 9, 10];
  var KEY = "sgs-session";

  var cards = [];                 // from data/generals.json
  var bySlug = {};
  var state = { n: 8, seats: [] };
  var saveTimer = null;

  function $(s) { return document.querySelector(s); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function blankSeat() { return { id: "", g: "" }; }

  function fit() {
    while (state.seats.length < state.n) state.seats.push(blankSeat());
    state.seats.length = state.n;
  }

  // Two rows whenever it fits: 8 seats -> 4 x 2, 10 -> 5 x 2, 5 -> 3 + 2.
  function columns() { return Math.max(2, Math.ceil(state.n / 2)); }

  // ---------------------------------------------------------------- storage
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* private mode */ }
    $("#saved").textContent = "已保存 " + new Date().toTimeString().slice(0, 8);
  }
  function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(save, 400); }

  function load() {
    var raw = null;
    if (location.hash.length > 1) {
      try { raw = JSON.parse(decodeURIComponent(location.hash.slice(1))); } catch (e) { raw = null; }
    }
    if (!raw) {
      try { raw = JSON.parse(localStorage.getItem(KEY) || "null"); } catch (e) { raw = null; }
    }
    if (raw && raw.seats) {
      state.n = COUNTS.indexOf(raw.n) > -1 ? raw.n : Math.min(10, Math.max(2, raw.n || 8));
      state.seats = raw.seats.map(function (s) { return { id: s.id || "", g: s.g || "" }; });
    }
    fit();
  }

  // ---------------------------------------------------------------- lookup
  function findCard(text) {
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

  // ---------------------------------------------------------------- render
  function seatHTML(s, i) {
    var c = findCard(s.g);
    var pic = c && c.img
      ? '<a class="seat-pic" href="../generals/' + encodeURIComponent(c.slug) + '/" title="' +
        esc(c.name + (c.title ? "「" + c.title + "」" : "")) + '"><img src="../img/thumb/' +
        encodeURIComponent(c.slug) + '.webp" alt="' + esc(c.name) + '" decoding="async"></a>'
      : '<div class="seat-pic empty">' + (s.g ? esc(s.g) : "未选武将") + "</div>";
    return '<article class="seat' + (s.id ? " id-" + s.id : "") + '" data-i="' + i + '">' +
      '<header class="seat-head"><span class="seat-no">' + (i + 1) + "</span>" +
        '<select class="select seat-id" aria-label="身份">' +
          IDENTITIES.map(function (x) {
            return '<option value="' + x.id + '"' + (x.id === s.id ? " selected" : "") + ">" + x.name + "</option>";
          }).join("") +
        "</select></header>" +
      pic +
      '<input class="gen-input" list="gen-list" placeholder="武将" value="' + esc(s.g) + '" aria-label="武将">' +
      "</article>";
  }

  function render() {
    $("#seat-count").innerHTML = COUNTS.map(function (n) {
      return '<button type="button" class="chip" data-n="' + n + '" aria-pressed="' + (n === state.n) + '">' + n + "</button>";
    }).join("");
    var seats = $("#seats");
    seats.style.setProperty("--cols", columns());
    seats.innerHTML = state.seats.map(seatHTML).join("");
  }

  // Only the picture is swapped, so typing never loses focus.
  function redrawSeat(el, s) {
    var tmp = document.createElement("div");
    tmp.innerHTML = seatHTML(s, +el.dataset.i);
    var next = tmp.firstChild;
    el.className = next.className;
    el.replaceChild(next.querySelector(".seat-pic"), el.querySelector(".seat-pic"));
  }

  // ---------------------------------------------------------------- actions
  function seatOf(e) {
    var el = e.target.closest(".seat");
    return el ? { s: state.seats[+el.dataset.i], el: el } : null;
  }

  function wire() {
    $("#seat-count").addEventListener("click", function (e) {
      var b = e.target.closest("[data-n]");
      if (!b) return;
      state.n = +b.dataset.n; fit(); render(); scheduleSave();
    });

    var seats = $("#seats");
    seats.addEventListener("input", function (e) {
      var x = seatOf(e);
      if (!x || !e.target.classList.contains("gen-input")) return;
      x.s.g = e.target.value;
      redrawSeat(x.el, x.s);
      scheduleSave();
    });
    seats.addEventListener("change", function (e) {
      var x = seatOf(e);
      if (!x || !e.target.classList.contains("seat-id")) return;
      x.s.id = e.target.value;
      x.el.className = "seat" + (x.s.id ? " id-" + x.s.id : "");
      scheduleSave();
    });

    $("#share").addEventListener("click", function () {
      var hash = "#" + encodeURIComponent(JSON.stringify(state));
      copy(location.origin + location.pathname + hash, this, "链接已复制");
      history.replaceState(null, "", hash);
    });
    $("#copy-text").addEventListener("click", function () { copy(asText(), this, "已复制"); });
    $("#clear").addEventListener("click", function () {
      if (!confirm("清空所有座位？")) return;
      state.seats = []; fit(); render();
      history.replaceState(null, "", location.pathname);
      save();
    });
  }

  function asText() {
    var lines = ["三国杀牌局（" + state.n + "人）"];
    state.seats.forEach(function (s, i) {
      var c = findCard(s.g);
      var id = (IDENTITIES.filter(function (x) { return x.id === s.id; })[0] || {}).name || "未知";
      lines.push((i + 1) + "号 " + id + "　" + (c ? c.name + (c.title ? "「" + c.title + "」" : "") : (s.g || "—")));
    });
    return lines.join("\n");
  }

  function copy(text, btn, done) {
    var label = btn.textContent;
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

  // ---------------------------------------------------------------- voice
  // Speech recognition returns characters, not pinyin, and it mishears every name it was
  // never trained on (甄姬 -> 真机, 岑昏 -> 陈魂, 文鸳 -> 文渊). So nothing is matched on
  // the characters: the transcript becomes a run of pinyin syllables and is aligned
  // against each card's syllables with a small phonetic edit distance. The alignment is
  // free to skip syllables before and after the name, so words around it are harmless,
  // and the distance forgives the mix-ups recognizers actually make -- z/zh, c/ch, s/sh,
  // -n/-ng, an/ian. Every alternative the recognizer offers is scored, not just its first
  // guess, and whatever came close is offered as a chip to tap.
  var ACCEPT = 0.70;    // 1 = perfect; 0.70 still accepts one wrong syllable out of three
  var SHOW = 0.50;      // weaker than this is not worth offering as a guess

  var HANZI = {};       // char -> "reading reading", built from data/hanzi.json
  var PENALTY = [0, 0.12, 0.3];   // by how common that reading of the character is
  var dictState = 0;    // 0 idle, 1 loading, 2 ready, -1 failed
  var queued = [];      // results heard before the table arrived

  var INITIALS = ["zh", "ch", "sh", "b", "p", "m", "f", "d", "t", "n", "l", "g", "k",
    "h", "j", "q", "x", "r", "z", "c", "s", "y", "w"];
  var DIGITS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  var NUM_SYL = { yi: 1, er: 2, liang: 2, san: 3, si: 4, wu: 5, liu: 6, qi: 7, ba: 8, jiu: 9, shi: 10 };
  var SEAT_SYL = ["hao", "wei"];
  var ID_WORDS = [
    { id: "zhu", syl: ["zhu", "gong"] }, { id: "zhong", syl: ["zhong", "chen"] },
    { id: "nei", syl: ["nei", "jian"] }, { id: "nei", syl: ["nei", "gui"] },
    { id: "fan", syl: ["fan", "zei"] }, { id: "fan", syl: ["fan", "bao"] }
  ];
  var SEAT_RE = /(?:第)?([0-9]+|[一二两三四五六七八九十]+)\s*[号位]/;
  var SEAT_RE_G = new RegExp(SEAT_RE.source, "g");

  // ---- phonetics
  var partCache = {}, costCache = {};

  // Initial and final, already folded: retroflex to flat, -ng to -n, ü to u. Exact
  // equality is tested before this, so the folded form only decides how close a miss is.
  function parts(s) {
    if (partCache[s]) return partCache[s];
    var ini = "";
    for (var i = 0; i < INITIALS.length; i++) {
      if (s.indexOf(INITIALS[i]) === 0) { ini = INITIALS[i]; break; }
    }
    var fin = s.slice(ini.length).replace(/ng$/, "n").replace(/v/g, "u");
    if (ini.length === 2) ini = ini.charAt(0);
    return (partCache[s] = [ini, fin]);
  }

  function near(a, b) {                     // finals one edit apart: an/ian, uo/o, ie/ue
    if (a === b) return true;
    if (a.length < b.length) { var t = a; a = b; b = t; }
    if (a.length - b.length > 1) return false;
    if (a.length === b.length) {
      var d = 0;
      for (var i = 0; i < a.length; i++) if (a.charAt(i) !== b.charAt(i)) d++;
      return d === 1;
    }
    for (var k = 0; k < a.length; k++) {
      if (b === a.slice(0, k) + a.slice(k + 1)) return true;
    }
    return false;
  }

  function cost(a, b) {
    if (a === b) return 0;
    var key = a + "~" + b;
    if (costCache[key] != null) return costCache[key];
    var pa = parts(a), pb = parts(b), v;
    if (pa[0] === pb[0] && pa[1] === pb[1]) v = 0.15;          // 真 / 珍 once folded
    else if (pa[0] === pb[0]) v = near(pa[1], pb[1]) ? 0.45 : 0.75;
    else if (pa[1] === pb[1]) v = 0.55;
    else v = near(pa[1], pb[1]) ? 0.85 : 1;
    return (costCache[key] = v);
  }

  // Cheapest way to read this character as the syllable wanted, counting how unusual
  // that reading is: 角 can be read "lu", but not nearly as readily as "jiao".
  function slotCost(opts, want) {
    var best = 9;
    for (var k = 0; k < opts.length; k++) {
      var c = cost(opts[k], want) + (PENALTY[k] == null ? 0.4 : PENALTY[k]);
      if (c < best) best = c;
    }
    return best;
  }

  // One slot per Chinese character, holding every reading that character has, the usual
  // one first; anything else (digits, latin, punctuation) is left to the seat parsing.
  function syllables(text) {
    var slots = [], at = [];
    for (var i = 0; i < text.length; i++) {
      var r = HANZI[text.charAt(i)];
      if (r) { slots.push(r.split(" ")); at.push(i); }
    }
    return { s: slots, at: at };
  }

  // Approximate substring alignment: row 0 is all zeros so the name may start anywhere
  // in the transcript, and the answer is the best cell of the last row so it may end
  // anywhere too. Inside the name a syllable may be missing or extra, at cost 1.
  function align(pat, slots) {
    var m = pat.length, n = slots.length;
    if (!m || !n) return 99;
    var prev = [], cur = [], i, j;
    for (j = 0; j <= n; j++) prev[j] = 0;
    for (i = 1; i <= m; i++) {
      cur[0] = i;
      for (j = 1; j <= n; j++) {
        var v = prev[j - 1] + slotCost(slots[j - 1], pat[i - 1]);
        if (prev[j] + 1 < v) v = prev[j] + 1;
        if (cur[j - 1] + 1 < v) v = cur[j - 1] + 1;
        cur[j] = v;
      }
      var swap = prev; prev = cur; cur = swap;
    }
    var min = prev[0];
    for (j = 1; j <= n; j++) if (prev[j] < min) min = prev[j];
    return min;
  }

  // 号, 主公 and the numbers are everyday words: the recognizer writes them with the
  // character's usual reading, so only that one counts. Allowing the rare readings here
  // turns 董承 into 忠臣 (董 can be read zhong) and eats the name.
  function closeTo(opts, target, max) { return cost(opts[0], target) <= max; }
  function numOf(opts) { return NUM_SYL[opts[0]] || 0; }

  // ---- matching
  function rank(text, wantLord) {
    var syl = syllables(text).s;
    if (syl.length < 2) return [];
    var out = [];
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i], best = 0, len = 0, variants = (c.sy || "").split("|"), v, pat, s;
      for (v = 0; v < variants.length; v++) {
        pat = variants[v].split(" ");
        if (pat.length < 2) continue;
        // the full display name counts for a shade more than the bare one, so saying
        // 「谋刘备」 beats the other three 刘备 whose bare name matches just as well
        s = (1 - align(pat, syl) / pat.length) * (v ? 0.97 : 1);
        if (s > best) { best = s; len = pat.length; }
      }
      pat = (c.ty || "").split(" ");        // a 称号 may be said instead of the name
      if (pat.length >= 3) {
        s = (1 - align(pat, syl) / pat.length) * 0.9;
        if (s > best) { best = s; len = pat.length; }
      }
      if (best < SHOW) continue;
      // on a tie the longer name is the better evidence: 「关兴&张苞」 matches 张苞 just
      // as exactly, but it accounts for every syllable that was said
      out.push({ card: c, len: len, ignored: Math.max(0, syl.length - len),
        score: best + len * 0.002 + (wantLord && c.lord ? 0.02 : 0) - c.name.length * 0.001 });
    }
    out.sort(function (a, b) { return b.score - a.score; });
    return out.slice(0, 4);
  }

  // Good enough to fill in by itself. The bar rises with the number of syllables the
  // match had to step over: two syllables out of a whole sentence of chatter is how
  // 「我们开始打牌吧」 turns into 史阿, so the more that was ignored the closer the
  // remainder has to be. A name said on its own is also taken on a weaker score when
  // nothing else sounds remotely like it.
  function bar(cand) { return Math.min(0.95, ACCEPT + 0.05 * Math.max(0, cand.ignored - 1)); }

  function confident(cands) {
    var top = cands[0];
    if (!top) return null;
    if (top.score >= bar(top)) return top.card;
    if (top.ignored <= 1 && top.score >= 0.60 && (!cands[1] || top.score - cands[1].score >= 0.12)) {
      return top.card;
    }
    return null;
  }

  function worthShowing(cand) { return cand.score >= Math.max(SHOW, bar(cand) - 0.15); }

  function seatNumber(text) {
    var m = text.match(SEAT_RE);
    if (!m) return 0;
    var t = m[1];
    if (/^[0-9]+$/.test(t)) return +t;
    if (t === "十") return 10;
    if (t.length === 2 && t.charAt(0) === "十") return 10 + (DIGITS[t.charAt(1)] || 0);
    return DIGITS[t] || 0;
  }

  // 「三号」 can come back as 三毫 or 散号, so the characters are only the first try: the
  // fallback looks for a number syllable followed by something that sounds like 号.
  function seatBySound(syl) {
    for (var i = 0; i + 1 < syl.s.length; i++) {
      var n = numOf(syl.s[i]);
      if (!n) continue;
      for (var k = 0; k < SEAT_SYL.length; k++) {
        if (closeTo(syl.s[i + 1], SEAT_SYL[k], 0.3)) {
          return { seat: n, from: syl.at[i], to: syl.at[i + 1] };
        }
      }
    }
    return null;
  }

  function idBySound(syl) {
    for (var i = 0; i + 1 < syl.s.length; i++) {
      for (var w = 0; w < ID_WORDS.length; w++) {
        var pair = ID_WORDS[w].syl;
        if (cost(syl.s[i][0], pair[0]) + cost(syl.s[i + 1][0], pair[1]) <= 0.35) {
          return { id: ID_WORDS[w].id, from: syl.at[i], to: syl.at[i + 1] };
        }
      }
    }
    return null;
  }

  function cut(text, from, to) { return text.slice(0, from) + text.slice(to + 1); }

  // "一号主公曹操 三号反贼张辽" -> one part per seat mention, split on either a written
  // 「N号」 or on anything that merely sounds like one.
  function split(text) {
    var clean = text.replace(/[\s,，。、；;！!?？]/g, "");
    var marks = [], m, i;
    SEAT_RE_G.lastIndex = 0;
    while ((m = SEAT_RE_G.exec(clean))) marks.push(m.index);
    var heard = seatBySound(syllables(clean));
    if (heard) {
      var fresh = true;
      for (i = 0; i < marks.length; i++) if (Math.abs(marks[i] - heard.from) < 3) fresh = false;
      if (fresh) marks.push(heard.from);
    }
    marks.sort(function (x, y) { return x - y; });
    if (!marks.length || marks[0] > 0) marks.unshift(0);
    return marks.map(function (at, k) {
      return clean.slice(at, k + 1 < marks.length ? marks[k + 1] : clean.length);
    }).filter(Boolean);
  }

  function parsePart(part) {
    var rest = part, seat = seatNumber(rest), heard;
    if (seat) rest = rest.replace(SEAT_RE, "");
    else {
      heard = seatBySound(syllables(rest));
      if (heard) { seat = heard.seat; rest = cut(rest, heard.from, heard.to); }
    }
    var id = "", found = idBySound(syllables(rest));
    if (found) { id = found.id; rest = cut(rest, found.from, found.to); }
    // 「三号选的是张辽」: drop the lead-in, but never so much that the name goes with it
    // -- 乐綝 can come back as 了儭, whose first character is one of these
    var lean = rest.replace(/^(是|选|用|的|玩|拿|到|了)+/, "");
    if (syllables(lean).s.length >= 2) rest = lean;
    // a bare leading number is a seat only if a name is still left after taking it away
    if (!seat) {
      var lead = rest.match(/^(?:第)?([0-9]+|[一二两三四五六七八九十]+)/);
      if (lead && rest.length - lead[0].length >= 2) {
        var n = /^[0-9]+$/.test(lead[1]) ? +lead[1] : (DIGITS[lead[1]] || 0);
        var tail = rest.slice(lead[0].length);
        if (n && n <= state.n && rank(tail, id === "zhu").length) { seat = n; rest = tail; }
      }
    }
    return { seat: seat, id: id, cands: rank(rest, id === "zhu"), raw: part };
  }

  function parse(text) {
    return split(text).map(parsePart).filter(function (c) {
      return c.seat || c.id || c.cands.length;
    });
  }

  // Score every reading of the sentence the recognizer offers and keep the best.
  function bestOf(result) {
    var best = null;
    for (var k = 0; k < result.length && k < 5; k++) {
      var text = result[k].transcript, cmds = parse(text), sc = -k * 0.01;
      for (var i = 0; i < cmds.length; i++) {
        sc += (cmds[i].cands.length ? cmds[i].cands[0].score : 0) +
          (cmds[i].seat ? 0.05 : 0) + (cmds[i].id ? 0.03 : 0);
      }
      if (!best || sc > best.sc) best = { sc: sc, cmds: cmds, text: text };
    }
    return best;
  }

  // ---- applying
  var lastSeat = { i: -1, at: 0 };
  function remembered() {
    var fresh = Date.now() - lastSeat.at < 25000;
    return fresh && lastSeat.i > -1 && lastSeat.i < state.n ? lastSeat.i : -1;
  }

  function paint(i, s) {
    var el = document.querySelector('.seat[data-i="' + i + '"]');
    if (!el) return;
    el.className = "seat" + (s.id ? " id-" + s.id : "");
    redrawSeat(el, s);
    el.querySelector(".gen-input").value = s.g;
    el.querySelector(".seat-id").value = s.id;
    el.classList.add("flash");
    setTimeout(function () { el.classList.remove("flash"); }, 900);
  }

  function setSeat(i, id, card) {
    var s = state.seats[i];
    if (id) s.id = id;
    if (card) s.g = card.name;
    paint(i, s);
    lastSeat = { i: i, at: Date.now() };
    scheduleSave();
    return (i + 1) + "号" +
      (id ? " " + (IDENTITIES.filter(function (x) { return x.id === id; })[0] || {}).name : "") +
      (card ? " " + card.name : "");
  }

  function seatFor(cmd, card) {
    if (cmd.seat) return cmd.seat >= 1 && cmd.seat <= state.n ? cmd.seat - 1 : -2;
    var back = remembered();
    // 「三号」, a pause, then 「张辽」: keep filling the seat just named, as long as it has
    // no general yet. Otherwise a bare name goes to the first seat still empty.
    if (back > -1 && (!card || !state.seats[back].g)) return back;
    if (!card) return -2;
    for (var k = 0; k < state.n; k++) if (!state.seats[k].g) return k;
    return -2;
  }

  function applyVoice(cmd) {
    var top = cmd.cands[0], card = confident(cmd.cands);
    if (!card && !cmd.id) {
      // 「七号」 on its own is still worth something: remember it so the name can follow
      if (cmd.seat >= 1 && cmd.seat <= state.n) {
        lastSeat = { i: cmd.seat - 1, at: Date.now() };
        return { cands: cmd.cands, seat: cmd.seat - 1, msg: cmd.seat + "号，接着说武将就行" };
      }
      return { cands: cmd.cands, msg: "没听懂「" + cmd.raw + "」" };
    }
    var i = seatFor(cmd, card);
    if (i === -2) {
      return { cands: [], msg: cmd.seat ? "座位 " + cmd.seat + " 不在 1–" + state.n + " 内" : "没听出是几号" };
    }
    // when the runner-up is nearly as good the pick is a coin flip, so keep offering it
    var close = !!(card && cmd.cands[1] && cmd.cands[1].score > top.score - 0.04);
    return { text: setSeat(i, cmd.id, card), seat: i, used: card, cands: close ? cmd.cands : [] };
  }

  // ---- status line and the guesses under it
  function chips(items) {
    var box = $("#mic-cands");
    box.innerHTML = items.map(function (x) {
      return '<button type="button" class="chip" data-seat="' + x.seat + '" data-slug="' +
        esc(x.card.slug) + '">' + (x.seat + 1) + "号改为 " + esc(x.card.name) + "</button>";
    }).join("");
    box.hidden = !items.length;
  }

  function handle(result, status) {
    var pick = bestOf(result), out = [], guesses = [], notes = [];
    (pick ? pick.cmds : []).forEach(function (cmd) {
      var r = applyVoice(cmd);
      if (r.text) out.push(r.text);
      if (r.msg) notes.push(r.msg);
      var seat = r.seat != null ? r.seat : (cmd.seat ? cmd.seat - 1 : remembered());
      // only guess when the sentence was aimed at a seat, or was little more than the
      // name itself; otherwise ordinary table talk sprouts chips every time
      var aimed = cmd.seat || (cmd.cands[0] && cmd.cands[0].ignored <= 1);
      if (aimed && seat > -1 && seat < state.n) {
        r.cands.forEach(function (c) {
          if (worthShowing(c) && c.card !== r.used && guesses.length < 4) {
            guesses.push({ card: c.card, seat: seat });
          }
        });
      }
    });
    chips(guesses);
    if (out.length) {
      status.textContent = "已填入：" + out.join("；") + (guesses.length ? "，不对就点下面" : "");
    } else if (notes.length) {
      status.textContent = notes.join("；") + (guesses.length ? "，是这些里的吗？" : "");
    } else {
      status.textContent = "没听懂「" + (pick ? pick.text : "") + "」，再说一次或直接打字";
    }
  }

  // ~90 KB of pinyin, fetched the first time the mic is used: the recognizer writes
  // characters that appear nowhere on a card, and those still need a reading.
  function loadDict(status) {
    if (dictState) return;
    dictState = 1;
    fetch("../data/hanzi.json?v=" + (document.body.dataset.build || ""))
      .then(function (r) { return r.json(); })
      .then(function (groups) {
        // shipped as pinyin -> characters, one group per how common the reading is;
        // inverted here, so the usual reading of a character ends up first
        var map = {};
        groups.forEach(function (g) {
          Object.keys(g).forEach(function (p) {
            var s = g[p];
            for (var i = 0; i < s.length; i++) {
              var ch = s.charAt(i);
              map[ch] = map[ch] ? map[ch] + " " + p : p;
            }
          });
        });
        HANZI = map;
        dictState = 2;
        var pending = queued;
        queued = [];
        pending.forEach(function (r) { handle(r, status); });
      })
      .catch(function () {
        dictState = -1;
        status.textContent = "语音词典加载失败，请刷新页面重试";
      });
  }

  function setupVoice() {
    var btn = $("#mic"), status = $("#mic-status");
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      btn.disabled = true;
      status.textContent = "这个浏览器不支持语音识别，请用 Chrome 或 Edge。";
      return;
    }
    var rec = new SR(), on = false;
    rec.lang = "zh-CN";
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 5;       // the first guess is often not the best one

    $("#mic-cands").addEventListener("click", function (e) {
      var b = e.target.closest("[data-slug]");
      if (!b) return;
      status.textContent = "已改为 " + setSeat(+b.dataset.seat, "", bySlug[b.dataset.slug]);
      chips([]);
    });

    rec.onresult = function (e) {
      var interim = "";
      for (var i = e.resultIndex; i < e.results.length; i++) {
        if (!e.results[i].isFinal) { interim += e.results[i][0].transcript; continue; }
        if (dictState === 2) handle(e.results[i], status);
        else if (dictState !== -1) {
          queued.push(e.results[i]);
          status.textContent = "正在加载语音词典…";
        }
      }
      if (interim) status.textContent = "听到：" + interim;
    };
    rec.onerror = function (e) {
      if (e.error === "no-speech" || e.error === "aborted") return;
      status.textContent = e.error === "not-allowed" ? "麦克风被拒绝，请在地址栏允许后重试" : "识别出错：" + e.error;
      stop();
    };
    rec.onend = function () { if (on) { try { rec.start(); } catch (err) { stop(); } } };

    function stop() {
      on = false; btn.setAttribute("aria-pressed", "false"); btn.textContent = "🎤 开始语音录入";
      try { rec.stop(); } catch (e) { /* already stopped */ }
    }
    btn.addEventListener("click", function () {
      if (on) { stop(); status.textContent = "已停止"; return; }
      on = true; btn.setAttribute("aria-pressed", "true"); btn.textContent = "■ 停止录入";
      status.textContent = "请说：三号 张辽（身份可以不说）";
      chips([]);
      loadDict(status);
      try { rec.start(); } catch (e) { /* already running */ }
    });
  }

  // ---------------------------------------------------------------- boot
  document.addEventListener("DOMContentLoaded", function () {
    load();
    render();
    wire();
    setupVoice();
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
        render();
      })
      .catch(function () { /* the board still works, just without name lookup */ });
  });
})();
