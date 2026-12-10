// General detail page: show each skill's voice lines (data/lines.json) under the skill text.
// Self-contained on purpose (own styles, own fetch): detail pages are prebuilt and may carry an
// older style.css, so nothing here depends on rules added to it later.
(function () {
  "use strict";
  var m = /\/generals\/([^\/]+)\/(?:index\.html)?$/.exec(location.pathname);
  var box = document.querySelector(".skills");
  if (!m || !box || !window.fetch) return;
  var slug = decodeURIComponent(m[1]);
  var esc = function (s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); };
  var css = ".vl{list-style:none;margin:6px 0 0;padding:0;font-size:.92em}" +
    ".vl li{display:flex;align-items:baseline;gap:8px;padding:3px 0;opacity:.9}" +
    ".vl li:before{content:'「';margin-right:-8px;opacity:.5}.vl .vl-t:after{content:'」';opacity:.5}" +
    ".vl button{flex:none;font:inherit;font-size:.85em;line-height:1.4;padding:0 8px;border:1px solid currentColor;border-radius:99px;background:none;color:inherit;opacity:.7;cursor:pointer}" +
    ".vl button:hover,.vl button[aria-pressed=true]{opacity:1}" +
    ".vl .vl-d{flex:none;font-size:.78em;padding:0 6px;border:1px dashed currentColor;border-radius:99px;opacity:.6}" +
    ".vl-death h3{font-size:1em;margin:0}.vl-err{font-size:.85em;opacity:.7;margin-left:6px}";
  var player = null, playing = null;
  function stop() {
    if (player) { player.pause(); player = null; }
    if (playing) { playing.setAttribute("aria-pressed", "false"); playing.textContent = "▶"; playing = null; }
  }
  function listHTML(lines) {
    return '<ul class="vl">' + lines.map(function (l) {
      var ok = typeof l.audio === "string" && /^https:\/\//i.test(l.audio);
      return "<li>" + '<span class="vl-t">' + esc(l.text) + "</span>" +
        (ok ? '<button type="button" data-src="' + esc(l.audio) + '" aria-pressed="false" aria-label="播放配音">▶</button>' : "") +
        (l.draft ? '<span class="vl-d" title="自创技能没有官方台词，这是起草的文字">初稿</span>' : "") + "</li>";
    }).join("") + "</ul>";
  }
  fetch("../../data/lines.json", { cache: "no-cache" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (all) {
    var e = all && all[slug];
    if (!e) return;
    var st = document.createElement("style");
    st.textContent = css;
    document.head.appendChild(st);
    var skills = e.skills || {}, bare = {};
    Object.keys(skills).forEach(function (k) { bare[k.split(" ").pop()] = skills[k]; });   // "A 智迟" on a skill card
    Array.prototype.forEach.call(box.querySelectorAll(".skill"), function (sec) {
      var n = sec.querySelector(".skill-name"), name = n ? n.textContent.trim() : "";
      var lines = skills[name] || bare[name.split(" ").pop()];
      if (Array.isArray(lines) && lines.length) sec.insertAdjacentHTML("beforeend", listHTML(lines));
    });
    if (Array.isArray(e.death) && e.death.length) {
      box.insertAdjacentHTML("beforeend", '<section class="skill vl-death"><h3><span class="skill-name">阵亡</span></h3>' + listHTML(e.death) + "</section>");
    }
    box.addEventListener("click", function (ev) {
      var b = ev.target.closest ? ev.target.closest(".vl button") : null;
      if (!b) return;
      var same = b === playing;
      stop();
      if (same) return;
      var a = new Audio(b.dataset.src);
      player = a; playing = b;
      b.setAttribute("aria-pressed", "true"); b.textContent = "■";
      a.onended = function () { if (player === a) stop(); };
      a.onerror = function () {
        if (player !== a) return;
        stop();
        if (!b.nextElementSibling || b.nextElementSibling.className !== "vl-err") b.insertAdjacentHTML("afterend", '<span class="vl-err">放不了</span>');
      };
      var p = a.play();
      if (p && p.catch) p.catch(function () {});
    });
  }).catch(function () { /* the page is complete without voice lines */ });
})();
