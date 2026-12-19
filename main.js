const { app, BrowserWindow, ipcMain, shell, dialog, session, safeStorage, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const net = require('net');
const dns = require('dns').promises;
const { parseDdg, htmlToText, hexRgb } = require('./lib');
const ai = require('./ai');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const PIN_URL = 'https://www.pinterest.com/pin/132434045289263432/';

const OLD_PROMPT = 'Ты полезный ассистент внутри мессенджера. Отвечай на языке пользователя, кратко и по делу.';
const defaults = {
  ollamaUrl: 'http://127.0.0.1:11434',
  model: 'qwen3:8b',
  provider: 'ollama', apiUrl: '', apiModel: '', apiAuto: false, // apiAuto: разрешить подсказки без нажатия через облачную нейросеть
  systemPrompt: 'Ты — личный помощник в моём Telegram. Говори как умный друг: живо, прямо, по делу, на языке вопроса. Сначала суть, потом детали, если они нужны. Без вступлений, канцелярита и повторов. Не знаешь — так и скажи или поищи, но не выдумывай. Если просьбу можно понять по-разному, задай один короткий вопрос.',
  persona: '', quickText: '', tgSkin: true, keepEdits: true, theme: 'dark', heroFile: '', sideOpen: true,
  autoSuggest: true,
  accent: '#ff7eb6', accentNoir: '#e3073f', look: 'noir',
  bgDim: 45,
  bgFile: 'default', // 'default' — картинка из assets, '' — без картинки, иначе файл пользователя
  ghost: false, ghostRead: true, ghostTyping: true, ghostOnline: true, ghostIdle: false,
  keepDeleted: true, keepOwnDeleted: false, learnStyle: true,
  protect: true, allowHosts: '',
  gcalClientId: '', notesChat: 'Избранное', notesOnEvent: true,
};
const CFG_KEYS = new Set(Object.keys(defaults));
const ud = () => app.getPath('userData');
const cfgPath = () => path.join(ud(), 'ai-config.json');
let cfgCache = null;
const loadCfg = () => {
  if (!cfgCache) {
    try { cfgCache = { ...defaults, ...JSON.parse(fs.readFileSync(cfgPath(), 'utf8')) }; }
    catch { cfgCache = { ...defaults }; }
    if (cfgCache.systemPrompt === OLD_PROMPT) cfgCache.systemPrompt = defaults.systemPrompt; // старый стандартный промпт → новый
  }
  return { ...cfgCache };
};
const saveCfg = (c) => { cfgCache = { ...c }; fs.writeFileSync(cfgPath(), JSON.stringify(c, null, 2)); };
let mainWin = null;
let themeSheets = 0;

// ---------- Безопасность IPC и лимиты ----------
const TRUSTED = /^https:\/\/web\.telegram\.org\//;
// команды принимаем только от главного кадра нашего окна и только со страницы Telegram
const trusted = (e) => !!mainWin && !mainWin.isDestroyed() && e.sender === mainWin.webContents && !!e.senderFrame && !e.senderFrame.parent && TRUSTED.test(e.senderFrame.url);
function handle(ch, fn) {
  ipcMain.handle(ch, (e, ...a) => {
    if (!trusted(e)) throw new Error('Недоверенный источник запроса');
    return fn(e, ...a);
  });
}
function explainNet(err, what) {
  const code = String((err && err.cause && (err.cause.code || err.cause.message)) || (err && err.code) || '');
  const msg = String((err && err.message) || err);
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) return `${what}: не дождался ответа (таймаут)`;
  if (/ECONNREFUSED/.test(code)) return `${what}: соединение отклонено — сервис не запущен или адрес неверный`;
  if (/ENOTFOUND|EAI_AGAIN/.test(code)) return `${what}: не нашёл сервер — проверь интернет/DNS/VPN`;
  if (/ECONNRESET|UND_ERR|EPIPE/.test(code)) return `${what}: соединение оборвалось (${code})`;
  if (/CERT|SSL|TLS/i.test(code)) return `${what}: проблема с сертификатом (${code})`;
  if (msg === 'fetch failed') return `${what}: сеть недоступна (${code || 'причина не указана'})`;
  return msg;
}
const buckets = new Map();
function allow(key, max, windowMs = 60000) {
  const now = Date.now();
  const a = (buckets.get(key) || []).filter((t) => now - t < windowMs);
  if (a.length >= max) { buckets.set(key, a); return false; }
  a.push(now); buckets.set(key, a);
  return true;
}
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const x = ip.toLowerCase();
    if (x.startsWith('::ffff:')) return isPrivateIp(x.slice(7));
    return x === '::1' || x === '::' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe80');
  }
  return true;
}
async function assertPublicUrl(u) {
  const url = new URL(u);
  if (!/^https?:$/.test(url.protocol)) throw new Error('Разрешены только http/https');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) { if (isPrivateIp(host)) throw new Error('Адрес во внутренней сети запрещён'); return url; }
  const addrs = await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('Адрес во внутренней сети запрещён');
  return url;
}
// Читает ответ не больше лимита, чтобы огромная страница не съела память
async function readCapped(r, max) {
  const parts = [];
  let n = 0;
  for await (const c of r.body) { n += c.length; if (n > max) throw new Error(`Ответ больше ${Math.round(max / 1048576)} МБ`); parts.push(c); }
  return Buffer.concat(parts);
}
async function safeGet(u, opts, hops = 3) {
  let url = u;
  for (let i = 0; i <= hops; i++) {
    await assertPublicUrl(url);
    const r = await fetch(url, { ...opts, redirect: 'manual' }).catch((e) => { throw new Error(explainNet(e, 'Загрузка ' + new URL(url).hostname)); });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { url = new URL(r.headers.get('location'), url).toString(); continue; }
    return r;
  }
  throw new Error('Слишком много перенаправлений');
}

