/* Script for send.html — builds a personal link and WhatsApp message for one guest.
   Everything card-specific comes from config.js (window.WEDDING) and from the
   address this page is opened at. */
(function () {
  'use strict';
  var W = window.WEDDING || {};
  var $ = function (id) { return document.getElementById(id); };
  // the invitation's address, wherever this page happens to be hosted
  var BASE = new URL('./', location.href).href;
  var DEFAULT = W.whatsappMessage || 'Namaste {name},\n\nYou are invited:\n{link}';
  var LABEL = W.guestLabel || 'A special invitation for';
  var couple = W.couple || {};
  var NAMES = [couple.first && couple.first.name, couple.second && couple.second.name].filter(Boolean).join(' & ');
  // each card remembers its own edited wording (keyed by the card's address on this device)
  var KEY = 'wcm-message:' + location.pathname.replace(/[^\/]*$/, '');

  // make it obvious which card this page sends
  var SIDE = { bride: "From the bride's family", groom: "From the groom's family" }[W.side] || 'For the family';
  if ($('side')) $('side').textContent = SIDE;
  if ($('whose')) $('whose').textContent = NAMES;
  if (NAMES) document.title = 'Send invitations — ' + NAMES;

  var nameEl = $('name'), phoneEl = $('phone'), msgEl = $('msg');

  /* ---------- phone numbers as people type them ('98765 43210', '+91-98765-43210', '098765 43210') ----------
     Same rules as the builder (SPEC §5.6): digits only; '+' or '00' = already international; otherwise one
     leading 0 is dropped and the card's country code is added when the length matches that country. */
  var PHONE = { '91': 10, '977': 10, '880': 10, '94': 9, '971': 9, '968': 8, '966': 9, '974': 8, '965': 8,
                '65': 8, '60': null, '44': 10, '1': 10, '61': 9 };
  var CODE = /^[0-9]{1,4}$/.test(String(W.phoneCode || '')) ? String(W.phoneCode) : '91';
  var NAT = Object.prototype.hasOwnProperty.call(PHONE, CODE) ? PHONE[CODE] : null;
  function normalizePhone(input) {
    var v = String(input || '').replace(/[\s\-.()]/g, '');
    if (!v) return { ok: false, empty: true, digits: '' };
    var intl = false;
    if (v.charAt(0) === '+') { intl = true; v = v.slice(1); }
    if (!/^[0-9]+$/.test(v)) return { ok: false, digits: '' };
    if (!intl && v.slice(0, 2) === '00') { intl = true; v = v.slice(2); }
    if (!intl) {
      if (v.charAt(0) === '0') v = v.slice(1);
      if (NAT) {
        if (v.length === NAT) v = CODE + v;
        else if (!(v.length === CODE.length + NAT && v.indexOf(CODE) === 0)) return { ok: false, digits: '' };
      } else {
        v = CODE + v;
      }
    }
    return v.length >= 8 && v.length <= 15 ? { ok: true, digits: v } : { ok: false, digits: '' };
  }
  if ($('phoneHint')) {
    $('phoneHint').textContent = NAT
      ? 'A ' + NAT + '-digit mobile number is fine (+' + CODE + ' is added for you). Leave it empty to choose the chat inside WhatsApp.'
      : 'Type the number with + and the country code, or leave it empty to choose the chat inside WhatsApp.';
  }
  var BAD = 'Please check the number' + (NAT === 10 ? ' — 10 digits, like 98765 43210,' : NAT ? ' — ' + NAT + ' digits,' : '') +
    ' or type it with + and the country code.';

  // same tidy-up the invitation applies to the name
  function cleanName(v) {
    return String(v || '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  }
  function linkFor(name) { return name ? BASE + '?to=' + encodeURIComponent(name) : BASE; }
  function fill(tpl, name, link) {
    if (tpl.indexOf('{link}') < 0) tpl = tpl.replace(/\s+$/, '') + '\n\n{link}';   // the link is never lost
    return tpl
      .replace(/ ?\{name\}/g, function (m) { return name ? (m.charAt(0) === ' ' ? ' ' : '') + name : ''; })
      .replace(/\{link\}/g, link);
  }
  // the edited wording is stored with the card message it was based on ({v, base}), so a changed card can offer its new message
  function load() {
    var raw = '';
    try { raw = localStorage.getItem(KEY) || ''; } catch (e) { return null; }
    if (!raw) return null;
    try {
      var o = JSON.parse(raw);
      if (o && typeof o.v === 'string') return { v: o.v, base: typeof o.base === 'string' ? o.base : '' };
    } catch (e) { /* older plain-text value */ }
    return { v: raw, base: '' };
  }
  function save(v) {
    try {
      if (v === DEFAULT) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, JSON.stringify({ v: v, base: DEFAULT }));
    } catch (e) { /* private mode: wording is simply not remembered */ }
  }
  function say(t) {
    $('status').textContent = t;
    clearTimeout(say.t);
    say.t = setTimeout(function () { $('status').textContent = ''; }, 2600);
  }
  function fallbackCopy(text, done) {
    var t = document.createElement('textarea');
    t.value = text;
    t.setAttribute('readonly', '');
    t.style.position = 'fixed';
    t.style.opacity = '0';
    document.body.appendChild(t);
    t.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    t.remove();
    say(ok ? done : 'Could not copy — press and hold the text to copy it.');
  }
  function copy(text, done) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { say(done); }, function () { fallbackCopy(text, done); });
    } else {
      fallbackCopy(text, done);
    }
  }

  var current = { name: '', link: BASE, text: '' };
  function update() {
    var name = cleanName(nameEl.value);
    var link = linkFor(name);
    var text = fill(msgEl.value, name, link);
    current = { name: name, link: link, text: text };
    $('coverPreview').textContent = name ? LABEL + ' — ' + name : 'no name (the standard cover)';
    $('out').textContent = text;
    var ph = normalizePhone(phoneEl.value);
    $('phoneBad').hidden = ph.ok || !!ph.empty;
    $('phoneBad').textContent = ph.ok || ph.empty ? '' : BAD;
    $('wa').href = 'https://wa.me/' + (ph.ok ? ph.digits : '') + '?text=' + encodeURIComponent(text);
    $('open').href = link;
  }

  var saved = load();
  msgEl.value = saved && saved.v ? saved.v : DEFAULT;
  if (saved && saved.v && saved.v !== DEFAULT && saved.base !== DEFAULT) $('changed').hidden = false;
  $('useNew').addEventListener('click', function () {
    msgEl.value = DEFAULT; save(DEFAULT); $('changed').hidden = true; update(); say('Using the new message.');
  });
  nameEl.addEventListener('input', update);
  phoneEl.addEventListener('input', update);
  msgEl.addEventListener('input', function () { save(msgEl.value); $('changed').hidden = true; update(); });
  $('reset').addEventListener('click', function () { msgEl.value = DEFAULT; save(DEFAULT); $('changed').hidden = true; update(); say('Wording reset.'); });
  $('copyMsg').addEventListener('click', function () { copy(current.text, 'Message copied.'); });
  $('copyLink').addEventListener('click', function () { copy(current.link, 'Link copied.'); });
  update();
})();
