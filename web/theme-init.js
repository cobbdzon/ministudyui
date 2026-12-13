// Pre-CSS boot: paints the saved theme and cached palette before first paint.
// Keep in sync with web/theme.ts; storage access must never throw.
(function () {
  var theme = 'light';
  var cache = null;
  try {
    var saved = localStorage.getItem('ministudy.theme');
    if (saved === 'light' || saved === 'dark') {
      theme = saved;
    } else if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
      theme = 'dark';
    }
  } catch (e) { /* fall through with the default theme */ }
  document.documentElement.dataset.theme = theme;
  try {
    var raw = localStorage.getItem('ministudy.palette.v1');
    if (raw) cache = JSON.parse(raw);
  } catch (e) { cache = null; }
  if (!cache || cache.version !== 1 || cache.mcuVersion !== '0.4.0') return;
  var map = theme === 'dark' ? cache.dark : cache.light;
  if (!map || typeof map !== 'object') return;
  var rootStyle = document.documentElement.style;
  var surface = null;
  Object.keys(map).forEach(function (key) {
    var value = map[key];
    if (/^--md-sys-color-[a-z0-9-]+$/.test(key) && typeof value === 'string' && /^#[0-9A-F]{6}$/.test(value)) {
      rootStyle.setProperty(key, value);
      if (key === '--md-sys-color-surface') surface = value;
    }
  });
  if (surface) {
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', surface);
  }
})();
