/* Apply the saved browser preference before the first paint. */
(function (global) {
  'use strict';
  const KEY = 'project_tracking_theme';
  let current = 'dark';
  function valid(value) { return value === 'light' ? 'light' : 'dark'; }
  function apply(value) {
    current = valid(value);
    document.documentElement.setAttribute('data-theme', current);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', current === 'light' ? '#ffffff' : '#121214');
  }
  try { apply(localStorage.getItem(KEY)); } catch (e) { apply('dark'); }
  global.ProjectTheme = {
    current: function () { return current; },
    set: function (value) {
      apply(value);
      try { localStorage.setItem(KEY, current); return true; } catch (e) { return false; }
    }
  };
  global.addEventListener('storage', function (event) {
    if (event.key === KEY || event.key === null) apply(event.newValue);
  });
})(window);
