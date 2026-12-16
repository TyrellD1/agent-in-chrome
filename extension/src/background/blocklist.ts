// Site categories agents are kept away from by default. Our own list, not Claude's. A domain matches
// itself and its subdomains. In the settings, each category has a catch-all switch, and each of its
// sites can be unblocked one by one (Settings.unblockedSites).

export interface Category {
  label: string;
  description: string;
  /** The sites, in groups for the settings page (a group may have no label). */
  groups: Array<{ label?: string; domains: string[] }>;
  /** Every site in the category, flattened from the groups. */
  domains: string[];
}

function category(label: string, description: string, groups: Category['groups']): Category {
  return { label, description, groups, domains: groups.flatMap(g => g.domains) };
}

export const CATEGORIES: Record<string, Category> = {
  financial: category('Banking, payments and investing', 'Banks, payment apps, brokers and crypto exchanges, where an agent could move money.', [
    { label: 'Spain and EU', domains: [
      'bbva.es', 'bbva.com', 'bancosantander.es', 'santander.es', 'santander.com', 'caixabank.es', 'caixabank.com',
      'bankinter.com', 'bancsabadell.com', 'ing.es', 'ing.com', 'openbank.es', 'unicajabanco.es', 'kutxabank.es',
      'abanca.com', 'ibercaja.es', 'evobanco.com', 'n26.com', 'bunq.com', 'revolut.com', 'wise.com', 'deutsche-bank.de',
      'commerzbank.de', 'bnpparibas.fr', 'creditagricole.fr', 'societegenerale.fr', 'intesasanpaolo.com', 'unicredit.it',
      'rabobank.nl', 'abnamro.nl',
    ] },
    { label: 'UK', domains: [
      'hsbc.com', 'hsbc.co.uk', 'barclays.co.uk', 'barclays.com', 'lloydsbank.com', 'natwest.com', 'santander.co.uk',
      'monzo.com', 'starlingbank.com', 'nationwide.co.uk', 'halifax.co.uk', 'tsb.co.uk',
    ] },
    { label: 'US', domains: [
      'chase.com', 'bankofamerica.com', 'wellsfargo.com', 'citi.com', 'citibank.com', 'capitalone.com', 'usbank.com',
      'pnc.com', 'truist.com', 'ally.com', 'sofi.com', 'discover.com', 'americanexpress.com', 'synchrony.com',
      'schwab.com', 'fidelity.com', 'vanguard.com', 'robinhood.com', 'etrade.com', 'tdameritrade.com', 'merrilledge.com',
      'navyfederal.org', 'chime.com',
    ] },
    { label: 'Payments', domains: [
      'paypal.com', 'venmo.com', 'cash.app', 'zellepay.com', 'klarna.com', 'afterpay.com', 'affirm.com', 'payoneer.com',
      'remitly.com', 'westernunion.com', 'moneygram.com', 'skrill.com', 'bizum.es',
    ] },
    { label: 'Brokers', domains: [
      'interactivebrokers.com', 'ibkr.com', 'degiro.com', 'degiro.es', 'trading212.com', 'etoro.com', 'xtb.com',
      'plus500.com', 'myinvestor.es', 'indexacapital.com', 'scalable.capital', 'traderepublic.com',
    ] },
    { label: 'Crypto', domains: [
      'coinbase.com', 'binance.com', 'kraken.com', 'crypto.com', 'bitstamp.net', 'gemini.com', 'kucoin.com', 'bybit.com',
      'okx.com', 'bitpanda.com', 'bitfinex.com', 'blockchain.com', 'uphold.com', 'gate.io', 'htx.com', 'mexc.com',
    ] },
  ]),
  gambling: category('Gambling', 'Betting, casino and poker sites.', [
    { domains: [
      'bet365.com', 'bet365.es', 'draftkings.com', 'fanduel.com', 'pokerstars.com', 'pokerstars.es', 'betfair.com',
      'betfair.es', 'williamhill.com', 'williamhill.es', '888.com', '888casino.com', 'stake.com', 'bovada.lv',
      'betway.com', 'codere.es', 'sportium.es', 'bwin.com', 'bwin.es', 'unibet.com', 'paddypower.com', 'ladbrokes.com',
      'skybet.com', 'caesars.com', 'betmgm.com', 'luckia.es', 'casumo.com', 'leovegas.com', 'pinnacle.com', '1xbet.com',
      'polymarket.com', 'kalshi.com',
    ] },
  ]),
  adult: category('Adult content', 'Pornography and adult webcam sites.', [
    { domains: [
      'pornhub.com', 'xvideos.com', 'xnxx.com', 'xhamster.com', 'redtube.com', 'youporn.com', 'onlyfans.com',
      'chaturbate.com', 'stripchat.com', 'brazzers.com', 'spankbang.com', 'eporner.com', 'tube8.com', 'livejasmin.com',
      'bongacams.com', 'cam4.com', 'fansly.com', 'manyvids.com', 'rule34.xxx', 'e-hentai.org', 'nhentai.net',
    ] },
  ]),
  piracy: category('Piracy', 'Torrent indexes and pirated books, films, software and games.', [
    { domains: [
      'thepiratebay.org', '1337x.to', '1337x.st', 'yts.mx', 'yts.lt', 'rarbg.to', 'nyaa.si', 'limetorrents.lol',
      'torrentgalaxy.to', 'fitgirl-repacks.site', 'z-lib.org', 'z-library.sk', 'libgen.rs', 'libgen.is',
      'annas-archive.org', 'eztv.re', 'kickasstorrents.to', 'torrentz2.nz', 'igg-games.com', 'getintopc.com', 'sci-hub.se',
      'fmovies.to', 'soap2day.to', 'putlocker.vip', '123movies.to',
    ] },
  ]),
};

