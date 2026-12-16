const labels: Record<string, string> = {
  financial: 'banking, payments and investing',
  gambling: 'gambling',
  adult: 'adult content',
  piracy: 'piracy',
  custom: 'your blocked list',
  rule: 'blocked by your site rules',
};
const category = new URLSearchParams(location.search).get('category') ?? '';
const url = decodeURIComponent(location.hash.slice(1));
let host = url;
try {
  host = new URL(url).hostname;
} catch {}
document.getElementById('what')!.textContent = `${host || 'The page'} is in the category "${labels[category] ?? category}".`;
