/* Light by default; the header button switches to dark. The choice is kept per browser.
   Loaded as a classic script in <head> so the saved theme applies before the first paint. */
(function () {
  var KEY = "sangengo:theme", root = document.documentElement;
  function get() { try { return localStorage.getItem(KEY) === "dark" ? "dark" : "light"; } catch (e) { return "light"; } }
  function apply(t) {
    root.setAttribute("data-theme", t);
    var b = document.getElementById("btn-theme");
    if (b) { b.textContent = t === "dark" ? "ライトにする" : "ダークにする"; b.setAttribute("aria-pressed", String(t === "dark")); }
  }
  apply(get());
  document.addEventListener("DOMContentLoaded", function () {
    var b = document.getElementById("btn-theme");
    if (!b) return;
    apply(get());
    b.addEventListener("click", function () {
      var t = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
      try { localStorage.setItem(KEY, t); } catch (e) {}
      apply(t);
    });
  });
})();
