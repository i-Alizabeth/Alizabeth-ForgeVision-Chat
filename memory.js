/**
 * A.FVision 长期记忆
 *
 * 参照 @tr1v3r/dsh-ltm 的核心机制，用零依赖原生 JS 重写：
 *   - 结构化记忆：正文 / 标签 / 置顶 / revision / 复核时间
 *   - 中文感知分词检索（CJK 二元分词 + 相关度）
 *   - 写入时近似重复检测
 *   - 每轮自动召回，拼进 system prompt
 *   - 给模型提供 memory_* 工具
 *
 * 桌面端（有本地服务）存 data/memory.json；网页 / 安卓走 IndexedDB。
 */

const DB_NAME = 'forgevision-memory';
const STORE = 'memories';
const MAX_TEXT_CHARS = 2000;
const RECALL_RECENT = 10;
const RECALL_MAX_CHARS = 2000;
const STALE_AFTER_MS = 90 * 24 * 60 * 60 * 1000;
const DEDUPE_JACCARD = 0.8;
const DEDUPE_COSINE = 0.92;

let backend = 'local';
let getToken = () => '';

/* ------------------------------------------------------------------ */
/* 错误 / 小工具                                                        */
/* ------------------------------------------------------------------ */

class MemoryError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
    this.detail = { code, ...extra };
  }
}

function normalizeTags(input) {
  const raw = Array.isArray(input) ? input : String(input || '').split(/[\s,，;；]+/);
  const out = [];
  for (const part of raw) {
    for (const piece of String(part ?? '').split(/[\s,，;；]+/)) {
      const tag = piece.trim().replace(/^#/, '').toLowerCase().slice(0, 40);
      if (tag && !out.includes(tag)) out.push(tag);
    }
  }
  return out.slice(0, 16);
}

function normalizeText(input, op = 'memory_write') {
  const text = String(input ?? '').trim();
  if (!text) throw new MemoryError('MEMORY_INVALID_ARGUMENT', `${op}: text 不能为空`);
  if (text.length > MAX_TEXT_CHARS) {
    throw new MemoryError(
      'MEMORY_INVALID_ARGUMENT',
      `${op}: text 有 ${text.length} 字，超过 ${MAX_TEXT_CHARS} 字上限`,
    );
  }
  return text;
}

export function isStale(record, now = Date.now()) {
  const t = Number(record.lastConfirmedAt || record.updatedAt || record.createdAt || 0);
  return now - t > STALE_AFTER_MS;
}

function publicRecord(record) {
  return {
    id: record.id,
    text: record.text,
    tags: record.tags,
    scope: '',
    pinned: record.pinned,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastConfirmedAt: record.lastConfirmedAt,
    revision: record.revision,
  };
}

function cleanRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = Number(raw.id);
  if (!Number.isInteger(id) || id < 1) return null;
  const text = String(raw.text ?? '').trim().slice(0, MAX_TEXT_CHARS);
  if (!text) return null;
  const now = Date.now();
  const createdAt = Number(raw.createdAt) > 0 ? Number(raw.createdAt) : now;
  const updatedAt = Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : createdAt;
  const lastConfirmedAt =
    Number(raw.lastConfirmedAt) > 0 ? Number(raw.lastConfirmedAt) : updatedAt;
  const revision =
    Number.isInteger(Number(raw.revision)) && Number(raw.revision) > 0 ? Number(raw.revision) : 1;
  return {
    id,
    text,
    tags: normalizeTags(raw.tags),
    scope: '',
    pinned: Boolean(raw.pinned),
    createdAt,
    updatedAt,
    lastConfirmedAt,
    revision,
  };
}

/* ------------------------------------------------------------------ */
/* 后端：server（JSON 文件）/ local（IndexedDB）                         */
/* ------------------------------------------------------------------ */

export function configureMemory(mode, tokenGetter) {
  backend = mode === 'server' ? 'server' : 'local';
  if (typeof tokenGetter === 'function') getToken = tokenGetter;
}

function authHeaders(extra = {}) {
  const token = getToken();
  return token ? { ...extra, 'x-afv-session': token } : extra;
}

let memDbPromise = null;

function openMemDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前环境不支持 IndexedDB'));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('打开记忆库失败'));
  });
}

function memDb() {
  if (!memDbPromise) {
    memDbPromise = openMemDb().catch((err) => {
      memDbPromise = null;
      throw err;
    });
  }
  return memDbPromise;
}

async function idbList() {
  const db = await memDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error || new Error('读取记忆失败'));
  });
}

async function idbPut(record) {
  const db = await memDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(record);
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error || new Error('保存记忆失败'));
  });
}

