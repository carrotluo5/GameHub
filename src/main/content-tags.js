const fs = require('node:fs/promises');

const technicalTags = new Set([
  'windows', '本地游戏', '未知引擎', '外置存档', '已知版本', '支持 mtool', '不支持 mtool', 'mtool 待确认',
  'unitymono', 'unityil2cpp', 'mv/mz', 'rgss', 'agtk', 'unknown',
]);
const engineName = /^(?:unity(?:\b|mono|il2cpp)|unreal(?:\b|engine)|rpg maker\b|ren['’]?py\b|pixel game maker\b|kirikiri\b|wolf rpg\b|nw\.js\b|mtool\b)/i;

function normalizeContentTags(values) {
  const tags = new Map();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const tag = value.normalize('NFKC').trim().replace(/\s+/g, ' ');
    const key = tag.toLowerCase();
    if (!tag || tag.length > 24 || technicalTags.has(key) || engineName.test(key) || tags.has(key)) continue;
    tags.set(key, tag);
    if (tags.size === 4) break;
  }
  return [...tags.values()];
}

async function readContentTags(file) {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error('请选择 2 MB 以内的 JSON 标签文件。');
  const source = await fs.readFile(file, 'utf8');
  let entries;
  try {
    entries = JSON.parse(source.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('标签文件的 JSON 格式无效。');
  }
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    throw new Error('标签文件须使用游戏编号作为键，内容标签数组作为值。');
  }
  const byId = new Map();
  for (const [id, values] of Object.entries(entries)) {
    if (!Array.isArray(values) || values.some((value) => typeof value !== 'string')) {
      throw new Error('每个游戏编号对应的内容标签须为文字数组。');
    }
    const tags = normalizeContentTags(values);
    if (id.trim() && tags.length) byId.set(id.trim().toLowerCase(), tags);
  }
  return byId;
}

module.exports = { normalizeContentTags, readContentTags };
