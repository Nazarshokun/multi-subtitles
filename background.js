// Fallback downloader: used when the Netflix page itself cannot fetch a subtitle file (CORS).
// Only Netflix subtitle servers are allowed, so a web page cannot use the extension to fetch other addresses.
const ALLOWED_HOST = /(^|\.)nflxvideo\.net$/i;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'fetch') return false;
  let url;
  try { url = new URL(msg.url); } catch (e) { return false; }
  let fromNetflix = false;
  try { fromNetflix = /(^|\.)netflix\.com$/i.test(new URL(sender.url || (sender.tab && sender.tab.url)).hostname); } catch (e) { /* ignore */ }
  if (url.protocol !== 'https:' || !ALLOWED_HOST.test(url.hostname) || !fromNetflix) {
    sendResponse({ error: 'Address not allowed' });
    return false;
  }
  fetch(url.href, { credentials: 'omit' })
    .then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    })
    .then(text => sendResponse({ text }), err => sendResponse({ error: String((err && err.message) || err) }));
  return true;
});
