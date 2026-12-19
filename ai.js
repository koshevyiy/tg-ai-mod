// Нейросети: локальная Ollama, любой сервис в формате OpenAI и Claude (Anthropic).
// Здесь только запросы, без Electron и без хранения ключей.
//
// Общий вид сообщений внутри мода:
//   { role: 'user', content }
//   { role: 'assistant', content, tool_calls: [{ id, function: { name, arguments }, extra }], raw }
//   { role: 'tool', tool_call_id, tool_name, content }

const PRESETS = {
  ollama: { title: 'Ollama (на этом компьютере)', kind: 'ollama' },
  openai: { title: 'OpenAI', kind: 'openai', url: 'https://api.openai.com/v1' },
  claude: { title: 'Claude (Anthropic)', kind: 'anthropic', url: 'https://api.anthropic.com/v1' },
  gemini: { title: 'Google Gemini', kind: 'openai', url: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  openrouter: { title: 'OpenRouter', kind: 'openai', url: 'https://openrouter.ai/api/v1' },
  groq: { title: 'Groq', kind: 'openai', url: 'https://api.groq.com/openai/v1' },
  deepseek: { title: 'DeepSeek', kind: 'openai', url: 'https://api.deepseek.com' },
  mistral: { title: 'Mistral', kind: 'openai', url: 'https://api.mistral.ai/v1' },
  custom: { title: 'Другой (формат OpenAI)', kind: 'openai', url: '' },
};
const ANTHROPIC_VERSION = '2026-10-21';

// Ключ можно отправлять только по https; http — только на этот же компьютер (LM Studio и подобные)
function apiBase(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new Error('Неверный адрес API'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error('Адрес API должен начинаться с https://');
  if (u.username || u.password) throw new Error('Не пиши логин и пароль в адресе API');
  return { url: (u.origin + u.pathname).replace(/\/+$/, ''), origin: u.origin, local };
}

function headersFor(kind, key) {
  const h = { 'Content-Type': 'application/json' };
  if (kind === 'anthropic') { h['anthropic-version'] = ANTHROPIC_VERSION; if (key) h['x-api-key'] = key; } else if (key) h.Authorization = 'Bearer ' + key;
  return h;
}
const hide = (text, key) => (key ? String(text).split(key).join('•••') : String(text));
function httpError(status, text, key) {
  let msg = text;
  try { const j = JSON.parse(text); const e = Array.isArray(j) ? j[0] && j[0].error : j.error; msg = (e && (e.message || (typeof e === 'string' ? e : ''))) || j.message || text; } catch {}
  msg = hide(msg, key).replace(/\s+/g, ' ').slice(0, 300);
  const hint = { 401: 'ключ API не подошёл', 402: 'на счёте сервиса закончились деньги', 403: 'доступ запрещён', 404: 'нет такой модели или неверный адрес', 429: 'превышен лимит запросов, подожди немного', 529: 'сервис перегружен' }[status];
  return new Error(`Нейросеть ответила ошибкой ${status}${hint ? ' — ' + hint : ''}. ${msg}`);
}

const parseArgs = (a) => { if (a && typeof a === 'object') return a; try { return JSON.parse(a || '{}'); } catch { return {}; } };
let seq = 0;
const newId = () => 'call_' + Date.now().toString(36) + (seq++).toString(36);

// ---------- наши сообщения → формат сервиса ----------
function toOllama(system, messages) {
  return [{ role: 'system', content: system }, ...messages.map((m) => {
    if (m.role === 'tool') return { role: 'tool', tool_name: m.tool_name, content: m.content };
    if (m.role === 'assistant' && m.tool_calls) return { role: 'assistant', content: m.content || '', tool_calls: m.tool_calls.map((t) => ({ function: { name: t.function.name, arguments: parseArgs(t.function.arguments) } })) };
    return { role: m.role, content: m.content || '' };
  })];
}
function toOpenAI(system, messages) {
  return [{ role: 'system', content: system }, ...messages.map((m) => {
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content };
    if (m.role === 'assistant' && m.tool_calls) {
      return { role: 'assistant', content: m.content || null, tool_calls: m.tool_calls.map((t) => ({ id: t.id, type: 'function', function: { name: t.function.name, arguments: JSON.stringify(parseArgs(t.function.arguments)) }, ...(t.extra ? { extra_content: t.extra } : {}) })) };
    }
    return { role: m.role, content: m.content || '' };
  })];
}
function toAnthropic(messages) {
  const out = [];
  const lastUser = messages.map((m) => m.role).lastIndexOf('user');
  messages.forEach((m, i) => {
    if (m.role === 'tool') { // ответы на все вызовы идут одним сообщением
      const block = { type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content || '' };
      const prev = out[out.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content)) prev.content.push(block); else out.push({ role: 'user', content: [block] });
    } else if (m.role === 'assistant') {
      // внутри текущего шага блоки (вместе с размышлениями) возвращаем нетронутыми, старые — только текст и вызовы
      if (i > lastUser && m.raw && m.raw.kind === 'anthropic') { out.push({ role: 'assistant', content: m.raw.blocks }); return; }
      const c = [];
      if (m.content && m.content.trim()) c.push({ type: 'text', text: m.content });
      (m.tool_calls || []).forEach((t) => c.push({ type: 'tool_use', id: t.id, name: t.function.name, input: parseArgs(t.function.arguments) }));
      if (c.length) out.push({ role: 'assistant', content: c });
    } else if (m.content && m.content.trim()) out.push({ role: 'user', content: m.content });
  });
  return out;
}