async function idbDelete(id) {
  const db = await memDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('删除记忆失败'));
  });
}

async function serverList() {
  const res = await fetch('/api/memory', { headers: authHeaders() });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || '读取记忆失败');
  }
  const data = await res.json();
  return Array.isArray(data.records) ? data.records : [];
}

async function serverPut(record) {
  const res = await fetch(`/api/memory/${record.id}`, {
    method: 'PUT',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(record),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || '保存记忆失败');
  }
  return record;
}

async function serverDelete(id) {
  const res = await fetch(`/api/memory/${id}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || '删除记忆失败');
  }
}

async function storeList() {
  let rows;
  if (backend === 'server') rows = await serverList();
  else rows = await idbList();
  return (Array.isArray(rows) ? rows : []).map(cleanRecord).filter(Boolean);
}

async function storePut(record) {
  if (backend === 'server') return serverPut(record);
  return idbPut(record);
}

async function storeRemove(id) {
  if (backend === 'server') return serverDelete(id);
  return idbDelete(id);
}

/* ------------------------------------------------------------------ */
/* 检索 / 去重                                                          */
/* ------------------------------------------------------------------ */

function tokenize(text) {
  const s = String(text || '').toLowerCase().normalize('NFKC');
  const tokens = [];

  const latin = s.match(/[a-z0-9_]+/g) || [];
  for (const word of latin) {
    if (word.length > 1) tokens.push(word);
  }

  const cjk = s.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) || [];
  for (const run of cjk) {
    if (run.length === 1) {
      tokens.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) tokens.push(run.slice(i, i + 2));
    }
  }
  return tokens;
}

function searchScore(query, record) {
  const qTokens = [...new Set(tokenize(query))];
  if (!qTokens.length) return 0;
  const docTokens = new Set(tokenize(`${record.text} ${record.tags.join(' ')}`));
  let hit = 0;
  for (const token of qTokens) if (docTokens.has(token)) hit += 1;
  const coverage = hit / qTokens.length;
  const q = String(query || '').trim().toLowerCase();
  const direct = q && record.text.toLowerCase().includes(q) ? 1 : 0;
  const tagHit = q && record.tags.some((tag) => tag.includes(q)) ? 0.15 : 0;
  return Number((coverage + direct * 0.5 + tagHit).toFixed(4));
}

function searchRows(rows, query, limit = 10) {
  const max = Math.max(1, Math.min(Number(limit) || 10, 50));
  return rows
    .map((record) => ({ record, score: searchScore(query, record) }))
    .filter((hit) => hit.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.record.pinned) - Number(a.record.pinned) ||
        b.record.updatedAt - a.record.updatedAt,
    )
    .slice(0, max)
    .map((hit) => ({ ...publicRecord(hit.record), score: hit.score }));
}

function charGrams(text) {
  const s = String(text || '').toLowerCase().replace(/\s+/g, '');
  const map = new Map();
  if (s.length < 2) {
    if (s) map.set(s, 1);
    return map;
  }
  for (let i = 0; i < s.length - 1; i += 1) {
    const gram = s.slice(i, i + 2);
    map.set(gram, (map.get(gram) || 0) + 1);
  }
  return map;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const key of a.keys()) if (b.has(key)) inter += 1;
  const union = a.size + b.size - inter;
  return union ? inter / union : 0;
}

function cosine(a, b) {
  if (!a.size || !b.size) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [key, va] of a) {
    na += va * va;
    const vb = b.get(key);
    if (vb) dot += va * vb;
  }
  for (const vb of b.values()) nb += vb * vb;
  return dot ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

function findDuplicates(text, rows) {
  const target = charGrams(text);
  const hits = [];
  for (const record of rows) {
    const grams = charGrams(record.text);
    const j = jaccard(target, grams);
    const c = cosine(target, grams);
    if (j >= DEDUPE_JACCARD || c >= DEDUPE_COSINE) {
      hits.push({
        id: record.id,
        text: record.text,
        tags: record.tags,
        scope: '',
        similarity: Number(Math.max(j, c).toFixed(3)),
        measure: j >= DEDUPE_JACCARD ? 'jaccard' : 'cosine',
        revision: record.revision,
      });
    }
  }
  return hits.sort((a, b) => b.similarity - a.similarity);
}

/* ------------------------------------------------------------------ */
/* 对外 API                                                            */
/* ------------------------------------------------------------------ */

export async function memoryList(filter = {}) {
  let rows = await storeList();
  const tags = normalizeTags(filter.tags);
  if (tags.length) rows = rows.filter((r) => tags.every((tag) => r.tags.includes(tag)));
  if (typeof filter.stale === 'boolean') {
    rows = rows.filter((r) => isStale(r) === filter.stale);
  }
  rows.sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      b.updatedAt - a.updatedAt ||
      b.id - a.id,
  );
  const limit = Number(filter.limit);
  if (Number.isFinite(limit) && limit > 0) rows = rows.slice(0, Math.min(limit, 50));
  return rows.map(publicRecord);
}

export async function memorySearch(query, limit = 10) {
  const rows = await storeList();
  return searchRows(rows, query, limit);
}

export async function memoryWrite(input = {}) {
  const text = normalizeText(input.text, 'memory_write');
  const tags = normalizeTags(input.tags);
  const pinned = Boolean(input.pinned);
  const force = Boolean(input.force);
  const rows = await storeList();

  if (!force) {
    const dedupeHits = findDuplicates(text, rows);
    if (dedupeHits.length) return { written: false, dedupeHits };
  }

  const id = rows.reduce((max, r) => Math.max(max, r.id), 0) + 1;
  const now = Date.now();
  const record = {
    id,
    text,
    tags,
    scope: '',
    pinned,
    createdAt: now,
    updatedAt: now,
    lastConfirmedAt: now,
    revision: 1,
  };
  await storePut(record);
  return { written: true, record: publicRecord(record), dedupeHits: [] };
}

function findRecord(rows, id, operation) {
  const num = Number(id);
  if (!Number.isInteger(num)) {
    throw new MemoryError('MEMORY_INVALID_ARGUMENT', `${operation}: id 必须是整数`, {
      operation,
      id: num,
    });
  }
  const record = rows.find((r) => r.id === num);
  if (!record) {
    throw new MemoryError('MEMORY_NOT_FOUND', `${operation}: 没有记忆 #${num}`, {
      operation,
      id: num,
    });
  }
  return record;
}