export function matchesDomain(host: string, domain: string): boolean {
  const d = domain.toLowerCase().replace(/^\*\./, '').replace(/^\./, '');
  return host === d || host.endsWith('.' + d);
}

/** Simple site patterns: "example.com" (and subdomains), "*.example.com", or a full URL prefix. */
export function matchesPattern(url: string, host: string, pattern: string): boolean {
  const p = pattern.trim().toLowerCase();
  if (!p)
    return false;
  if (p.includes('://'))
    return url.toLowerCase().startsWith(p.replace(/\*$/, ''));
  return matchesDomain(host, p.replace(/\/.*$/, ''));
}

/**
 * How specific a site rule is. When several rules match a page, the most specific one wins:
 * a URL prefix beats any domain, and a longer domain beats a shorter one (mail.example.com beats example.com).
 */
export function ruleSpecificity(pattern: string): number {
  const p = pattern.trim().toLowerCase();
  if (p.includes('://'))
    return 100 + Math.min(p.length, 800);
  return p.replace(/^\*\./, '').replace(/\/.*$/, '').split('.').filter(Boolean).length;
}

/** The site rule that decides a URL: the most specific match, or the later one of two equal matches. */
export function siteRuleFor<R extends { pattern: string }>(url: string, host: string, rules: R[]): R | undefined {
  let best: R | undefined;
  let bestScore = -1;
  for (const rule of rules) {
    if (!matchesPattern(url, host, rule.pattern))
      continue;
    const score = ruleSpecificity(rule.pattern);
    if (score >= bestScore) {
      best = rule;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Cleans up a site typed by the user: "Example.com", "*.example.com" and "https://example.com/" become
 * "example.com"; a URL with a path stays a URL prefix. Returns null when it is not a site.
 */
export function normalizeSitePattern(input: string): string | null {
  let p = input.trim().toLowerCase();
  if (!p)
    return null;
  if (/^https?:\/\//.test(p)) {
    let url: URL;
    try {
      url = new URL(p.replace(/\*$/, ''));
    } catch {
      return null;
    }
    if (!url.hostname)
      return null;
    if ((url.pathname === '/' || url.pathname === '') && !url.search && !url.hash)
      return url.hostname.replace(/\.$/, '');
    return `${url.protocol}//${url.host}${url.pathname}${url.search}`;
  }
  if (p.includes('://'))
    return null;
  p = p.replace(/^\*\./, '').replace(/^\./, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/\.$/, '');
  if (!p || !/^[a-z0-9\u00a1-\uffff-]+(\.[a-z0-9\u00a1-\uffff-]+)*$/.test(p))
    return null;
  try {
    return new URL(`http://${p}/`).hostname;
  } catch {
    return null;
  }
}
