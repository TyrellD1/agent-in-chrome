// Site categories agents are kept away from by default. Our own list, not Claude's. A domain matches
// itself and its subdomains. Users can turn categories off, or allow single sites, in the settings.

export const CATEGORIES: Record<string, { label: string; description: string; domains: string[] }> = {
  financial: {
    label: 'Banking, payments and investing',
    description: 'Banks, payment apps, brokers and crypto exchanges, where an agent could move money.',
    domains: [
      // Spain and EU
      'bbva.es', 'bbva.com', 'bancosantander.es', 'santander.es', 'santander.com', 'caixabank.es', 'caixabank.com', 'bankinter.com',
      'bancsabadell.com', 'ing.es', 'ing.com', 'openbank.es', 'unicajabanco.es', 'kutxabank.es', 'abanca.com', 'ibercaja.es',
      'evobanco.com', 'n26.com', 'bunq.com', 'revolut.com', 'wise.com', 'deutsche-bank.de', 'commerzbank.de', 'bnpparibas.fr',
      'creditagricole.fr', 'societegenerale.fr', 'intesasanpaolo.com', 'unicredit.it', 'rabobank.nl', 'abnamro.nl',
      // UK
      'hsbc.com', 'hsbc.co.uk', 'barclays.co.uk', 'barclays.com', 'lloydsbank.com', 'natwest.com', 'santander.co.uk', 'monzo.com',
      'starlingbank.com', 'nationwide.co.uk', 'halifax.co.uk', 'tsb.co.uk',
      // US
      'chase.com', 'bankofamerica.com', 'wellsfargo.com', 'citi.com', 'citibank.com', 'capitalone.com', 'usbank.com', 'pnc.com',
      'truist.com', 'ally.com', 'sofi.com', 'discover.com', 'americanexpress.com', 'synchrony.com', 'schwab.com', 'fidelity.com',
      'vanguard.com', 'robinhood.com', 'etrade.com', 'tdameritrade.com', 'merrilledge.com', 'navyfederal.org', 'chime.com',
      // Payments
      'paypal.com', 'venmo.com', 'cash.app', 'zellepay.com', 'klarna.com', 'afterpay.com', 'affirm.com', 'payoneer.com',
      'remitly.com', 'westernunion.com', 'moneygram.com', 'skrill.com', 'bizum.es',
      // Brokers
      'interactivebrokers.com', 'ibkr.com', 'degiro.com', 'degiro.es', 'trading212.com', 'etoro.com', 'xtb.com', 'plus500.com',
      'myinvestor.es', 'indexacapital.com', 'scalable.capital', 'traderepublic.com',
      // Crypto
      'coinbase.com', 'binance.com', 'kraken.com', 'crypto.com', 'bitstamp.net', 'gemini.com', 'kucoin.com', 'bybit.com', 'okx.com',
      'bitpanda.com', 'bitfinex.com', 'blockchain.com', 'uphold.com', 'gate.io', 'htx.com', 'mexc.com',
    ],
  },
  gambling: {
    label: 'Gambling',
    description: 'Betting, casino and poker sites.',
    domains: [
      'bet365.com', 'bet365.es', 'draftkings.com', 'fanduel.com', 'pokerstars.com', 'pokerstars.es', 'betfair.com', 'betfair.es',
      'williamhill.com', 'williamhill.es', '888.com', '888casino.com', 'stake.com', 'bovada.lv', 'betway.com', 'codere.es',
      'sportium.es', 'bwin.com', 'bwin.es', 'unibet.com', 'paddypower.com', 'ladbrokes.com', 'skybet.com', 'caesars.com',
      'betmgm.com', 'luckia.es', 'casumo.com', 'leovegas.com', 'pinnacle.com', '1xbet.com', 'polymarket.com', 'kalshi.com',
    ],
  },
  adult: {
    label: 'Adult content',
    description: 'Pornography and adult webcam sites.',
    domains: [
      'pornhub.com', 'xvideos.com', 'xnxx.com', 'xhamster.com', 'redtube.com', 'youporn.com', 'onlyfans.com', 'chaturbate.com',
      'stripchat.com', 'brazzers.com', 'spankbang.com', 'eporner.com', 'tube8.com', 'livejasmin.com', 'bongacams.com',
      'cam4.com', 'fansly.com', 'manyvids.com', 'rule34.xxx', 'e-hentai.org', 'nhentai.net',
    ],
  },
  piracy: {
    label: 'Piracy',
    description: 'Torrent indexes and pirated books, films, software and games.',
    domains: [
      'thepiratebay.org', '1337x.to', '1337x.st', 'yts.mx', 'yts.lt', 'rarbg.to', 'nyaa.si', 'limetorrents.lol', 'torrentgalaxy.to',
      'fitgirl-repacks.site', 'z-lib.org', 'z-library.sk', 'libgen.rs', 'libgen.is', 'annas-archive.org', 'eztv.re',
      'kickasstorrents.to', 'torrentz2.nz', 'igg-games.com', 'getintopc.com', 'sci-hub.se', 'fmovies.to', 'soap2day.to',
      'putlocker.vip', '123movies.to',
    ],
  },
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