// ---------- Тема Telegram ----------
const ANIM = { mp4: 'video/mp4', webm: 'video/webm', gif: 'image/gif' };
const ANIM_MAX = 80 * 1024 * 1024;
const extOf = (f) => path.extname(f || '').slice(1).toLowerCase();
const isAnim = (f) => !!ANIM[extOf(f)];
const bgPath = (c) => (c.bgFile === 'default' ? path.join(__dirname, 'assets', 'bg.webp') : c.bgFile ? path.join(ud(), path.basename(c.bgFile)) : '');
function bgDataUrl() {
  const c = loadCfg();
  if (!c.bgFile || isAnim(c.bgFile)) return null; // анимацию показывает preload.js
  const p = bgPath(c);
  if (!fs.existsSync(p)) return null;
  const ext = path.extname(p).slice(1).toLowerCase();
  const mime = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }[ext] || 'image/jpeg';
  return `data:${mime};base64,` + fs.readFileSync(p).toString('base64');
}
const customCssPath = () => path.join(ud(), 'custom.css');

// Вид «школьная тетрадь»: белая (или тёмно-синяя) бумага в клетку, синие контуры, цветные акценты
const SKIN = {
  light: { ink: '#2f5bea', fill: '#2f5bea', deep: '#1d3da8', text: '#17307f', mute: '#5568a6', surface: '#ffffff', bg: '#f3f7ff', grid: '#d9e4ff', in: '#ffffff', out: '#dce8ff', border: '#cbd9ff', soft: '#eaf1ff', scheme: 'light' },
  dark: { ink: '#6f92ff', fill: '#3a63f0', deep: '#070d26', text: '#eaf0ff', mute: '#a3b4ea', surface: '#131e47', bg: '#0d1533', grid: '#1a2756', in: '#18244f', out: '#2746a8', border: '#2a3a78', soft: '#203070', scheme: 'dark' },
};
// Вид «Манга»: чёрное, белое и малиновое, прямые углы, потёртая бумага
const NOIR = {
  light: { pri: '#cf0639', text: '#0b0b0b', mute: '#5c5c5c', surface: '#ffffff', bg: '#f4f4f4', in: '#ffffff', out: '#0b0b0b', ink: '#0b0b0b', act: '#0b0b0b', border: '#cfcfcf', soft: '#e8e8e8', wear: [0, -11.1, -8.6], scheme: 'light' },
  dark: { pri: '#ff4d78', text: '#f1f1f1', mute: '#a6a6a6', surface: '#121212', bg: '#0b0b0b', in: '#171717', out: '#8f0a2f', ink: '#f1f1f1', act: '#b3062f', border: '#333333', soft: '#262626', wear: [1, -11.3, -8.7], scheme: 'dark' },
};
function buildNoirCss(c) {
  const k = NOIR[c.theme === 'dark' ? 'dark' : 'light'];
  const accent = /^#[0-9a-f]{6}$/i.test(c.accentNoir) ? c.accentNoir : defaults.accentNoir;
  const [rgb, fine, spot, seed, size] = [...k.wear, 7, 900];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><filter id="n" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency=".22 .3" numOctaves="4" seed="${seed}" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 ${rgb} 0 0 0 0 ${rgb} 0 0 0 0 ${rgb} 18 0 0 0 ${fine}" result="f"/><feTurbulence type="fractalNoise" baseFrequency=".006 .009" numOctaves="3" seed="${seed}" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 14 0 0 0 ${spot}" result="s"/><feComposite in="f" in2="s" operator="in"/></filter><rect width="${size}" height="${size}" filter="url(#n)" opacity=".4"/></svg>`;
  const paper = `url("data:image/svg+xml,${encodeURIComponent(svg)}") 0 0 / 900px 900px, ${k.bg}`;
  const color = (n, v) => `--${n}: ${v} !important; --${n}-rgb: ${hexRgb(v)} !important;`;
  const own = `${color('primary-color', k.pri)} ${color('surface-color', k.surface)} ${color('background-color', k.bg)} ${color('primary-text-color', k.text)} ${color('secondary-text-color', k.mute)}
  ${color('message-primary-color', k.pri)} ${color('message-out-primary-color', '#ff9db4')} ${color('message-out-background-color', k.out)}
  --message-background-color: ${k.in} !important; --message-out-status-color: rgba(255,255,255,.75) !important; --message-out-time-color: rgba(255,255,255,.75) !important;`;
  const TALK = ':not(.just-media):not(.sticker):not(.emoji-big):not(.round):not(.service):not(.is-date)';
  return `
:root, :root.night, html.night, html.night:root {
  color-scheme: ${k.scheme} !important;
  ${own} ${color('body-background-color', k.bg)}
  --light-primary-color: ${k.pri}22 !important; --light-filled-primary-color: ${k.soft} !important; --dark-primary-color: ${accent} !important;
  --light-message-background-color: ${k.soft} !important; --light-filled-message-background-color: ${k.soft} !important;
  --light-message-out-background-color: #ffffff22 !important; --light-filled-message-out-background-color: #3a3a3a !important;
  --light-secondary-text-color: ${k.text}14 !important; --light-filled-secondary-text-color: ${k.soft} !important;
  --border-color: ${k.border} !important; --secondary-color: ${k.mute} !important; --link-color: ${k.pri} !important; --saved-color: ${accent} !important;
  --input-search-background-color: ${k.soft} !important; --chat-input-background: ${k.surface} !important;
}
.chat { ${own} --chat-input-border-radius: 0px !important; --message-out-gradient-solid-color: ${k.out} !important; --message-out-gradient-display: none !important; --message-out-gradient-next-display: none !important; }
html, body, button:not(.tgico), input, textarea, [contenteditable="true"] { font-family: Arial, Helvetica, sans-serif !important; }
::selection { background: ${accent} !important; color: #fff !important; }
::-webkit-scrollbar-thumb { background: ${k.ink} !important; border-radius: 0 !important; }
#page-chats { background: ${paper} !important; }
${c.bgFile ? '' : `.bubbles { background: ${paper} !important; }`}
#column-left, #column-right { border-radius: 0 !important; box-shadow: 0 0 0 3px ${k.ink}, -8px 0 0 3px ${accent} !important; }
.sidebar-left-section, .topbar, .chat-input-wrapper, .input-search-input, .menu-horizontal-div-item, .folders-tabs-scrollable { border-radius: 0 !important; }
.chatlist-chat { border-radius: 0 !important; transition: none !important; }
.chatlist-chat .user-title { font-weight: 700 !important; }
.chatlist-chat:not(.active):hover { background: ${k.soft} !important; box-shadow: inset 6px 0 0 ${accent} !important; }
.chatlist-chat.active { background: ${k.act} !important; box-shadow: inset 8px 0 0 ${accent} !important; }
.chatlist-chat.active, .chatlist-chat.active * { color: #fff !important; }
.chatlist-chat .avatar, .chat-info .avatar, .bubbles .avatar { border-radius: 0 !important; }
.chat-info .user-title, .chat-info .peer-title { font-family: 'Arial Black', Arial, sans-serif !important; font-weight: 900 !important; text-transform: uppercase; letter-spacing: -.3px; }
.topbar { box-shadow: 0 0 0 3px ${k.ink}, 0 7px 0 3px ${accent} !important; }
.bubble:not(.service):not(.is-date) { margin-bottom: 9px !important; }
.bubble.is-group-last:not(.service):not(.is-date) { margin-bottom: 16px !important; }
.bubble-tail { display: none !important; }
.bubble${TALK} .bubble-content { border-radius: 0 !important; box-shadow: 0 0 0 2px ${k.ink} !important; }
.bubble.is-in${TALK} .bubble-content { box-shadow: 0 0 0 2px ${k.ink}, -6px 0 0 2px ${k.ink} !important; }
.bubble.is-out${TALK} { --primary-text-color: #fff !important; --primary-text-color-rgb: 255,255,255 !important; }
.bubble.is-out${TALK} .bubble-content { color: #fff !important; box-shadow: 0 0 0 2px ${k.out}, 6px 0 0 2px ${accent} !important; }
.bubble.service .bubble-content, .bubble.is-date .bubble-content { background: ${accent} !important; color: #fff !important; border-radius: 0 !important; font-weight: 700 !important; text-transform: uppercase; }
.badge.badge-primary, .dialog-subtitle-badge-unread:not(.badge-gray) { background-color: ${accent} !important; color: #fff !important; font-weight: 900 !important; border-radius: 0 !important; }
.input-search-input { box-shadow: 0 0 0 2px ${k.ink}, -6px 0 0 2px ${k.ink} !important; }
.chat-input-wrapper { box-shadow: 0 0 0 3px ${k.ink}, -8px 0 0 3px ${accent} !important; }
.btn-send { background-color: ${accent} !important; border-radius: 0 !important; box-shadow: none !important; }
`;
}
const isLight = (c) => c.tgSkin !== false && c.theme !== 'dark';
function buildColorCss() {
  const c = loadCfg();
  const accent = /^#[0-9a-f]{6}$/i.test(c.accent) ? c.accent : defaults.accent;
  if (c.tgSkin === false) return `
:root, :root.night, html.night, html.night:root {
  --primary-color: ${accent} !important;
  --primary-color-rgb: ${hexRgb(accent)} !important;
  --message-out-background-color: color-mix(in srgb, ${accent} 50%, #15151d) !important;
}
::selection { background: ${accent}66 !important; }
::-webkit-scrollbar-thumb { background: ${accent}88 !important; border-radius: 6px !important; }
`;
  if (c.look !== 'note') return buildNoirCss(c);
  const k = SKIN[c.theme === 'dark' ? 'dark' : 'light'];
  const paper = `linear-gradient(${k.grid} 1px, transparent 1px) 0 0 / 22px 22px, linear-gradient(90deg, ${k.grid} 1px, transparent 1px) 0 0 / 22px 22px, ${k.bg}`;
  const color = (n, v) => `--${n}: ${v} !important; --${n}-rgb: ${hexRgb(v)} !important;`;
  return `
:root, :root.night, html.night, html.night:root {
  color-scheme: ${k.scheme} !important;
  ${color('primary-color', k.ink)} ${color('surface-color', k.surface)} ${color('background-color', k.bg)} ${color('body-background-color', k.bg)}
  ${color('primary-text-color', k.text)} ${color('secondary-text-color', k.mute)} ${color('message-primary-color', k.ink)} ${color('message-out-primary-color', k.ink)} ${color('message-out-background-color', k.out)}
  --light-primary-color: ${k.ink}22 !important; --light-filled-primary-color: ${k.soft} !important; --dark-primary-color: ${k.fill} !important;
  --message-background-color: ${k.in} !important; --light-message-background-color: ${k.soft} !important; --light-filled-message-background-color: ${k.soft} !important;
  --light-message-out-background-color: ${k.ink}22 !important; --light-filled-message-out-background-color: ${k.soft} !important;
  --light-secondary-text-color: ${k.ink}1c !important; --light-filled-secondary-text-color: ${k.soft} !important;
  --border-color: ${k.border} !important; --secondary-color: ${k.mute} !important; --link-color: ${k.ink} !important; --saved-color: ${k.fill} !important;
  --input-search-background-color: ${k.soft} !important; --chat-input-background: ${k.surface} !important;
}
/* Telegram задаёт цвета ещё и каждому чату отдельно, прямо на .chat */
.chat {
  ${color('primary-color', k.ink)} ${color('surface-color', k.surface)} ${color('background-color', k.bg)} ${color('primary-text-color', k.text)} ${color('secondary-text-color', k.mute)}
  ${color('message-primary-color', k.ink)} ${color('message-out-primary-color', k.ink)} ${color('message-out-background-color', k.out)}
  --message-background-color: ${k.in} !important; --message-out-gradient-solid-color: ${k.out} !important; --message-out-gradient-display: none !important; --message-out-gradient-next-display: none !important;
}
/* контур и тень выступают за сообщение, поэтому между сообщениями нужен запас */
.bubble:not(.service):not(.is-date) { margin-bottom: 11px !important; }
.bubble.is-group-last:not(.service):not(.is-date) { margin-bottom: 17px !important; }
::selection { background: ${accent}88 !important; }
::-webkit-scrollbar-thumb { background: ${k.ink}99 !important; border-radius: 8px !important; }
html, body, button:not(.tgico), input, textarea, [contenteditable="true"] { font-family: 'TGM Rounded', 'Segoe UI', Roboto, system-ui, sans-serif !important; }
#page-chats { background: ${paper} !important; }
${c.bgFile ? '' : `.bubbles { background: ${paper} !important; }`}
#column-left, #column-right { box-shadow: 0 0 0 2.5px ${k.ink}, 0 6px 0 2px ${k.deep} !important; }
.chatlist-chat { border-radius: 16px !important; transition: background-color .12s ease !important; }
.chatlist-chat:not(.active):hover { background-color: ${k.soft} !important; }
.chatlist-chat.active { background: ${k.fill} !important; box-shadow: inset 0 -4px 0 ${accent} !important; }
.chatlist-chat.active, .chatlist-chat.active * { color: #fff !important; }
.bubble:not(.just-media):not(.sticker):not(.emoji-big):not(.round):not(.service):not(.is-date) .bubble-content { border-radius: 18px !important; box-shadow: 0 0 0 2px ${k.ink}, 2px 4px 0 1px ${k.ink}40 !important; }
.bubble.is-out:not(.just-media):not(.sticker):not(.emoji-big):not(.round):not(.service) .bubble-content { box-shadow: 0 0 0 2px ${k.ink}, 2px 4px 0 1px ${accent} !important; }
.bubble-tail { display: none !important; }
.bubble.service .bubble-content, .bubble.is-date .bubble-content { background: ${k.fill} !important; color: #fff !important; border-radius: 10px 3px 10px 3px !important; transform: rotate(-1deg); }
.badge.badge-primary, .dialog-subtitle-badge-unread:not(.badge-gray) { background-color: ${accent} !important; color: #14265f !important; font-weight: 800 !important; box-shadow: 0 0 0 2px ${k.surface} !important; }
.input-search-input { border-radius: 16px !important; box-shadow: 0 0 0 2px ${k.ink} !important; }
.chat-input-wrapper { box-shadow: 0 0 0 2.5px ${k.ink}, 0 5px 0 1px ${k.deep} !important; }
.btn-send { background-color: ${k.fill} !important; box-shadow: 0 0 0 2px #fff, 0 0 0 4px ${accent} !important; }
`;
}
function buildBgCss() {
  const c = loadCfg();
  const dim = Math.min(90, Math.max(0, Number(c.bgDim) || 0)) / 100;
  const bg = bgDataUrl();
  if (!bg) return '';
  const at = c.bgFile === 'default' ? '12% 30%' : 'center'; // у стандартной картинки лицо слева: в узком чате центр его обрезал бы
  const veil = `rgba(${isLight(c) ? '255,255,255' : '8,8,16'},${dim})`;
  return `
.bubbles { background-image: linear-gradient(${veil}, ${veil}), url("${bg}") !important; background-size: cover !important; background-position: ${at} !important; background-repeat: no-repeat !important; }
.chat-background { background: url("${bg}") ${at} / cover no-repeat !important; }
.chat-background-item, .chat-background canvas { opacity: 0 !important; }
`;
}
// Округлый шрифт M PLUS Rounded 1c (лицензия OFL) лежит в папке fonts; политика страницы разрешает шрифты только из data:
const FONT_RANGE = {
  cyrillic: 'U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116',
  // без U+2026: многоточие в этом шрифте японское, по центру строки
  latin: 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-2025, U+2027-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215',
};
let fontCss = null;
function buildFontCss() {
  if (fontCss === null) {
    let css = '';
    for (const sub of Object.keys(FONT_RANGE)) for (const w of [500, 700, 800]) {
      const data = fs.readFileSync(path.join(__dirname, 'fonts', `rounded-${sub}-${w}.woff2`)).toString('base64');
      css += `@font-face { font-family: 'TGM Rounded'; font-weight: ${w === 500 ? '100 500' : w === 700 ? '501 700' : '701 900'}; font-display: swap; src: url(data:font/woff2;base64,${data}) format('woff2'); unicode-range: ${FONT_RANGE[sub]}; }\n`;
    }
    fontCss = css;
  }
  return fontCss;
}
function buildCustomCss() { try { return fs.readFileSync(customCssPath(), 'utf8'); } catch { return ''; } }

let themeErr = '';
// Стили ставит preload.js в элементы <style>: вставленные через insertCSS с приоритетом user Electron потом не удаляет
async function applyTheme() {
  themeErr = '';
  if (!mainWin || mainWin.isDestroyed()) return { ok: false, error: 'окно закрыто' };
  const parts = {};
  for (const [name, build] of [['шрифт', buildFontCss], ['цвета', buildColorCss], ['фон', buildBgCss], ['custom.css', buildCustomCss]]) {
    try { parts[name] = build(); } catch (e) { parts[name] = ''; themeErr += `${name}: ${e.message}; `; console.error('theme', name, e); }
  }
  themeSheets = Object.values(parts).filter((x) => x.trim()).length;
  mainWin.webContents.send('theme:css', parts);
  return { ok: !themeErr, error: themeErr };
}

// Картинку уменьшаем (до 1920 px, JPEG), иначе CSS получается в десятки мегабайт и не применяется
function prepareBg(buf, ext) {
  try {
    let img = nativeImage.createFromBuffer(buf);
    if (!img.isEmpty()) {
      if (img.getSize().width > 1920) img = img.resize({ width: 1920, quality: 'better' });
      let out = img.toJPEG(82);
      if (out.length > 1.5e6) { img = img.resize({ width: 1280 }); out = img.toJPEG(75); }
      return { buf: out, ext: 'jpg' };
    }
  } catch (e) { console.error('prepareBg', e); }
  if (buf.length > 2.5e6) throw new Error('Не удалось уменьшить картинку. Сохрани её как JPG или PNG и выбери снова.');
  return { buf, ext };
}
function saveBg(buf, ext) {
  if (ANIM[ext]) { if (buf.length > ANIM_MAX) throw new Error('Файл больше 80 МБ — сожми видео или выбери покороче.'); }
  else ({ buf, ext } = prepareBg(buf, ext));
  for (const f of fs.readdirSync(ud())) if (/^bg-\d+\./.test(f)) { try { fs.unlinkSync(path.join(ud(), f)); } catch {} }
  const name = `bg-${Date.now()}.${ext}`;
  fs.writeFileSync(path.join(ud(), name), buf);
  saveCfg({ ...loadCfg(), bgFile: name });
}

async function downloadImage(url, depth = 0) {
  const r = await safeGet(url, {
    headers: { 'User-Agent': UA, Referer: 'https://www.pinterest.com/', Accept: 'image/*,text/html;q=0.8,*/*;q=0.5' },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const ct = (r.headers.get('content-type') || '').toLowerCase();
  if (ct.startsWith('image/')) {
    const buf = await readCapped(r, 15 * 1024 * 1024);
    const ext = ct.includes('png') ? 'png' : ct.includes('webp') ? 'webp' : ct.includes('gif') ? 'gif' : 'jpg';
    return { buf, ext };
  }
  if (depth > 0) throw new Error('По ссылке не картинка');
  const html = await r.text();
  const m = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
  if (!m) throw new Error('Не нашёл картинку на странице. Скопируй адрес самой картинки (ПКМ → «Копировать URL картинки») или выбери файл.');
  const img = m[1].replace(/&amp;/g, '&');
  const orig = img.replace(/\/\d+x\//, '/originals/');
  try { return await downloadImage(orig, 1); } catch { return await downloadImage(img, 1); }
}

handle('theme:apply', () => applyTheme());
handle('bg:url', async (_e, url) => {
  if (!/^https?:\/\//i.test(url)) throw new Error('Нужна ссылка, начинающаяся с http');
  const { buf, ext } = await downloadImage(url);
  saveBg(buf, ext);
  await applyTheme();
  return true;
});
handle('bg:pin', async () => {
  const { buf, ext } = await downloadImage(PIN_URL);
  saveBg(buf, ext);
  await applyTheme();
  return true;
});
handle('bg:pick', async () => {
  const r = await dialog.showOpenDialog(mainWin, {
    properties: ['openFile'],
    filters: [{ name: 'Картинка, видео или GIF', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'mp4', 'webm'] }],
  });
  if (r.canceled || !r.filePaths[0]) return false;
  const f = r.filePaths[0];
  const ext = extOf(f) || 'jpg';
  if (ANIM[ext] && fs.statSync(f).size > ANIM_MAX) throw new Error('Файл больше 80 МБ — сожми видео или выбери покороче.');
  saveBg(fs.readFileSync(f), ext);
  await applyTheme();
  return true;
});
handle('bg:clear', async () => {
  for (const f of fs.readdirSync(ud())) if (/^bg-\d+\./.test(f)) { try { fs.unlinkSync(path.join(ud(), f)); } catch {} }
  saveCfg({ ...loadCfg(), bgFile: '' });
  await applyTheme();
  return true;
});
// ---------- Персонаж на главном экране панели ----------
const clearHero = () => { for (const f of fs.readdirSync(ud())) if (/^hero-\d+\./.test(f)) { try { fs.unlinkSync(path.join(ud(), f)); } catch {} } };
handle('hero:get', () => {
  const c = loadCfg();
  const p = c.heroFile && path.join(ud(), path.basename(c.heroFile));
  if (!p || !fs.existsSync(p)) return null;
  const e = extOf(p);
  return `data:image/${e === 'jpg' ? 'jpeg' : e};base64,` + fs.readFileSync(p).toString('base64');
});
handle('buddy:get', () => { try { return 'data:image/webp;base64,' + fs.readFileSync(path.join(__dirname, 'assets', 'buddy.webp')).toString('base64'); } catch { return null; } });
handle('hero:pick', async () => {
  const r = await dialog.showOpenDialog(mainWin, { properties: ['openFile'], filters: [{ name: 'Картинка', extensions: ['png', 'webp', 'jpg', 'jpeg', 'gif'] }] });
  if (r.canceled || !r.filePaths[0]) return false;
  let ext = extOf(r.filePaths[0]), buf = fs.readFileSync(r.filePaths[0]);
  if (ext === 'jpeg') ext = 'jpg';
  if (!['png', 'webp', 'jpg', 'gif'].includes(ext)) throw new Error('Нужна картинка PNG, WebP, JPG или GIF');
  if (ext === 'png' || ext === 'jpg') { // PNG остаётся PNG, чтобы не потерять прозрачный фон
    const img = nativeImage.createFromBuffer(buf);
    if (img.isEmpty()) throw new Error('Не получилось прочитать картинку');
    const s = img.getSize();
    if (Math.max(s.width, s.height) > 1100) { const z = img.resize(s.width > s.height ? { width: 1100, quality: 'best' } : { height: 1100, quality: 'best' }); buf = ext === 'png' ? z.toPNG() : z.toJPEG(88); }
  }
  if (buf.length > 10 * 1024 * 1024) throw new Error('Картинка больше 10 МБ, выбери поменьше');
  clearHero();
  const name = `hero-${Date.now()}.${ext}`;
  fs.writeFileSync(path.join(ud(), name), buf);
  saveCfg({ ...loadCfg(), heroFile: name });
  return true;
});
handle('hero:clear', () => { clearHero(); saveCfg({ ...loadCfg(), heroFile: '' }); return true; });

handle('bg:default', async () => {
  for (const f of fs.readdirSync(ud())) if (/^bg-\d+\./.test(f)) { try { fs.unlinkSync(path.join(ud(), f)); } catch {} }
  saveCfg({ ...loadCfg(), bgFile: 'default' });
  await applyTheme();
  return true;
});
handle('css:open', async () => {
  if (!fs.existsSync(customCssPath())) {
    fs.writeFileSync(customCssPath(), '/* Твои стили для Telegram. Пример:\n.bubble .message { font-size: 15px !important; }\nПосле правки нажми «Сохранить» в настройках AI-панели. */\n');
  }
  return shell.openPath(customCssPath());
});

// ---------- Конфиг и Ollama ----------
handle('cfg:get', () => loadCfg());
handle('cfg:set', (_e, patch) => {
  const clean = {};
  for (const k of Object.keys(patch || {})) if (CFG_KEYS.has(k) && k !== 'bgFile' && k !== 'heroFile') clean[k] = patch[k];
  if (clean.ollamaUrl !== undefined && !/^https?:\/\/[^\s]+$/i.test(String(clean.ollamaUrl))) delete clean.ollamaUrl;
  if (clean.provider !== undefined && !Object.hasOwn(ai.PRESETS, clean.provider)) delete clean.provider;
  if (clean.apiUrl) clean.apiUrl = ai.apiBase(clean.apiUrl).url;
  const c = { ...loadCfg(), ...clean };
  saveCfg(c);
  return c;
});

handle('ai:models', async () => {
  const cfg = loadCfg();
  const r = await fetch(ollamaBase(cfg) + '/api/tags', { signal: AbortSignal.timeout(5000) }).catch((e) => { throw new Error(explainNet(e, 'Ollama (' + cfg.ollamaUrl + ')')); });
  const d = await r.json();
  return (d.models || []).map((m) => m.name);
});

// Ключи API: зашифрованы средствами системы и привязаны к адресу сервиса. На страницу уходит только «есть / нет»
const keysFile = () => path.join(ud(), 'api-keys.bin');
function keysLoad() { try { return JSON.parse(safeStorage.decryptString(fs.readFileSync(keysFile()))); } catch { return {}; } }
function keysSave(o) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Система не умеет шифровать данные, ключ не сохранён');
  fs.writeFileSync(keysFile(), safeStorage.encryptString(JSON.stringify(o)));
}
const ollamaBase = (cfg) => String(cfg.ollamaUrl).replace(/\/+$/, '');
function provider(cfg) { // куда и как отправлять запрос
  const p = ai.PRESETS[cfg.provider] || ai.PRESETS.ollama;
  if (p.kind === 'ollama') return { kind: 'ollama', url: ollamaBase(cfg), model: cfg.model, name: 'Ollama (' + cfg.ollamaUrl + ')' };
  const b = ai.apiBase(cfg.apiUrl || p.url);
  const key = keysLoad()[b.origin] || '';
  if (!key && !b.local) throw new Error('Не задан ключ API для ' + b.origin + ': ⚙ → Нейросеть');
  return { kind: p.kind, url: b.url, key, model: cfg.apiModel, name: p.title };
}
handle('api:presets', () => Object.entries(ai.PRESETS).map(([id, p]) => ({ id, title: p.title, url: p.url || '' })));
handle('api:hasKey', (_e, url) => { try { return !!keysLoad()[ai.apiBase(url).origin]; } catch { return false; } });
handle('api:setKey', (_e, url, key) => {
  const b = ai.apiBase(url);
  key = String(key || '').trim();
  if (!/^[\x21-\x7e]{8,500}$/.test(key)) throw new Error('Это не похоже на ключ API');
  keysSave({ ...keysLoad(), [b.origin]: key });
  return true;
});
handle('api:clearKey', (_e, url) => { const o = keysLoad(); delete o[ai.apiBase(url).origin]; keysSave(o); return true; });
handle('api:models', async () => {
  const p = provider(loadCfg());
  return ai.listModels({ ...p, signal: AbortSignal.timeout(15000) }).catch((e) => { throw new Error(explainNet(e, p.name)); });
});

const jobs = new Map();
ipcMain.on('ai:stop', (e, id) => { if (trusted(e)) jobs.get(id)?.abort(); });

const num = (v, min, max, d) => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d);
ipcMain.on('ai:start', async (e, { id, messages, tools, extraSystem, mode, options }) => {
  if (!trusted(e)) return;
  if (!allow('ai', 80)) { e.sender.send('ai:error', { id, error: 'Слишком много запросов к модели, подожди минуту' }); return; }
  const cfg = loadCfg();
  const ac = new AbortController();
  jobs.set(id, ac);
  let p = null;
  try {
    p = provider(cfg);
    const extra = String(extraSystem || '').slice(0, 12000);
    const o = options || {};
    const r = await ai.chat({
      ...p, messages, tools, signal: ac.signal,
      // mode 'reply': модель пишет от лица пользователя, роль «помощника» ей только мешает
      system: mode === 'reply' ? extra : cfg.systemPrompt + (extra ? '\n\n' + extra : ''),
      options: { temperature: num(o.temperature, 0, 1.5, 0.6), top_p: num(o.top_p, 0.1, 1, 0.9), ...(p.kind === 'ollama' ? { repeat_penalty: num(o.repeat_penalty, 0.8, 1.5, 1.1) } : {}) },
      onText: (text) => e.sender.send('ai:chunk', { id, text }),
    });
    e.sender.send('ai:done', { id, toolCalls: r.toolCalls, raw: r.raw });
  } catch (err) {
    if (err.name === 'AbortError') e.sender.send('ai:done', { id, aborted: true, toolCalls: [] });
    else {
      const m = explainNet(err, p ? p.name : 'Нейросеть');
      const hint = p && p.kind === 'ollama' && /не запущен|не нашёл сервер|сеть недоступна/.test(m) ? '\nЗапусти Ollama (иконка в трее или `ollama serve`) и проверь адрес в ⚙.' : '';
      e.sender.send('ai:error', { id, error: m + hint });
    }
  } finally {
    jobs.delete(id);
  }
});

// ---------- Интернет для нейросети ----------
handle('web:search', async (_e, q) => {
  if (!allow('search', 12)) throw new Error('Лимит поиска: подожди минуту');
  const r = await fetch('https://html.duckduckgo.com/html/?kl=ru-ru&q=' + encodeURIComponent(q), {
    headers: { 'User-Agent': UA, 'Accept-Language': 'ru,en;q=0.8' },
    signal: AbortSignal.timeout(15000),
  }).catch((e) => { throw new Error(explainNet(e, 'Поиск DuckDuckGo')); });
  const html = await r.text();
  const res = parseDdg(html, 6);
  if (!res.length) throw new Error('Поиск ничего не вернул (возможно, DuckDuckGo временно ограничил запросы)');
  return res;
});

handle('web:fetch', async (_e, url) => {
  if (!allow('fetch', 12)) throw new Error('Лимит чтения страниц: подожди минуту');
  if (!/^https?:\/\//i.test(url)) throw new Error('Нужен URL с http/https');
  const r = await safeGet(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ru,en;q=0.8' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const ct = r.headers.get('content-type') || '';
  if (!/text|json|xml/i.test(ct)) throw new Error('Это не текстовая страница (' + ct + ')');
  return htmlToText((await readCapped(r, 4e6)).toString('utf8'), 6000);
});

// ---------- Хранилища (стиль, журнал удалённых) ----------
const STORES = new Set(['style', 'deleted', 'profile', 'edits']);
const storeFile = (n) => path.join(ud(), `store-${n}.json`);
handle('store:get', (_e, name) => {
  if (!STORES.has(name)) throw new Error('Неизвестное хранилище');
  try { return JSON.parse(fs.readFileSync(storeFile(name), 'utf8')); } catch { return null; }
});
handle('store:set', (_e, name, data) => {
  if (!STORES.has(name)) throw new Error('Неизвестное хранилище');
  const s = JSON.stringify(data);
  if (s.length > (name === 'deleted' ? 25e6 : 12e6)) throw new Error('Хранилище «' + name + '» переполнено, данные не сохранены');
  fs.writeFileSync(storeFile(name), s);
  return true;
});
handle('store:clear', (_e, name) => {
  if (!STORES.has(name)) throw new Error('Неизвестное хранилище');
  try { fs.unlinkSync(storeFile(name)); } catch {}
  return true;
});

// ---------- Защита запросов ----------
const BASE_HOSTS = ['telegram.org', 't.me', 'telegram.me', 'telesco.pe', 'cdn-telegram.org', 'telegra.ph'];
const blockedHosts = new Map();
const protectedSessions = new WeakSet();
function hostOk(h, c) {
  h = String(h).toLowerCase();
  const extra = String(c.allowHosts || '').split(/[\s,;]+/).filter(Boolean).map((x) => x.toLowerCase());
  return [...BASE_HOSTS, ...extra].some((x) => h === x || h.endsWith('.' + x));
}
function installProtection(ses) {
  if (protectedSessions.has(ses)) return;
  protectedSessions.add(ses);
  ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (d, cb) => {
    let u;
    try { u = new URL(d.url); } catch { return cb({}); }
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) return cb({});
    const c = loadCfg();
    if (!c.protect || hostOk(u.hostname, c)) return cb({});
    blockedHosts.set(u.hostname, (blockedHosts.get(u.hostname) || 0) + 1);
    if (blockedHosts.size > 200) blockedHosts.delete(blockedHosts.keys().next().value);
    cb({ cancel: true });
  });
  const okPerm = ['notifications', 'media', 'clipboard-sanitized-write', 'fullscreen'];
  const fromTg = (u) => { try { return new URL(u).origin === 'https://web.telegram.org'; } catch { return false; } };
  ses.setPermissionRequestHandler((_wc, perm, cb, d) => cb(okPerm.includes(perm) && fromTg(d.requestingUrl)));
  ses.setPermissionCheckHandler((_wc, perm, origin) => okPerm.includes(perm) && fromTg(origin));
}
handle('protect:stats', () => [...blockedHosts.entries()].sort((a, b) => b[1] - a[1]));
handle('protect:allow', (_e, host) => {
  if (!/^[a-z0-9.-]{3,100}$/i.test(host)) throw new Error('Некорректный домен');
  const c = loadCfg();
  const list = String(c.allowHosts || '').split(/[\s,;]+/).filter(Boolean);
  if (!list.includes(host)) list.push(host);
  saveCfg({ ...c, allowHosts: list.join(', ') });
  blockedHosts.delete(host);
  return true;
});

// ---------- Google Календарь (OAuth для «Desktop app», PKCE, токены зашифрованы) ----------
const gcalFile = () => path.join(ud(), 'gcal.bin');
function gcalLoad() {
  try {
    const raw = fs.readFileSync(gcalFile());
    return JSON.parse(safeStorage.decryptString(raw));
  } catch { return {}; }
}
function gcalSave(obj) {
  const j = JSON.stringify(obj);
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Система не умеет шифровать данные, ключи календаря не сохранены');
  fs.writeFileSync(gcalFile(), safeStorage.encryptString(j));
}
let atok = { v: '', exp: 0 };
async function gAccess() {
  const cfg = loadCfg();
  const st = gcalLoad();
  if (!cfg.gcalClientId || !st.clientSecret || !st.refreshToken) throw new Error('Google Календарь не подключён (⚙ → Календарь)');
  if (atok.v && Date.now() < atok.exp - 60000) return atok.v;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: cfg.gcalClientId, client_secret: st.clientSecret, refresh_token: st.refreshToken, grant_type: 'refresh_token' }),
    signal: AbortSignal.timeout(15000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Google: ' + (d.error_description || d.error || r.status));
  atok = { v: d.access_token, exp: Date.now() + (d.expires_in || 3600) * 1000 };
  return atok.v;
}
async function gApi(pathq, opts = {}) {
  const t = await gAccess();
  const r = await fetch('https://www.googleapis.com/calendar/v3' + pathq, {
    ...opts,
    headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Google Calendar: ' + ((d.error && d.error.message) || r.status));
  return d;
}

handle('gcal:status', () => {
  const st = gcalLoad();
  return { hasClient: !!loadCfg().gcalClientId && !!st.clientSecret, connected: !!st.refreshToken };
});
handle('gcal:setClient', (_e, { id, secret }) => {
  if (typeof id !== 'string' || id.length > 300) throw new Error('Некорректный Client ID');
  const st = gcalLoad();
  const cfg = loadCfg();
  if (id.trim() && id.trim() !== cfg.gcalClientId) { delete st.refreshToken; atok = { v: '', exp: 0 }; }
  saveCfg({ ...cfg, gcalClientId: id.trim() });
  if (typeof secret === 'string' && secret.trim()) st.clientSecret = secret.trim();
  gcalSave(st);
  return true;
});
handle('gcal:disconnect', async () => {
  const st = gcalLoad();
  if (st.refreshToken) { try { await fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(st.refreshToken), { method: 'POST', signal: AbortSignal.timeout(8000) }); } catch {} }
  delete st.refreshToken;
  atok = { v: '', exp: 0 };
  gcalSave(st);
  return true;
});
handle('gcal:connect', async () => {
  const cfg = loadCfg();
  const st = gcalLoad();
  if (!cfg.gcalClientId || !st.clientSecret) throw new Error('Сначала сохрани Client ID и Client secret');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('hex');
  let redirect = '';
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { srv.close(); reject(new Error('Время ожидания входа вышло')); }, 180000);
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/') { res.writeHead(404); res.end(); return; }
      const c = u.searchParams.get('code');
      const ok = c && u.searchParams.get('state') === state;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<meta charset="utf-8"><body style="font-family:sans-serif;text-align:center;margin-top:20vh">' + (ok ? '✓ Готово. Можно закрыть вкладку и вернуться в TG AI Mod.' : 'Ошибка авторизации.') + '</body>');
      clearTimeout(timer);
      srv.close();
      if (ok) resolve(c); else reject(new Error(u.searchParams.get('error') || 'Авторизация отклонена'));
    });
    srv.listen(0, '127.0.0.1', () => {
      redirect = 'http://127.0.0.1:' + srv.address().port;
      const q = new URLSearchParams({
        client_id: cfg.gcalClientId, redirect_uri: redirect, response_type: 'code',
        scope: 'https://www.googleapis.com/auth/calendar.events',
        code_challenge: challenge, code_challenge_method: 'S256', state, access_type: 'offline', prompt: 'consent',
      });
      shell.openExternal('https://accounts.google.com/o/oauth2/v2/auth?' + q);
    });
  });
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: cfg.gcalClientId, client_secret: st.clientSecret, code, code_verifier: verifier, redirect_uri: redirect, grant_type: 'authorization_code' }),
    signal: AbortSignal.timeout(15000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.refresh_token) throw new Error('Google: ' + (d.error_description || d.error || 'не выдан refresh_token'));
  st.refreshToken = d.refresh_token;
  gcalSave(st);
  atok = { v: d.access_token, exp: Date.now() + (d.expires_in || 3600) * 1000 };
  return true;
});
handle('gcal:list', async (_e, { from, to }) => {
  const f = new Date(from), t = new Date(to);
  if (isNaN(f) || isNaN(t)) throw new Error('Некорректные даты');
  const q = new URLSearchParams({ timeMin: f.toISOString(), timeMax: t.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '50' });
  const d = await gApi('/calendars/primary/events?' + q);
  return (d.items || []).filter((e) => e.status !== 'cancelled' && e.start).map((e) => ({
    id: e.id, title: e.summary || '(без названия)',
    start: e.start.dateTime || e.start.date, end: e.end ? (e.end.dateTime || e.end.date) : (e.start.dateTime || e.start.date),
    allDay: !e.start.dateTime, location: e.location || '',
  }));
});
handle('gcal:add', async (_e, ev) => {
  if (!allow('gcaladd', 10)) throw new Error('Слишком много добавлений подряд, подожди минуту');
  const re = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
  if (!ev || typeof ev.title !== 'string' || !ev.title.trim() || ev.title.length > 200) throw new Error('Некорректное название');
  if (!re.test(ev.start) || !re.test(ev.end)) throw new Error('Некорректное время');
  const fix = (x) => (x.length === 16 ? x + ':00' : x);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const body = {
    summary: ev.title.trim(),
    description: String(ev.description || '').slice(0, 2000),
    location: String(ev.location || '').slice(0, 300),
    start: { dateTime: fix(ev.start), timeZone: tz },
    end: { dateTime: fix(ev.end), timeZone: tz },
  };
  const d = await gApi('/calendars/primary/events', { method: 'POST', body: JSON.stringify(body) });
  return { link: d.htmlLink || '' };
});

// ---------- Диагностика ----------
handle('theme:bg', () => bgDataUrl());
handle('theme:anim', () => {
  const c = loadCfg();
  if (!isAnim(c.bgFile)) return null;
  const p = path.join(ud(), path.basename(c.bgFile));
  return fs.existsSync(p) ? { mime: ANIM[extOf(p)], data: fs.readFileSync(p) } : null;
});
handle('theme:status', () => {
  const c = loadCfg();
  let bgBytes = 0;
  if (c.bgFile) { try { bgBytes = fs.statSync(bgPath(c)).size; } catch {} }
  return { sheets: themeSheets, bgFile: c.bgFile || '', bgBytes, error: themeErr };
});
handle('ai:ping', async () => {
  const cfg = loadCfg();
  let p;
  try { p = provider(cfg); } catch (e) { return '✗ ' + e.message; }
  if (p.kind !== 'ollama') {
    const t = Date.now();
    let text = '';
    try { await ai.chat({ ...p, system: 'Отвечай одним словом.', messages: [{ role: 'user', content: 'Ответь одним словом: ок' }], signal: AbortSignal.timeout(40000), onText: (x) => { text += x; } }); } catch (e) { return '✗ ' + explainNet(e, p.name); }
    return `✓ ${p.name}, модель «${p.model}» отвечает за ${((Date.now() - t) / 1000).toFixed(1)} с: ${text.trim().slice(0, 60)}`;
  }
  const base = p.url;
  try {
    const v = await fetch(base + '/api/version', { signal: AbortSignal.timeout(5000) }).then((r) => r.json());
    const t = await fetch(base + '/api/tags', { signal: AbortSignal.timeout(5000) }).then((r) => r.json());
    const names = (t.models || []).map((m) => m.name);
    return `✓ Ollama ${v.version} отвечает по адресу ${base}.\nМодели: ${names.join(', ') || 'нет'}.\n` +
      (names.includes(cfg.model) ? `Выбранная модель «${cfg.model}» установлена ✓` : `⚠ Модели «${cfg.model}» нет в списке — выбери установленную в ⚙ или выполни: ollama pull ${cfg.model}`);
  } catch (e) {
    return '✗ ' + explainNet(e, 'Ollama (' + base + ')') + '\nЗапусти Ollama (значок в трее или команда `ollama serve`) и проверь адрес в ⚙.';
  }
});

// ---------- Окно ----------
function createWindow() {
  installProtection(session.fromPartition('persist:tg'));
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    title: 'TG AI Mod',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      partition: 'persist:tg',
      contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false,
    },
  });
  mainWin = win;
  const ua = win.webContents.getUserAgent().replace(/\s?Electron\/\S+/, '').replace(/\s?tg-ai-mod\/\S+/, '');
  win.webContents.setUserAgent(ua);
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  const guardNav = (e, url) => {
    try {
      const u = new URL(url);
      if (u.origin !== 'https://web.telegram.org') { e.preventDefault(); if (/^https?:$/.test(u.protocol)) shell.openExternal(url); }
    } catch { e.preventDefault(); }
  };
  win.webContents.on('will-navigate', guardNav);
  win.webContents.on('will-redirect', (e, url, _inPlace, isMainFrame) => { if (isMainFrame) guardNav(e, url); });
  win.webContents.on('dom-ready', () => applyTheme());
  win.loadURL('https://web.telegram.org/k/');
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
