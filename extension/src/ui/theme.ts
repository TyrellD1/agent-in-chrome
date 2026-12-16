// Loaded in each page's <head>, before it paints, so a pinned light or dark theme never flashes the other one.
// (MV3 forbids inline scripts, hence a file.) The choice itself is made in kit.ts.

const choice = localStorage.getItem('aic-theme');
if (choice === 'light' || choice === 'dark')
  document.documentElement.dataset.theme = choice;