// Модели принимают разные настройки: убираем ту, на которую сервис пожаловался, и пробуем ещё раз
function relax(body, err) {
  if (/temperature|top_p|sampling/i.test(err) && ('temperature' in body || 'top_p' in body)) { delete body.temperature; delete body.top_p; return true; }
  if (/output_config|effort/i.test(err) && body.output_config) { delete body.output_config; return true; }
  if (/thinking/i.test(err) && Array.isArray(body.messages)) {
    let n = 0;
    body.messages = body.messages.map((m) => {
      if (m.role !== 'assistant' || !Array.isArray(m.content)) return m;
      const content = m.content.filter((b) => !/thinking/.test(b.type));
      n += m.content.length - content.length;
      return { ...m, content };
    }).filter((m) => !Array.isArray(m.content) || m.content.length);
    return n > 0;
  }
  return false;
}
async function post(url, kind, key, body, signal) {
  for (let i = 0; ; i++) {
    const r = await fetch(url, { method: 'POST', headers: headersFor(kind, key), body: JSON.stringify(body), signal, redirect: 'error' }); // ключ не уйдёт по перенаправлению
    if (r.ok) return r;
    const text = await r.text();
    if (r.status === 400 && i < 3 && relax(body, text)) continue;
    throw httpError(r.status, text, key);
  }
}
async function* lines(r) {
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of r.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) yield line; }
  }
  buf = (buf + dec.decode()).trim();
  if (buf) yield buf;
}
async function* events(r) {
  for await (const l of lines(r)) {
    if (!l.startsWith('data:')) continue;
    const d = l.slice(5).trim();
    if (d === '[DONE]') return;
    let j;
    try { j = JSON.parse(d); } catch { continue; }
    yield j;
  }
}