function checkRevision(record, expectedRevision, operation) {
  if (expectedRevision === undefined || expectedRevision === null) return;
  const expected = Number(expectedRevision);
  if (record.revision !== expected) {
    throw new MemoryError(
      'MEMORY_REVISION_CONFLICT',
      `${operation}: 记忆 #${record.id} 当前是 rev ${record.revision}（期望 ${expectedRevision}）`,
      {
        operation,
        id: record.id,
        expectedRevision: expected,
        currentRevision: record.revision,
      },
    );
  }
}

export async function memoryUpdate(id, patch = {}, expectedRevision) {
  const rows = await storeList();
  const record = findRecord(rows, id, 'memory_update');
  checkRevision(record, expectedRevision, 'memory_update');

  const next = { ...record };
  if (patch.text !== undefined) next.text = normalizeText(patch.text, 'memory_update');
  if (patch.tags !== undefined) next.tags = normalizeTags(patch.tags);
  if (patch.pinned !== undefined) next.pinned = Boolean(patch.pinned);
  next.updatedAt = Date.now();
  next.revision = record.revision + 1;
  await storePut(next);
  return publicRecord(next);
}

export async function memoryConfirm(id, expectedRevision) {
  const rows = await storeList();
  const now = Date.now();
  if (id === '*') {
    for (const record of rows) {
      record.lastConfirmedAt = now;
      record.revision += 1;
      await storePut(record);
    }
    return { confirmed: rows.length };
  }
  const record = findRecord(rows, id, 'memory_confirm');
  checkRevision(record, expectedRevision, 'memory_confirm');
  record.lastConfirmedAt = now;
  record.revision += 1;
  await storePut(record);
  return { confirmed: 1, revision: record.revision };
}

export async function memoryForget(id, expectedRevision) {
  const rows = await storeList();
  const num = Number(id);
  if (!Number.isInteger(num)) {
    throw new MemoryError('MEMORY_INVALID_ARGUMENT', 'memory_forget: id 必须是整数', {
      operation: 'memory_forget',
      id: num,
    });
  }
  const record = rows.find((r) => r.id === num);
  if (!record) return { deleted: false, id: num };
  checkRevision(record, expectedRevision, 'memory_forget');
  await storeRemove(num);
  return { deleted: true, id: num, deletedRevision: record.revision };
}

