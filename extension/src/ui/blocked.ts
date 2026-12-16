// Shown in an agent tab instead of a blocked site. It has no buttons on purpose: an agent could press them.

import { CATEGORIES } from '../background/blocklist';
import { hydrateIcons } from './kit';

hydrateIcons();
const category = new URLSearchParams(location.search).get('category') ?? '';
const url = decodeURIComponent(location.hash.slice(1));
let host = url;
try {
  host = new URL(url).hostname;
} catch {}
document.getElementById('host')!.textContent = host || 'This page';
const why = document.getElementById('why')!;
if (CATEGORIES[category])
  why.textContent = `It is on the ${CATEGORIES[category].label.toLowerCase()} list.`;
else if (category === 'address')
  why.textContent = 'Its address ends in a dot, which agents may not use.';
else if (category === 'rule')
  why.textContent = 'One of your site rules blocks it.';
else
  why.textContent = 'It is on your blocked list.';
