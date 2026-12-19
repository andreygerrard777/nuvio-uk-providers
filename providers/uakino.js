// Nuvio provider: Uakino (uakino.best)
// Hand-ported from the CloudStream Kotlin provider UakinoProvider.kt / UakinoParsing.kt
// (https://github.com/CakesTwix/cloudstream-extensions-uk).
//
// !!! KNOWN RISK: uakino.best sits behind Cloudflare. A plain HTTP request from a
// datacenter/cloud IP gets served a "Just a moment..." managed-challenge page instead of
// real content (confirmed from this environment). A real browser on a residential/mobile
// connection was confirmed (via a captured HAR) to pass through with zero challenge, so the
// site itself isn't universally gated. Whether provider fetch() passes depends on the
// connection and HTTP client used by the particular Nuvio device and version. A successful
// browser session does not by itself establish that the provider's fetch will also pass.
//
// Nuvio only gives us a TMDB id, not a title, so this provider resolves the TMDB id to a
// title via the TMDB API, then runs it through Uakino's own site search and picks the best
// textual match. That matching step is inherently best-effort for a non-English catalog.
//
// Written as plain Promise chains (no async/await) since the Hermes plugin runtime does not
// run async/await in dynamically loaded providers.

var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c'; // shared community demo key; swap for your own free key from themoviedb.org if you get rate-limited
var BASE = 'https://uakino.best';
var UA = 'UAKino/1.0 (Android)';

function baseHeaders(referer) {
  return {
    'User-Agent': UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'uk-UA,uk;q=0.9,en-US;q=0.8,en;q=0.7',
    'Referer': referer || BASE
  };
}

function ajaxHeaders(referer) {
  return { Referer: referer || BASE, 'X-Requested-With': 'XMLHttpRequest', 'User-Agent': UA,
    Accept: 'application/json, text/javascript, */*; q=0.01' };
}

function fetchHtml(url, headers) {
  return fetch(url, { headers: headers || baseHeaders() }).then(function (r) { return r.text(); });
}

