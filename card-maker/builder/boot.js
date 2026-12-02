/* Wedding Card Maker — start-up checks (UI-1, SPEC §11).
   A classic script (not a module) that runs first, in any browser, before builder/app.js:
   • opened as a file (file:)            → "Open this page from its web address (not as a file)"
   • an in-app browser (UA has FBAN, FBAV, Instagram or Line)
                                          → "Open this page in Chrome or Safari so your work is
                                            saved", with "Copy link" and "Continue here anyway"
   • no ES-module support                 → "Please use a newer browser"
   • the app's modules fail to load or run → "This page could not start."
   • nothing at all after 15 s (app.css shows the box by itself) → "Still loading…" (slow internet)
   The messages are in index.html (#bootFail; [data-boot] lists the reasons each part belongs to);
   this script only picks one. builder/app.js hides #bootFail when it starts, unless a reason is
   set here. "Reload the page" reloads the same address.
   It also switches the Google Fonts stylesheet (media="print", so it never blocks the page) to
   all screens once it has arrived.
   A private link (?edit=<slug>#key=<key>) is taken out of the address bar AT ONCE, before the app's
   modules and the designs load (on a slow phone that takes seconds, and a screenshot or "share this
   page" meanwhile would show the key): the link is kept in memory only, as window.wcmEditLink, for
   the app's start-up hook (open-card.js), which takes it and clears it. "Copy link" of the in-app
   box copies the address as it was opened, key included; "Reload the page" reopens it while the
   app has not taken it yet. */
(function () {
  'use strict';
  var doc = document;

  // the address as it was opened (a private link keeps its key here, never in the address bar)
  var startHref = location.href;
  var privateLink = location.protocol !== 'file:'
    && (/[?&]edit=/.test(location.search || '') || /[?&]key=/.test(location.search || '') || /key(?:=|%3[Dd])/.test(location.hash || ''));
  if (privateLink) {
    try {
      Object.defineProperty(window, 'wcmEditLink', { value: startHref, writable: true, configurable: true, enumerable: false });
      history.replaceState(null, '', location.pathname);
    } catch (e) { /* the app's start-up takes it out a moment later */ }
  }

  // the heading fonts: applied once they are here, never waited for
  var fonts = doc.getElementById('fontCss');
  if (fonts) {
    var useFonts = function () { fonts.media = 'all'; };
    if (fonts.sheet) useFonts();
    else fonts.addEventListener('load', useFonts);
  }

  var box = doc.getElementById('bootFail');
  if (!box) return;

  function belongs(el, reason) {
    return (' ' + (el.getAttribute('data-boot') || '') + ' ').indexOf(' ' + reason + ' ') >= 0;
  }

  function show(reason) {
    box.setAttribute('data-reason', reason);
    var parts = box.querySelectorAll('[data-boot]');
    for (var i = 0; i < parts.length; i++) parts[i].hidden = !belongs(parts[i], reason);
    box.hidden = false;
    if ((' ' + box.className + ' ').indexOf(' is-on ') < 0) box.className += ' is-on';
    var loader = doc.getElementById('loader');
    if (loader) loader.hidden = true;
  }

  var reload = doc.getElementById('bootReload');
  if (reload) {
    reload.addEventListener('click', function () {
      // a private link the app has not taken yet is opened again (its key is needed to open the card)
      var link = typeof window.wcmEditLink === 'string' ? window.wcmEditLink : '';
      if (link) location.replace(link);
      else location.reload();
    });
  }

  function appStarted() {
    return (' ' + doc.documentElement.className + ' ').indexOf(' app-on ') >= 0;
  }

  if (location.protocol === 'file:') {
    show('file');
    return;
  }
  if (!('noModule' in doc.createElement('script'))) {
    show('old');
    return;
  }

  var ua = navigator.userAgent || '';
  if (/FBAN|FBAV|Instagram|\bLine\b/.test(ua)) {
    show('inapp');
    var link = doc.getElementById('bootLink');
    var copied = doc.getElementById('bootCopied');
    if (link) link.value = startHref;
    var copy = doc.getElementById('bootCopy');
    var stay = doc.getElementById('bootStay');
    var done = function () { if (copied) copied.hidden = false; };
    var fallback = function () {
      if (!link) return;
      link.focus();
      link.select();
      try {
        if (doc.execCommand('copy')) done();
      } catch (e) { /* the link stays selected so it can be copied by hand */ }
    };
    if (copy) {
      copy.addEventListener('click', function () {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          // the address as it was opened: a private link's key is no longer in the address bar
          navigator.clipboard.writeText(link ? link.value : startHref).then(done, fallback);
        } else {
          fallback();
        }
      });
    }
    if (stay) {
      stay.addEventListener('click', function () {
        box.hidden = true;
        box.removeAttribute('data-reason');
      });
    }
  }

  // the app's modules could not be loaded or run: say so at once instead of a blank page
  window.addEventListener('error', function (e) {
    if (appStarted() || box.getAttribute('data-reason')) return;
    var t = e && e.target;
    var scriptFailed = t && t.tagName === 'SCRIPT';
    var runFailed = typeof ErrorEvent !== 'undefined' && e instanceof ErrorEvent;
    if (scriptFailed || runFailed) show('fail');
  }, true);
}());
