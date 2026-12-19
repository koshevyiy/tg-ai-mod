// Вспомогательные функции (чистые, без Electron)
function stripTags(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

// Разбор выдачи html.duckduckgo.com
function parseDdg(html, limit = 6) {
  const out = [];
  const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a[^>]*class="result__a"|$)/g;
  let m;
  while ((m = re.exec(html)) && out.length < limit) {
    let url = m[1].replace(/&amp;/g, '&');
    const u = url.match(/uddg=([^&]+)/);
    if (u) url = decodeURIComponent(u[1]);
    if (url.startsWith('//')) url = 'https:' + url;
    const sn = m[3].match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/);
    out.push({ title: stripTags(m[2]), url, snippet: sn ? stripTags(sn[1]) : '' });
  }
  return out;
}

// Текст страницы для чтения моделью
function htmlToText(html, max = 6000) {
  const t = String(html)
    .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|h\d|br|tr)>/gi, '\n');
  return stripTags(t.replace(/\n/g, ' ¶ ')).replace(/\s*¶\s*/g, '\n').trim().slice(0, max);
}

function hexRgb(h) {
  const m = /^#?([0-9a-f]{6})$/i.exec(h || '');
  if (!m) return '255,126,182';
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].join(',');
}

module.exports = { stripTags, parseDdg, htmlToText, hexRgb };
