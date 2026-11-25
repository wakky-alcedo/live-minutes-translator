/* Theme: follows the OS by default; the header select can fix it to light or dark (kept per browser).
   Loaded as a classic script in <head> so a saved choice applies before the first paint. */
(function () {
  var KEY = "sangengo:theme", root = document.documentElement;
  function get() { try { var t = localStorage.getItem(KEY); return t === "light" || t === "dark" ? t : "auto"; } catch (e) { return "auto"; } }
  function apply(t) {
    if (t === "auto") root.removeAttribute("data-theme"); else root.setAttribute("data-theme", t);
    var s = document.getElementById("opt-theme");
    if (s) s.value = t;
  }
  apply(get());
  document.addEventListener("DOMContentLoaded", function () {
    var s = document.getElementById("opt-theme");
    if (!s) return;
    apply(get());
    s.addEventListener("change", function () {
      var t = s.value === "light" || s.value === "dark" ? s.value : "auto";
      try { if (t === "auto") localStorage.removeItem(KEY); else localStorage.setItem(KEY, t); } catch (e) {}
      apply(t);
    });
  });
})();
