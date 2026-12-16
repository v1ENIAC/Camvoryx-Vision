'use strict';

(() => {
  const path = '/uyeler/panel/camvoryx/';
  if (document.querySelector('[data-project="camvoryx"], a[href="' + path + '"]')) return;
  const sidebar = document.querySelector('.workspace-project-nav');
  if (!sidebar) return;
  const link = document.createElement('a');
  link.href = path;
  link.className = 'workspace-project-button';
  link.style.textDecoration = 'none';
  const number = document.createElement('span');
  number.className = 'workspace-project-number';
  number.setAttribute('aria-hidden', 'true');
  number.textContent = '02';
  const name = document.createElement('span');
  name.className = 'workspace-project-name';
  name.textContent = 'Camvoryx';
  const subtitle = document.createElement('small');
  subtitle.textContent = 'Uzaktan kamera izleme';
  name.append(subtitle);
  const arrow = document.createElement('span');
  arrow.className = 'workspace-project-arrow';
  arrow.setAttribute('aria-hidden', 'true');
  arrow.textContent = '↗';
  link.append(number, name, arrow);
  sidebar.append(link);
})();