export async function memoryMerge(input = {}) {
  const rows = await storeList();
  const target = findRecord(rows, input.targetId, 'memory_merge');
  checkRevision(target, input.expectedRevision, 'memory_merge');

  const rawSources = Array.isArray(input.sourceIds) ? input.sourceIds : [];
  const sourceIds = [...new Set(rawSources.map(Number))].filter(
    (id) => Number.isInteger(id) && id !== target.id,
  );
  const sources = sourceIds.map((id) => findRecord(rows, id, 'memory_merge'));

  if (Array.isArray(input.expectedSourceRevisions)) {
    for (const item of input.expectedSourceRevisions) {
      const id = Number(item?.id);
      const source = sources.find((s) => s.id === id);
      if (!source) {
        throw new MemoryError('MEMORY_INVALID_ARGUMENT', 'memory_merge: 版本声明里有未知来源', {
          operation: 'memory_merge',
          id,
        });
      }
      checkRevision(source, item.revision, 'memory_merge');
    }
  }

  const next = { ...target };
  if (input.text !== undefined) next.text = normalizeText(input.text, 'memory_merge');
  if (input.tags !== undefined) next.tags = normalizeTags(input.tags);
  if (input.tags === undefined) {
    const merged = [...target.tags];
    for (const source of sources) {
      for (const tag of source.tags) if (!merged.includes(tag)) merged.push(tag);
    }
    next.tags = merged.slice(0, 16);
  }
  next.updatedAt = Date.now();
  next.revision = target.revision + 1;
  await storePut(next);
  for (const source of sources) await storeRemove(source.id);
  return publicRecord(next);
}

export async function memoryExport() {
  return (await storeList()).map(publicRecord);
}

export async function memoryImport(list) {
  if (!Array.isArray(list)) return { imported: 0 };
  let imported = 0;
  for (const raw of list) {
    const record = cleanRecord(raw);
    if (!record) continue;
    await storePut(record);
    imported += 1;
  }
  return { imported };
}

/* 拼给 system prompt 的记忆段落：置顶 + 检索相关 + 最近 */
export async function memoryPrompt(query, options = {}) {
  let rows = [];
  try {
    rows = await storeList();
  } catch {
    rows = [];
  }

  const now = Date.now();
  const parts = [];

  if (rows.length) {
    const picked = [];
    const seen = new Set();
    const add = (record) => {
      if (record && !seen.has(record.id)) {
        seen.add(record.id);
        picked.push(record);
      }
    };

    const byUpdated = [...rows].sort((a, b) => b.updatedAt - a.updatedAt);
    byUpdated.filter((r) => r.pinned).forEach(add);
    if (query) {
      for (const hit of searchRows(rows, query, 10)) {
        add(rows.find((r) => r.id === hit.id));
      }
    }
    byUpdated.filter((r) => !r.pinned).slice(0, RECALL_RECENT).forEach(add);

    const header =
      '【长期记忆】\n以下是之前对话里记住的、关于用户和项目的事实，可直接使用。不要复述这段记忆内容；如果和当前对话冲突，以当前对话为准。';
    let used = header.length + 1;
    const lines = [];
    for (const record of picked) {
      const stale = isStale(record, now) ? ', stale' : '';
      const tagText = record.tags.length ? ` [${record.tags.join(', ')}]` : '';
      const line = `(#${record.id}, rev ${record.revision}${record.pinned ? ', pinned' : ''}${stale})${tagText} ${record.text.replace(/\s+/g, ' ')}`;
      if (used + line.length + 1 > RECALL_MAX_CHARS) {
        const left = RECALL_MAX_CHARS - used - 2;
        if (left > 60) lines.push(`${line.slice(0, left)}…`);
        break;
      }
      lines.push(line);
      used += line.length + 1;
    }
    if (lines.length) parts.push([header, ...lines].join('\n'));
  }

  if (options.withTools !== false) {
    parts.push(
      '【记忆规则】\n当用户明确让你记住，或你得知一个长期有用的事实（偏好、约定、决定及原因、踩过的坑）时，调用 memory_write 写入；已有事实变了用 memory_update；事实错了或过时用 memory_forget。一条记忆只写一个自包含的事实，不要记临时任务状态、密钥或密码。',
    );
  }
  return parts.join('\n\n');
}

/* ------------------------------------------------------------------ */
/* 模型工具                                                             */
/* ------------------------------------------------------------------ */

