'use strict';

(() => {
  const path = '/uyeler/panel/camvoryx/';
  if (document.querySelector('a[href="' + path + '"]')) return;
  const sidebar = document.querySelector('.workspace-project-nav') || document.querySelector('#workspace-sidebar')
    || document.querySelector('main');
  if (!sidebar) return;
  const link = document.createElement('a');
  link.href = path;
  link.className = 'workspace-admin-link';
  link.textContent = 'Camvoryx ↗';
  sidebar.append(link);
})();