function normalize(s) {
  return (s || '')
    .toLowerCase()
    .replace(/['"«»():,.!?_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenScore(a, b) {
  var ta = normalize(a).split(' ').filter(Boolean);
  var tb = normalize(b).split(' ').filter(Boolean);
  if (!ta.length || !tb.length) return 0;
  var setB = {};
  tb.forEach(function (t) { setB[t] = true; });
  var hits = 0;
  ta.forEach(function (t) { if (setB[t]) hits++; });
  return hits / Math.max(ta.length, tb.length);
}

function guessQuality(url) {
  var m = /([0-9]{3,4})p/.exec(url || '');
  return m ? m[1] + 'p' : '1080p';
}

var BLACKLIST_RE = /\/(news|franchise)\//;

// --- Minimal base64 decoder (no atob assumption in the plugin sandbox) -----

function base64ToBytes(b64) {
  var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  var clean = (b64 || '').replace(/[^A-Za-z0-9+/]/g, '');
  var bytes = [];
  var buffer = 0, bits = 0;
  for (var i = 0; i < clean.length; i++) {
    var val = chars.indexOf(clean.charAt(i));
    if (val === -1) continue;
    buffer = (buffer << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xFF);
    }
  }
  return bytes;
}

// Tortuga player obfuscation: first byte is a salt, remaining bytes are
// XOR-ed with (salt + 7*i + 13) % 256. Ported from decodeUakinoTortuga (Kotlin).
function decodeTortuga(encoded) {
  var clean = (encoded || '').replace(/\s/g, '').replace(/=+$/, '');
  if (!clean) return null;
  var bytes = base64ToBytes(clean);
  if (bytes.length < 2) return null;
  var salt = bytes[0];
  var chars = [];
  for (var i = 1; i < bytes.length; i++) {
    var key = (salt + 7 * (i - 1) + 13) % 256;
    chars.push(String.fromCharCode(bytes[i] ^ key));
  }
  var str = chars.join('');
  return (str.indexOf('http://') === 0 || str.indexOf('https://') === 0) ? str : null;
}

function resolveStreamUrl(rawUrl) {
  var value = (rawUrl || '').trim();
  if (!value) return null;
  if (value.indexOf('http://') === 0 || value.indexOf('https://') === 0) return value;
  return decodeTortuga(value);
}

function normalizePlayerUrl(rawUrl) {
  if (rawUrl.indexOf('//') === 0) return 'https:' + rawUrl;
  if (rawUrl.indexOf('http://') === 0) return 'https://' + rawUrl.slice('http://'.length);
  return rawUrl;
}

// --- TMDB lookup -------------------------------------------------------

function getTmdbInfo(tmdbId, mediaType) {
  var kind = mediaType === 'tv' ? 'tv' : 'movie';
  var url = 'https://api.themoviedb.org/3/' + kind + '/' + tmdbId + '?api_key=' + TMDB_API_KEY + '&language=uk-UA';
  return fetch(url).then(function (r) { return r.json(); }).then(function (data) {
    var title = kind === 'tv' ? (data.name || data.original_name) : (data.title || data.original_title);
    var originalTitle = kind === 'tv' ? data.original_name : data.original_title;
    var dateStr = kind === 'tv' ? data.first_air_date : data.release_date;
    return {
      title: title,
      originalTitle: originalTitle,
      year: dateStr ? parseInt(dateStr.slice(0, 4), 10) : null
    };
  });
}

// --- Site search ---------------------------------------------------------
// Mirrors `div.movie-item.short-item` -> `a.movie-title, a.full-movie` from the Kotlin selectors.
// Each result also carries a "Рік випуску:" link (<a href=".../find/year/2007/">2007</a>) a
// few hundred chars after the title anchor, inside the same movie-desc block - captured here by
// windowing up to the next title match, since nested divs make this un-boundable with a single
// regex.

function parseSearchResults(html) {
  var titleRe = /<a[^>]*class="[^"]*(?:movie-title|full-movie)[^"]*"[^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/g;
  var matches = [];
  var m;
  while ((m = titleRe.exec(html))) {
    matches.push({ href: m[1], title: m[2].trim(), start: m.index, end: titleRe.lastIndex });
  }
  var results = [];
  matches.forEach(function (item, idx) {
    var url = catalogUrl(item.href);
    if (!url || BLACKLIST_RE.test(url) || !item.title) return;
    var windowEnd = idx + 1 < matches.length ? matches[idx + 1].start : Math.min(html.length, item.end + 2000);
    var win = html.slice(item.end, windowEnd);
    var yearMatch = /\/find\/year\/(\d+)\//.exec(win);
    results.push({ href: url, title: unescapeHtml(item.title), season: seasonFromUrl(url),
      year: yearMatch ? parseInt(yearMatch[1], 10) : null });
  });
  return results;
}

function searchUakino(query) {
  var body = 'do=search&subaction=search&story=' + encodeURIComponent(query).replace(/%20/g, '+');
  return fetch(BASE + '/ua/', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, baseHeaders())
  , body: body
  }).then(function (r) { return r.text(); }).then(parseSearchResults);
}

// The live search endpoint returns the site's own title IDs, even when the
// full search and detail pages are challenged. It requires the anonymous hash
// from the homepage and can require the cookies set by that response.
function getSearchSession() {
  return fetch(BASE + '/', { headers: { 'User-Agent': UA } }).then(function (r) {
    var raw = r.headers && r.headers.get ? (r.headers.get('set-cookie') || '') : '';
    var cookies = raw.split(/,(?=\s*[^;,=\s]+=[^;,]*)/).map(function (part) {
      return part.trim().split(';')[0];
    }).filter(function (part) { return part.indexOf('=') > 0; }).join('; ');
    return r.text().then(function (html) {
      var hash = /\bdle_login_hash\s*=\s*['"]([^'"]*)['"]/.exec(html);
      return { hash: hash ? hash[1] : '', cookies: cookies };
    });
  });
}