export const MEMORY_TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'memory_write',
      description:
        '记住一条跨会话长期有用的事实：用户偏好、项目约定、决定及原因、踩过的坑。一条只写一个自包含的事实；不要存临时任务状态、密钥或密码。已有相近记忆时先更新它，不要重复写。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要记住的自包含事实。' },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: '可选标签，用于之后检索，例如 ["偏好", "工作流"]。',
          },
          pinned: { type: 'boolean', description: '置顶：每轮都带给模型，只用于长期重要的事实。' },
          force: { type: 'boolean', description: '跳过近似重复检查强制写入，仅在看过 dedupeHits 后使用。' },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_search',
      description:
        '按关键词搜索长期记忆（中文二元分词 + 相关度）。置顶和最近记忆已经自动带在上下文里，搜索用于找更早、更具体的内容。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要搜索的关键词。' },
          limit: { type: 'number', description: '最多返回几条，默认 10，上限 50。' },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_forget',
      description:
        '删除一条已经错误或过时的记忆。id 来自 memory_search 或 memory_write。可选 expectedRevision 用于版本保护。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: '要删除的记忆 id。' },
          expectedRevision: { type: 'integer', description: '你读到的 rev；给了就必须匹配。' },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_update',
      description:
        '原地修订一条记忆的正文 / 标签 / 置顶，保留 id 和创建时间。已有事实状态变了优先用这个，不要新写一条。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: '记忆 id。' },
          text: { type: 'string', description: '新的正文。' },
          tags: { type: 'array', items: { type: 'string' }, description: '新的标签列表。' },
          pinned: { type: 'boolean', description: '是否置顶。' },
          expectedRevision: { type: 'integer', description: '你读到的 rev；给了就必须匹配。' },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_confirm',
      description:
        '确认记忆仍然准确（刷新复核时间、清除过期标记）。id 传 "*" 表示确认全部；单条时可带 expectedRevision。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '记忆 id，或 "*"。' },
          expectedRevision: { type: 'integer', description: '单条时可选；不能和 "*" 一起用。' },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_list',
      description: '按标签、过期状态浏览长期记忆。',
      parameters: {
        type: 'object',
        properties: {
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: '记忆必须包含所有这些标签（AND）。',
          },
          stale: { type: 'boolean', description: '只看过期（true）或新鲜（false）的记忆。' },
          limit: { type: 'number', description: '最多返回几条。' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_merge',
      description:
        '把近似重复的记忆合并到一条：源记录被吸收后删除，标签默认取并集。',
      parameters: {
        type: 'object',
        properties: {
          targetId: { type: 'integer', description: '保留的目标记忆 id。' },
          sourceIds: {
            type: 'array',
            items: { type: 'integer' },
            description: '被吸收并删除的源记忆 id。',
          },
          text: { type: 'string', description: '可选的新正文。' },
          tags: { type: 'array', items: { type: 'string' }, description: '可选的新标签；不填取并集。' },
          expectedRevision: { type: 'integer', description: '目标 rev，给了就必须匹配。' },
          expectedSourceRevisions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'integer' },
                revision: { type: 'integer' },
              },
              required: ['id', 'revision'],
              additionalProperties: false,
            },
            description: '每个源记忆的 id/rev，可选。',
          },
        },
        required: ['targetId', 'sourceIds'],
        additionalProperties: false,
      },
    },
  },
];

export async function runMemoryTool(name, args = {}) {
  const operation = String(name || '');
  try {
    switch (operation) {
      case 'memory_write': {
        const result = await memoryWrite({
          text: args.text,
          tags: args.tags,
          pinned: args.pinned,
          force: args.force,
        });
        if (!result.written) {
          return {
            written: false,
            dedupeHits: result.dedupeHits,
            hint: '已有相近记忆；相似不代表等价或矛盾。看 hits：状态变了就 update 对应 id，确实等价才 merge；不要强行并行写入。',
          };
        }
        return { written: true, dedupeHits: [], record: result.record };
      }
      case 'memory_search':
        return { results: await memorySearch(args.query, args.limit) };
      case 'memory_forget':
        return await memoryForget(args.id, args.expectedRevision);
      case 'memory_update': {
        const record = await memoryUpdate(
          args.id,
          { text: args.text, tags: args.tags, pinned: args.pinned },
          args.expectedRevision,
        );
        return { updated: true, id: record.id, revision: record.revision, record };
      }
      case 'memory_confirm':
        return await memoryConfirm(args.id === '*' ? '*' : args.id, args.expectedRevision);
      case 'memory_list':
        return {
          records: await memoryList({
            tags: args.tags,
            stale: args.stale,
            limit: args.limit,
          }),
        };
      case 'memory_merge':
        return { record: await memoryMerge(args) };
      default:
        throw new MemoryError('MEMORY_UNKNOWN_TOOL', `未知工具：${operation}`);
    }
  } catch (err) {
    if (err instanceof MemoryError) {
      return { error: { ...err.detail, message: err.message } };
    }
    return { error: { code: 'MEMORY_ERROR', message: err?.message || String(err) } };
  }
}