// ---------- запрос с потоковым ответом ----------
async function chat({ kind, url, key, model, system, messages, tools, options = {}, signal, onText }) {
  const toolCalls = [];
  if (!model) throw new Error('Не выбрана модель: ⚙ → Нейросеть');
  if (kind === 'ollama') {
    const body = {
      model, messages: toOllama(system, messages), stream: true,
      think: false, // у qwen3 отключает долгие размышления перед ответом
      keep_alive: '10m',
      options: { num_ctx: 8192, ...options }, // без num_ctx длинная подсказка со стилем обрезается
    };
    if (tools && tools.length) body.tools = tools;
    const r = await fetch(url + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
    if (!r.ok) throw new Error(`Ollama ${r.status}: ${(await r.text()).slice(0, 300)}`);
    for await (const l of lines(r)) {
      const d = JSON.parse(l);
      if (d.error) throw new Error(d.error);
      if (d.message && d.message.content) onText(d.message.content);
      if (d.message && d.message.tool_calls) toolCalls.push(...d.message.tool_calls.map((t) => ({ ...t, id: t.id || newId() })));
    }
    return { toolCalls };
  }

  if (kind === 'anthropic') {
    const body = { model, max_tokens: 8000, system, messages: toAnthropic(messages), stream: true, output_config: { effort: 'low' } }; // переписка: важна скорость
    if (tools && tools.length) body.tools = tools.map((t) => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters }));
    const r = await post(url + '/messages', kind, key, body, signal);
    const blocks = [];
    let stop = '', said = false;
    for await (const e of events(r)) {
      if (e.type === 'error') throw new Error('Claude: ' + hide((e.error && e.error.message) || 'ошибка', key));
      if (e.type === 'content_block_start') { blocks[e.index] = { ...e.content_block }; if (e.content_block.type === 'tool_use') blocks[e.index].json = ''; }
      if (e.type === 'content_block_delta') {
        const b = blocks[e.index], d = e.delta;
        if (!b) continue;
        if (d.type === 'text_delta') { b.text += d.text; if (d.text) { said = true; onText(d.text); } }
        if (d.type === 'input_json_delta') b.json += d.partial_json;
        if (d.type === 'thinking_delta') b.thinking += d.thinking;
        if (d.type === 'signature_delta') b.signature = d.signature;
      }
      if (e.type === 'message_delta' && e.delta) stop = e.delta.stop_reason || stop;
    }
    const raw = blocks.filter(Boolean).map(({ json, ...b }) => (b.type === 'tool_use' ? { ...b, input: json ? parseArgs(json) : b.input || {} } : b)).filter((b) => b.type !== 'text' || b.text);
    if (stop === 'refusal') throw new Error('Claude отказался отвечать на это сообщение.');
    if (stop === 'max_tokens') { // вызов мог оборваться на середине — не выполняем
      if (!said) throw new Error('Ответ не поместился в лимит, попробуй спросить короче.');
      return { toolCalls: [] };
    }
    raw.filter((b) => b.type === 'tool_use').forEach((b) => toolCalls.push({ id: b.id, function: { name: b.name, arguments: b.input } }));
    return { toolCalls, raw: { kind, blocks: raw } };
  }

  const body = { model, messages: toOpenAI(system, messages), stream: true };
  if (Number.isFinite(options.temperature)) body.temperature = options.temperature;
  if (Number.isFinite(options.top_p)) body.top_p = options.top_p;
  if (tools && tools.length) body.tools = tools;
  const r = await post(url + '/chat/completions', kind, key, body, signal);
  const calls = [];
  for await (const e of events(r)) {
    if (e.error) throw new Error('Нейросеть: ' + hide(e.error.message || 'ошибка', key));
    const d = e.choices && e.choices[0] && e.choices[0].delta;
    if (!d) continue;
    if (typeof d.content === 'string' && d.content) onText(d.content);
    (d.tool_calls || []).forEach((t, n) => {
      const c = calls[t.index ?? n] || (calls[t.index ?? n] = { id: '', name: '', args: '' });
      if (t.id) c.id = t.id;
      if (t.function && t.function.name) c.name = t.function.name;
      if (t.function && t.function.arguments) c.args += t.function.arguments;
      if (t.extra_content) c.extra = t.extra_content; // у Gemini здесь подпись, её нужно вернуть
    });
  }
  calls.filter((c) => c && c.name).forEach((c) => toolCalls.push({ id: c.id || newId(), function: { name: c.name, arguments: parseArgs(c.args) }, ...(c.extra ? { extra: c.extra } : {}) }));
  return { toolCalls };
}

async function listModels({ kind, url, key, signal }) {
  const r = await fetch(url + '/models' + (kind === 'anthropic' ? '?limit=100' : ''), { headers: headersFor(kind, key), signal, redirect: 'error' });
  const text = await r.text();
  if (!r.ok) throw httpError(r.status, text, key);
  let d;
  try { d = JSON.parse(text); } catch { throw new Error('Сервис ответил не списком моделей: проверь адрес API'); }
  return (d.data || d.models || []).map((m) => m.id || m.name).filter(Boolean).sort();
}

module.exports = { PRESETS, apiBase, chat, listModels, toOpenAI, toAnthropic, toOllama };
