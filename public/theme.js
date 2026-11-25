/* Theme switch. When the page opens: the saved choice if there is one, otherwise the OS setting
   at that moment (later OS changes do not switch an open page). Flipping the switch saves the
   choice for later visits (per browser). Classic script in <head>: applies before the first paint. */
(function () {
  var KEY = "sangengo:theme", root = document.documentElement;
  function initial() {
    try { var t = localStorage.getItem(KEY); if (t === "light" || t === "dark") return t; } catch (e) {}
    return window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  function apply(t) {
    root.setAttribute("data-theme", t);
    var b = document.getElementById("opt-theme");
    if (b) b.setAttribute("aria-checked", String(t === "dark"));
  }
  apply(initial());
  document.addEventListener("DOMContentLoaded", function () {
    var b = document.getElementById("opt-theme");
    if (!b) return;
    apply(root.getAttribute("data-theme"));
    b.addEventListener("click", function () {
      var t = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
      try { localStorage.setItem(KEY, t); } catch (e) {}
      apply(t);
    });
  });
})();