function unescapeHtml(s) {
  return (s || '').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'").replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(Number(n)); })
    .replace(/&#x([0-9a-f]+);/gi, function (_, n) { return String.fromCharCode(parseInt(n, 16)); });
}

function parseSuggestions(html) {
  var results = [], re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi, m;
  while ((m = re.exec(html || ''))) {
    if (!/\bclass\s*=\s*["'][^"']*\bsearch-result-link\b/i.test(m[1])) continue;
    var href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(m[1]);
    var heading = /class\s*=\s*["'][^"']*\bsearchheading\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(m[2]);
    var original = /class\s*=\s*["'][^"']*\bsearch-orig-title\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(m[2]);
    var year = /class\s*=\s*["'][^"']*\bsearch-extend-info\b[^"']*["'][^>]*>[\s\S]*?<span[^>]*>\s*(\d{4})/i.exec(m[2]);
    if (!href || !heading) continue;
    var url = catalogUrl(href[1]);
    if (!url) continue;
    var title = unescapeHtml(heading[1].replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
    var season = /(?:^|\s)(\d+)\s*сезон(?=\s|$)/i.exec(title);
    var cleanTitle = title.replace(/(?:^|\s)\d+\s*сезон(?=\s|$)/ig, ' ').replace(/\s+/g, ' ').trim();
    results.push({ href: url, title: cleanTitle,
      originalTitle: unescapeHtml(original ? original[1].replace(/<[^>]*>/g, ' ') : '').trim(),
      year: year ? parseInt(year[1], 10) : null, season: season ? parseInt(season[1], 10) : seasonFromUrl(url) });
  }
  return results;
}

function searchSuggestions(query, session) {
  var url = BASE + '/engine/lazydev/dle_search/ajax.php?story=' + encodeURIComponent(query) +
    '&dle_hash=' + encodeURIComponent(session.hash) + '&thisUrl=' + encodeURIComponent(BASE + '/');
  var headers = ajaxHeaders(BASE + '/');
  if (session.cookies) headers.Cookie = session.cookies;
  return fetch(url, { headers: headers }).then(function (r) { return r.json(); }).then(function (data) {
    return parseSuggestions(data && data.content);
  });
}

function catalogUrl(href) {
  var url = unescapeHtml(href);
  if (url.charAt(0) === '/') url = BASE + url;
  return /^https:\/\/uakino\.best\/(?:[\w-]+\/)*\d+-[^/?#\\]+\.html(?:[?#].*)?$/i.test(url) ? url : null;
}

function seasonFromUrl(url) {
  var match = /-(\d+)-sezon\.html(?:[?#]|$)/i.exec(url);
  return match ? Number(match[1]) : null;
}

function matchesEdition(item, info, mediaType, season) {
  if (mediaType === 'tv') return (item.season || 1) === Number(season);
  return item.season === null && (!info.year || !item.year || item.year === info.year);
}

function catalogTitleScore(title, info) {
  var name = (title || '').replace(/\s+\d+\s+season\s*$/i, '');
  return [name].concat(name.split(/\s+\/\s+/)).reduce(function (best, alias) {
    return Math.max(best, tokenScore(alias, info.title), tokenScore(alias, info.originalTitle));
  }, 0);
}

// Without a confirmed year, require an exact title or an explicitly numbered first part.
function pickMovieMatch(results, info) {
  var wanted = [info.title, info.originalTitle].filter(Boolean).map(normalize);
  var best = null, bestScore = 0;
  results.forEach(function (item) {
    if (item.season != null) return;
    var year = item.year;
    var names = [item.title, item.originalTitle];
    var aliases = names.filter(Boolean).join(' / ').split(/\s+\/\s+/).map(function (name) {
      var suffix = /\s+\(((?:19|20)\d{2})\)\s*$/.exec(name);
      if (suffix && !year) year = Number(suffix[1]);
      return normalize(suffix ? name.slice(0, suffix.index) : name);
    });
    if (info.year && year && info.year !== year) return;
    var sameYear = !!(info.year && year === info.year);
    if (!sameYear && !wanted.some(function (title) { return /\d/.test(title); }) &&
        aliases.some(function (alias) { return /(?:^|\s)(?:[2-9]|\d{2,})(?:\s|$)/.test(alias); })) return;
    aliases.forEach(function (alias) {
      wanted.forEach(function (title) {
        // Some catalogs explicitly number the original as part 1.
        var name = alias === title + ' 1' ? title : alias;
        var similarity = 1;
        if (name !== title) {
          if (!sameYear) return;
          var numbers = name.match(/\d+/g) || [];
          if (numbers.join(' ') !== (title.match(/\d+/g) || []).join(' ')) return;
          similarity = tokenScore(name, title);
          if (similarity < 0.5) return;
        }
        var score = similarity + (sameYear ? 0.25 : 0) + (alias === title ? 0.1 : 0);
        if (score > bestScore) { best = item; bestScore = score; }
      });
    });
  });
  return best;
}

function pickSuggestion(results, info, mediaType, season) {
  if (mediaType !== 'tv') return pickMovieMatch(results, info);
  var best = null, bestScore = 0;
  results.forEach(function (item) {
    if (!matchesEdition(item, info, mediaType, season)) return;
    var score = Math.max(catalogTitleScore(item.title, info), catalogTitleScore(item.originalTitle, info));
    if (score > bestScore) { bestScore = score; best = item; }
  });
  return bestScore >= 0.65 ? best : null;
}

function findInFullSearch(query, info, mediaType, season) {
  return searchUakino(query).then(function (results) {
    var candidates = results.filter(function (item) { return matchesEdition(item, info, mediaType, season); });
    var match = pickSuggestion(candidates, info, mediaType, season);
    if (match || candidates.length !== 1) return match;
    // Full-search cards can show only the Ukrainian name. Verify the original on the detail page.
    var item = candidates[0];
    return fetchHtml(item.href).then(function (html) {
      var original = /<span\b[^>]*class=["'][^"']*\borigintitle\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(html);
      if (!original) return null;
      item.originalTitle = unescapeHtml(original[1].replace(/<[^>]+>/g, ' ')).trim();
      return pickSuggestion([item], info, mediaType, season);
    });
  }).catch(function () { return null; });
}

// Year is used as a secondary signal alongside (not instead of) the title score: a query in
// English against this Ukrainian-titled catalog (e.g. TMDB has no uk-UA translation for an older
// film, so title===originalTitle) scores ~0 on tokens for the correct result too, since there's
// no script overlap - an exact year match substitutes for that. A confirmed year *mismatch*
// still isn't a hard veto here (unlike UASerialsPro's single-candidate case): Uakino searches
// routinely return several genuinely different candidates, so year only breaks ties/rescues
// otherwise-unscorable matches rather than filtering the candidate pool up front.
function pickBestMatch(results, tmdbInfo) {
  var best = null;
  var bestScore = -1;
  results.forEach(function (r) {
    var score = Math.max(tokenScore(r.title, tmdbInfo.title), tokenScore(r.title, tmdbInfo.originalTitle));
    var yearBonus = (tmdbInfo.year && r.year && r.year === tmdbInfo.year) ? 0.3 : 0;
    var combined = score + yearBonus;
    if (combined > bestScore) {
      bestScore = combined;
      best = r;
    }
  });
  if (!best) return null;
  var titleScore = Math.max(tokenScore(best.title, tmdbInfo.title), tokenScore(best.title, tmdbInfo.originalTitle));
  var yearMatch = tmdbInfo.year && best.year && best.year === tmdbInfo.year;
  return (titleScore >= 0.4 || yearMatch) ? best : null;
}

// --- Player extraction -----------------------------------------------------
// Mirrors extractPlayerJs(): concatenate <script> bodies, pull `file:"..."` (prefer .m3u8),
// resolve via Tortuga XOR if it isn't already a plain URL.

function extractScripts(html) {
  var out = [];
  var re = /<script[^>]*>([\s\S]*?)<\/script>/g;
  var m;
  while ((m = re.exec(html))) out.push(m[1]);
  return out.join('\n');
}

function extractPlayerStream(playerUrl, sourceName) {
  return fetchHtml(playerUrl, baseHeaders(BASE)).then(function (html) {
    var scriptData = extractScripts(html);
    var fileMatches = [];
    var re = /file\s*:\s*['"]([^'",]+?)['"]/g;
    var m;
    while ((m = re.exec(scriptData))) fileMatches.push(m[1]);
    var raw = fileMatches.filter(function (f) { return f.indexOf('.m3u8') !== -1; })[0] || fileMatches[0];
    if (!raw) return null;
    var streamUrl = resolveStreamUrl(raw);
    if (!streamUrl) return null;
    var refererHost = (/^https?:\/\/[^/]+/.exec(playerUrl) || [BASE])[0] + '/';
    return {
      name: sourceName || 'Uakino',
      title: 'Uakino ' + guessQuality(streamUrl),
      url: streamUrl,
      quality: guessQuality(streamUrl),
      headers: { Referer: refererHost }
    };
  });
}

// --- Movie flow ------------------------------------------------------------
// Confirmed against a real captured page: a movie detail page normally has an
// EMPTY <div id="pre" class="playlists-ajax" data-news_id="N"></div> that gets
// filled client-side via playlists.php (same mechanism as TV episodes, just
// with no episode filter - every <li> is a different dub/source for the movie).
// Only if that ajax has no success does Kotlin fall back to scraping an
// <iframe id="pre">. Confusingly, on at least one real page that literal
// iframe#pre turned out to be the YouTube trailer, not the movie - a quirk of
// the site's own markup (duplicate id="pre"), inherited as-is from the
// original CloudStream provider's fallback behavior.

function resolveMovie(detailUrl) {
  return fetchHtml(detailUrl, baseHeaders()).then(function (html) {
    return loadEpisodesFor(detailUrl, html, null).then(function (streams) {
      if (streams.length) return streams;
      var m = /<iframe[^>]+id=["']pre["'][^>]+src="([^"]+)"/.exec(html);
      if (!m) return [];
      return extractPlayerStream(normalizePlayerUrl(m[1]), 'Uakino').then(function (s) { return s ? [s] : []; });
    });
  });
}

// --- TV flow: multi-season nav -> playlists ajax -> episode li -----------

function findNewsId(html, url) {
  var m = /class="[^"]*playlists-ajax[^"]*"[^>]*data-news_id="([^"]+)"/.exec(html);
  if (m) return m[1];
  var slug = url.split('/').filter(Boolean).pop() || '';
  return slug.split('-')[0];
}

// Confirmed against a real multi-season page: <ul class="seasons clearfix"><li
// class="season-active">1 сезон</li><li><a href="...-2-sezon.html">2 сезон</a></li></ul>.
// The current season has no <a> at all (just plain text), only *other* seasons link out.
function pickSeasonPage(html, season) {
  var blockMatch = /<ul[^>]+class="[^"]*\bseasons\b[^"]*"[^>]*>[\s\S]*?<\/ul>/.exec(html);
  // No seasons list found at all: treat as a single-season show rather than falling back to
  // scanning the whole page for a stray numbered link, which can land on an unrelated show
  // (confirmed: that fallback once matched something pointing at a totally different series).
  if (!blockMatch) return season === 1 ? null : undefined;
  var results = [];
  var anchorRe = /<a[^>]+href="([^"]+)"[^>]*>([^<]*)<\/a>/g;
  var m;
  while ((m = anchorRe.exec(blockMatch[0]))) results.push({ href: m[1], label: m[2] });
  var match = results.filter(function (r) {
    var n = (/\d+/.exec(r.label) || [])[0];
    return n && parseInt(n, 10) === season;
  })[0];
  // A season without a link can be the current page, including seasons other than 1.
  if (match) return match.href;
  var active = /<li[^>]*class=["'][^"']*season-active[^"']*["'][^>]*>([\s\S]*?)<\/li>/.exec(blockMatch[0]);
  var activeNumber = active && /\d+/.exec(active[1]);
  return activeNumber && parseInt(activeNumber[0], 10) === season ? null : undefined;
}

function fetchEpisodeList(newsId, pageUrl, editTime) {
  var url = BASE + '/engine/ajax/playlists.php?news_id=' + encodeURIComponent(newsId) +
    '&xfield=playlist&time=' + encodeURIComponent(editTime || '');
  return fetch(url, { headers: ajaxHeaders(pageUrl) }).then(function (r) { return r.json(); }).catch(function () { return null; });
}

// Confirmed against a real playlists.php response: attributes appear as
// data-file, data-id, data-voice (in that order), and a trailing rating-button
// <li> has no data-file at all. Extracting the tag's attribute text first and
// then pulling data-file/data-voice out of it independently (rather than one
// combined regex) avoids the whole match depending on attribute order.
function parseEpisodeItems(html) {
  var items = [];
  var re = /<li([^>]*)>([^<]*)<\/li>/g;
  var m;
  while ((m = re.exec(html))) {
    var attrs = m[1];
    var fileMatch = /data-file="([^"]*)"/.exec(attrs);
    if (!fileMatch || !fileMatch[1]) continue;
    var voiceMatch = /data-voice="([^"]*)"/.exec(attrs);
    items.push({ file: fileMatch[1], voice: voiceMatch ? voiceMatch[1] : '', label: (m[2] || '').trim() });
  }
  return items;
}

function resolveTv(detailUrl, season, episode) {
  return fetchHtml(detailUrl, baseHeaders()).then(function (html) {
    var seasonHref = pickSeasonPage(html, season);
    if (seasonHref === undefined) return []; // season list exists but requested season wasn't found
    if (seasonHref && seasonHref !== detailUrl) {
      return fetchHtml(seasonHref, baseHeaders()).then(function (seasonHtml) {
        return loadEpisodesFor(seasonHref, seasonHtml, episode);
      });
    }
    return loadEpisodesFor(detailUrl, html, episode);
  });
}

function loadEpisodesFor(pageUrl, html, episode) {
  var newsId = findNewsId(html, pageUrl);
  if (!newsId) return Promise.resolve([]);
  var editTime = /\bdle_edittime\s*=\s*['"]([^'"]*)['"]/.exec(html);
  return fetchEpisodeList(newsId, pageUrl, editTime ? editTime[1] : '').then(function (data) {
    if (!data || !data.success) return [];
    var items = parseEpisodeItems(String(data.response || ''));
    // episode == null means "movie": every <li> is a different dub/source, take them all.
    var target = episode == null ? items : items.filter(function (it) {
      var n = (/\d+/.exec(it.label) || [])[0];
      return n && parseInt(n, 10) === episode;
    });
    if (!target.length) return [];
    return Promise.all(target.map(function (it) {
      var playerUrl = normalizePlayerUrl(it.file.trim());
      return extractPlayerStream(playerUrl, it.voice || 'Uakino').catch(function () { return null; });
    })).then(function (streams) { return streams.filter(Boolean); });
  });
}

// --- Entry point -----------------------------------------------------------

function getStreams(tmdbId, mediaType, season, episode) {
  return getTmdbInfo(tmdbId, mediaType).then(function (info) {
    if (!info.title) return [];
    return getSearchSession().then(function (session) {
      return searchSuggestions(info.title, session).then(function (results) {
        var match = pickSuggestion(results, info, mediaType, season);
        if (match || !info.originalTitle || info.originalTitle === info.title) return match;
        return searchSuggestions(info.originalTitle, session).then(function (originalResults) {
          return pickSuggestion(originalResults, info, mediaType, season);
        });
      });
    }).catch(function () { return null; }).then(function (match) {
      if (match) return match;
      var query = info.originalTitle || info.title;
      return findInFullSearch(query, info, mediaType, season).then(function (found) {
        if (found || query === info.title) return found;
        return findInFullSearch(info.title, info, mediaType, season);
      });
    }).then(function (match) {
      if (!match) return [];
      if (mediaType === 'tv' && (!season || !episode)) return [];
      return loadEpisodesFor(match.href, '', mediaType === 'tv' ? Number(episode) : null);
    });
  }).catch(function () {
    return [];
  });
}

module.exports = { getStreams: getStreams };
