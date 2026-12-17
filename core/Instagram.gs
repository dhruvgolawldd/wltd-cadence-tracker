/**
 * Instagram.gs — pure URL parsing (unit-tested in Node).
 */

var IG_RESERVED_ = ['p', 'reel', 'reels', 'tv', 'stories', 'explore', 'accounts', 'direct', 'about', 'developer', 'legal'];

/**
 * Parse an Instagram post / reel link.
 * Accepts e.g. https://www.instagram.com/reel/C9xYz12AbcD/?igsh=...
 *              instagram.com/p/C9xYz12AbcD
 *              https://www.instagram.com/some.user/reel/C9xYz12AbcD/
 * Returns {ok, shortcode, url (canonical), username ('' if not in link)} or {ok:false, error}.
 */
/**
 * Undo what copying through chat/notes apps does to a link: Markdown escapes
 * (https\://www\.instagram.com/p/abc\_d/), <angle brackets>, [text](url),
 * surrounding quotes and trailing punctuation.
 */
function ig_cleanLink_(raw) {
  var s = String(raw || '').trim();
  var md = s.match(/\]\((https?:[^)\s]+)\)/i);
  if (md) s = md[1];
  s = s.replace(/\\/g, '').replace(/^[<"'“‘(\[]+/, '').replace(/[>"'”’)\],.;!]+$/, '');
  return s.trim();
}

function ig_parsePostUrl(raw) {
  var s = ig_cleanLink_(raw);
  if (!s) return { ok: false, error: 'Paste the Instagram post link.' };
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  // instagram.com/share/CODE (or /share/reel/CODE): a redirect that hides the post's code.
  // Accepted, flagged share:true, so a manager confirms which post it is.
  var sm = s.match(/^https?:\/\/(?:www\.|m\.)?instagram\.com\/share\/(?:(?:p|reel|reels|tv)\/)?([A-Za-z0-9_-]{5,64})\/?(?:[?#].*)?$/i);
  if (sm) return { ok: true, share: true, shortcode: 'share:' + sm[1], url: 'https://www.instagram.com/share/' + sm[1] + '/', username: '' };
  var m = s.match(/^https?:\/\/(?:www\.|m\.)?instagram\.com\/(?:([A-Za-z0-9._]{1,30})\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]{5,64})\/?(?:[?#].*)?$/i);
  if (!m) {
    if (!/^https?:\/\/(?:www\.|m\.)?instagram\.com\//i.test(s)) {
      return { ok: false, error: 'That is not an instagram.com link.' };
    }
    return { ok: false, error: 'Paste the link of a post or reel (it contains /p/ or /reel/), not a profile or story.' };
  }
  var user = (m[1] || '').toLowerCase();
  if (IG_RESERVED_.indexOf(user) >= 0) user = '';
  var kind = m[2].toLowerCase();
  kind = kind === 'p' ? 'p' : (kind === 'tv' ? 'tv' : 'reel');
  var code = m[3];
  return { ok: true, shortcode: code, url: 'https://www.instagram.com/' + kind + '/' + code + '/', username: user };
}

/** Shortcode of an already-stored (canonical) post URL, '' if none. */
function ig_shortcode(url) {
  var r = ig_parsePostUrl(url);
  return r.ok ? r.shortcode : '';
}

/**
 * Parse a page reference: '@name', 'name', or a profile link.
 * Returns {ok, username, url} or {ok:false, error}.
 */
function ig_parseProfile(raw) {
  var s = ig_cleanLink_(raw);
  if (!s) return { ok: false, error: 'Empty username.' };
  var user = '';
  var m = s.match(/^(?:https?:\/\/)?(?:www\.|m\.)?instagram\.com\/([A-Za-z0-9._]{1,30})\/?(?:[?#].*)?$/i);
  if (m) user = m[1];
  else if (/^@?[A-Za-z0-9._]{1,30}$/.test(s)) user = s.replace(/^@/, '');
  else return { ok: false, error: 'Not a username or instagram.com profile link: ' + s };
  user = user.toLowerCase();
  if (IG_RESERVED_.indexOf(user) >= 0) return { ok: false, error: 'Not a profile link: ' + s };
  return { ok: true, username: user, url: 'https://www.instagram.com/' + user + '/' };
}
