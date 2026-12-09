const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif']);
const coverNames = ['cover', 'game-cover', 'folder', 'poster', 'keyart', 'key-visual', 'jacket', '封面', '主视觉', 'メインビジュアル'];
const utilityExe = /^(?:unins.*|uninstall.*|setup.*|update(?:r)?|patch(?:er)?|config(?:uration)?|settings|options|launcherconfig|launchconfig|nw|steam(?:errorreporter|webhelper)|unitycrashhandler(?:32|64)?|crashreport(?:er|client)?|ue4prereqsetup.*|vc_redist.*|dxsetup|maintenancetool|mtool)(?:[._ -].*)?$/i;
const rpgMakerStock = /^(?:book|castle|crossedswords|crystals|demoncastle|dragon|dungeon|evilgod|fantasy|fountain|gateway|island|plain|ships|volcano|wolf|worldmap|title\d*)$/i;
const engineLabels = new Map(Object.entries({
  'mv/mz': 'RPG Maker MV/MZ', unitymono: 'Unity Mono', unityil2cpp: 'Unity IL2CPP',
  unreal: 'Unreal Engine', renpy: 'Ren’Py', rgss: 'RPG Maker XP/VX', agtk: 'Pixel Game Maker',
  kirikiri: 'KiriKiri', wolf: 'Wolf RPG', unknown: '未知引擎',
}));
const gameplayTags = [
  [/视觉小说|ビジュアルノベル|\bvisual novel\b/i, '视觉小说'],
  [/策略角色扮演|\b(?:srpg|trpg)\b/i, '策略 RPG'],
  [/角色扮演|\brpg\b/i, 'RPG'],
  [/扫雷|マインスイーパー|\bminesweeper\b/i, '扫雷'],
  [/象棋|チェス|\bchess\b/i, '棋类'],
];

function pathKey(file) {
  const normalized = path.normalize(file);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function relativeParts(root, target) {
  const relative = path.relative(root, target);
  const parts = relative ? relative.split(path.sep) : [];
  return path.isAbsolute(relative) || parts.includes('..') ? null : parts;
}

async function directoryInside(root, target) {
  const parts = relativeParts(root, target);
  if (!parts) return false;
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const info = await fs.lstat(current).catch(() => null);
    if (!info?.isDirectory()) return false;
  }
  return true;
}

async function isFile(file) {
  return Boolean((await fs.lstat(file).catch(() => null))?.isFile());
}

async function readText(file, maximumSize) {
  const info = await fs.lstat(file).catch(() => null);
  if (!info?.isFile() || info.size > maximumSize) return null;
  return fs.readFile(file, 'utf8');
}

function csvRows(text) {
  const rows = [];
  let row = [];
  let value = '';
  let quoted = false;
  for (let index = text.charCodeAt(0) === 0xfeff ? 1 : 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char !== '"') {
        value += char;
      } else if (text[index + 1] === '"') {
        value += '"';
        index++;
      } else {
        quoted = false;
      }
    } else if (char === '"' && !value) {
      quoted = true;
    } else if (char === ',') {
      row.push(value);
      value = '';
    } else if (char === '\r' || char === '\n') {
      if (char === '\r' && text[index + 1] === '\n') index++;
      rows.push([...row, value]);
      row = [];
      value = '';
    } else {
      value += char;
    }
  }
  if (quoted) throw new Error('引号未闭合');
  if (row.length || value) rows.push([...row, value]);
  return rows.filter((cells) => cells.some((cell) => cell.trim()));
}

async function readManifest(root, warnings) {
  const file = path.join(root, '游戏清单.csv');
  try {
    const text = await readText(file, 8 * 1024 * 1024);
    if (text === null) return [];
    const [header = [], ...rows] = csvRows(text);
    const columns = new Map(header.map((name, index) => [name.trim(), index]));
    if (!columns.has('游戏名') || !columns.has('新路径')) throw new Error('缺少「游戏名」或「新路径」列');
    return rows.map((row) => {
      const get = (key) => row[columns.get(key)]?.trim() ?? '';
      return {
        title: get('游戏名'), id: get('编号'), engine: get('引擎'), folder: get('新路径'),
        mtool: get('MTool支持'), saves: Number(get('存档项数')), notes: get('备注'),
        tags: get('标签').split(/[,，、;；|｜\r\n]+/).map((tag) => tag.trim()).filter(Boolean),
      };
    }).filter((entry) => entry.title && entry.folder);
  } catch (error) {
    warnings.push(`读取游戏清单失败，已改用目录扫描。${error.message}`);
    return [];
  }
}

function cleanLeaf(name) {
  return name && name !== '.' && name !== '..' && !/[/\\:\0]/.test(name);
}

async function locateManifestFolder(root, recordedFolder) {
  const parts = recordedFolder.split(/[/\\]+/).filter(Boolean);
  if (parts.some((part) => part === '..')) return null;
  const native = recordedFolder.replaceAll(/[/\\]/g, path.sep);
  const expected = path.resolve(root, native);
  const relative = relativeParts(root, expected);
  if (relative?.length && await directoryInside(root, expected)) return expected;

  // A manifest may be copied with the library to another drive.
  const leaf = parts.at(-1);
  if (!cleanLeaf(leaf)) return null;
  const outer = path.join(root, leaf);
  const inner = path.join(outer, leaf);
  if (await directoryInside(root, inner)) return inner;
  if (await directoryInside(root, outer)) return outer;
  return null;
}

async function readDirectory(folder) {
  return fs.readdir(folder, { withFileTypes: true }).catch(() => []);
}

function chooseExecutable(folder, entries, providedTitle = '') {
  const exeEntries = entries.filter((item) => item.isFile() && /\.exe$/i.test(item.name));
  const candidates = possibleGameExecutables(exeEntries);
  if (candidates.length === 1) return path.join(folder, candidates[0].name);

  const dirs = new Set(entries.filter((item) => item.isDirectory()).map((item) => item.name.toLowerCase()));
  const unity = candidates.filter((item) => dirs.has(`${item.name.slice(0, -4).toLowerCase()}_data`));
  if (unity.length === 1) return path.join(folder, unity[0].name);

  const comparable = (text) => baseTitle(text).title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const folderTitles = new Set([comparable(path.basename(folder)), comparable(providedTitle)].filter(Boolean));
  const titleMatches = candidates.filter((item) => folderTitles.has(comparable(item.name.slice(0, -4))));
  if (titleMatches.length === 1) return path.join(folder, titleMatches[0].name);

  const game = candidates.find((item) => /^game\.exe$/i.test(item.name));
  if (game && (dirs.has('www') || dirs.has('data') && dirs.has('js'))) return path.join(folder, game.name);

  // Some NW.js projects distribute only the runtime executable as their entry point.
  const nw = exeEntries.find((item) => /^nw\.exe$/i.test(item.name));
  if (!candidates.length && nw && (dirs.has('www') || dirs.has('data') && dirs.has('js'))) return path.join(folder, nw.name);
  return null;
}

function detectEngine(entries) {
  const names = new Set(entries.map(({ name }) => name.toLowerCase()));
  if (names.has('unityplayer.dll')) {
    if (names.has('gameassembly.dll')) return 'UnityIL2CPP';
    if (names.has('monobleedingedge') || names.has('mono')) return 'UnityMono';
  }
  if (names.has('renpy')) return 'RenPy';
  if (names.has('nw.dll') && (names.has('www') || names.has('data') && names.has('js'))) return 'MV/MZ';
  if (names.has('engine') && [...names].some((name) => name.endsWith('.exe'))) return 'Unreal';
  if ([...names].some((name) => /\.rgss(?:2a|3a|ad)$/.test(name))) return 'RGSS';
  if ([...names].some((name) => name.endsWith('.xp3'))) return 'KiriKiri';
  if (names.has('data.wolf')) return 'Wolf';
  return '';
}

async function matchMTool(folder, records) {
  const matching = records.get(pathKey(folder)) ?? [];
  const live = (await Promise.all(matching.map(async (record) => await isFile(record.exe) ? record : null))).filter(Boolean);
  return live.length === 1 ? live[0] : null;
}

function baseTitle(title) {
  const match = /^(.+?)\s+v(\d[.\p{L}\d-]*)(?:\s+(Playtest))?$/iu.exec(title);
  if (!match) return { title, version: '' };
  return { title: match[1], version: match[3] ? `${match[2]} ${match[3]}` : match[2] };
}

function possibleGameExecutables(entries) {
  return entries.filter((item) => item.isFile() && /\.exe$/i.test(item.name) && !utilityExe.test(item.name.slice(0, -4)));
}

function chooseTags({ curated, title, engine, mtoolSupport, version, hasSaves, executable }) {
  const gameType = gameplayTags.find(([pattern]) => pattern.test(title))?.[1];
  const engineLabel = engineLabels.get(engine.toLowerCase()) ?? (engine || '未知引擎');
  const toolTag = { yes: '支持 MTool', no: '不支持 MTool', unknown: 'MTool 待确认' }[mtoolSupport];
  const tags = new Map();
  const candidates = [
    ...curated, gameType, engineLabel, toolTag, hasSaves ? '外置存档' : null,
    version ? '已知版本' : null, executable ? 'Windows' : '本地游戏',
  ];
  for (const tag of candidates.filter(Boolean)) {
    const key = tag.normalize('NFKC').toLowerCase();
    if (!tags.has(key)) tags.set(key, tag);
    if (tags.size === 4) break;
  }
  return [...tags.values()];
}

function namedCover(folder, entries) {
  for (const name of coverNames) {
    const matches = entries.filter((item) => {
      const extension = path.extname(item.name);
      return item.isFile() && imageExtensions.has(extension.toLowerCase()) && item.name.slice(0, -extension.length).toLowerCase() === name;
    });
    if (matches.length === 1) return path.join(folder, matches[0].name);
  }
  return null;
}

async function exactTitleImage(folder, entries, titles) {
  const normalized = (name) => name.normalize('NFKC').toLowerCase().trim();
  const exact = new Set(titles.filter(Boolean).map(normalized));
  const matches = entries.filter((item) => {
    const extension = path.extname(item.name);
    return item.isFile() && extension.toLowerCase() === '.png' && exact.has(normalized(item.name.slice(0, -extension.length)));
  });
  if (matches.length !== 1) return null;

  // Ignore small application icons and check the PNG header without loading the whole image.
  const file = path.join(folder, matches[0].name);
  const handle = await fs.open(file, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const header = Buffer.alloc(24);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const isPng = bytesRead === 24 && header.readBigUInt64BE() === 0x89504e470d0a1a0an && header.toString('ascii', 12, 16) === 'IHDR';
    return isPng && header.readUInt32BE(16) >= 320 && header.readUInt32BE(20) >= 240 ? file : null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

async function rpgMakerTitleCover(folder) {
  for (const assets of [folder, path.join(folder, 'www')]) {
    const data = path.join(assets, 'data');
    if (!await directoryInside(folder, data)) continue;
    const text = await readText(path.join(data, 'System.json'), 2 * 1024 * 1024).catch(() => null);
    if (!text) continue;
    let info;
    try {
      info = JSON.parse(text.replace(/^\ufeff/, ''));
    } catch {
      continue;
    }
    for (const layer of [1, 2]) {
      const titleName = info?.[`title${layer}Name`];
      if (typeof titleName !== 'string' || !cleanLeaf(titleName) || rpgMakerStock.test(titleName)) continue;
      const dir = path.join(assets, 'img', `titles${layer}`);
      if (!await directoryInside(folder, dir)) continue;
      const images = (await readDirectory(dir)).filter((item) => {
        const extension = path.extname(item.name);
        return item.isFile() && imageExtensions.has(extension.toLowerCase()) && item.name.slice(0, -extension.length) === titleName;
      });
      if (images.length === 1) return path.join(dir, images[0].name);
    }
  }
  return null;
}

async function coverFor(root, folder, entries, mtool, engine, titles) {
  if (typeof mtool?.cover === 'string' && path.isAbsolute(mtool.cover) && await isFile(mtool.cover)) {
    return { cover: mtool.cover, coverSource: 'mtool' };
  }
  const parent = path.dirname(folder);
  const outerEntries = parent !== root && await directoryInside(root, parent) ? await readDirectory(parent) : [];
  const named = namedCover(folder, entries) ?? namedCover(parent, outerEntries);
  if (named) return { cover: named, coverSource: 'file' };
  if (/mv\/mz|rpg maker mv|rpg maker mz/i.test(engine)) {
    const cover = await rpgMakerTitleCover(folder);
    if (cover) return { cover, coverSource: 'title-screen' };
  }
  const titleImage = await exactTitleImage(folder, entries, titles) ?? await exactTitleImage(parent, outerEntries, titles);
  if (titleImage) return { cover: titleImage, coverSource: 'file' };
  return { cover: null, coverSource: null };
}

async function loadCoverDirectory(directory, warnings) {
  const coversById = new Map();
  if (!directory) return coversById;
  try {
    const resolved = await fs.realpath(directory);
    const entries = await fs.readdir(resolved, { withFileTypes: true });
    for (const entry of entries) {
      const extension = path.extname(entry.name);
      if (!entry.isFile() || !imageExtensions.has(extension.toLowerCase())) continue;
      const id = pathKey(entry.name.slice(0, -extension.length));
      // Leave duplicate filenames with different extensions for manual selection.
      coversById.set(id, coversById.has(id) ? null : path.join(resolved, entry.name));
    }
  } catch {
    warnings.push('封面目录无法访问。');
  }
  return coversById;
}

function makeId(root, folder) {
  const hash = createHash('sha256').update(pathKey(path.relative(root, folder))).digest('hex');
  return `directory-${hash.slice(0, 24)}`;
}

async function makeGame(root, folder, entries, { records, coversById }, manifest = null) {
  const id = manifest?.id || makeId(root, folder ?? manifest.folder);
  const mtool = folder ? await matchMTool(folder, records) : null;
  const pathName = folder ? path.basename(folder) : '';
  const sourceTitle = manifest?.title || mtool?.titleTrs || mtool?.title || pathName;
  const display = baseTitle(sourceTitle);
  const folderVersion = baseTitle(pathName).version;
  const version = display.version || folderVersion;
  const engine = manifest?.engine || detectEngine(entries);
  const actualSupport = /^(?:是|yes|true|1)$/i.test(manifest?.mtool ?? '') ? 'yes' : 'unknown';
  const mtoolSupport = mtool ? 'yes' : /^(?:否|no|false|0)$/i.test(manifest?.mtool ?? '') ? 'no' : actualSupport;
  const executable = mtool?.exe ?? (folder ? chooseExecutable(folder, entries, sourceTitle) : null);
  const originalName = mtool?.title || baseTitle(pathName).title || display.title;
  const aliases = [...new Set([sourceTitle, originalName, mtool?.titleTrs, pathName].filter((entry) => entry && entry !== display.title))];
  const hasSaves = (manifest?.saves ?? 0) > 0 || Boolean(folder && path.dirname(folder) !== root && await directoryInside(root, path.join(path.dirname(folder), 'save')));
  const localCover = folder ? await coverFor(root, folder, entries, mtool, engine, [display.title, ...aliases]) : null;
  const byId = coversById.get(pathKey(id));
  const cover = localCover?.cover ?? byId ?? null;
  const coverSource = localCover?.coverSource ?? (cover ? 'cover-directory' : null);
  return {
    id,
    title: display.title, originalName, aliases,
    tags: chooseTags({ curated: manifest?.tags ?? [], title: `${display.title} ${originalName}`, engine, mtoolSupport, version, hasSaves, executable }),
    folder, engine, executable, cover, coverSource, mtoolSupport, available: Boolean(folder),
    version, notes: manifest?.notes || '', mtoolId: mtool?.id ?? null,
    mtoolRequiresLibrary: Boolean(mtool?.needEnglishPath || mtool?.needEnglishExe),
  };
}

async function discoverFolder(top, recordIndex) {
  const entries = await readDirectory(top);
  // Scan the wrapper only when there is no plausible game at its top level.
  if (recordIndex.has(pathKey(top)) || possibleGameExecutables(entries).length || chooseExecutable(top, entries)) return { folder: top, entries };

  const children = entries.filter((item) => item.isDirectory() && !/^(?:save|saves|docs?|support|redist|_.*|\..*)$/i.test(item.name));
  const candidates = await Promise.all(children.map(async (entry) => {
    const folder = path.join(top, entry.name);
    const childEntries = await readDirectory(folder);
    if (recordIndex.has(pathKey(folder)) || possibleGameExecutables(childEntries).length || chooseExecutable(folder, childEntries)) return { folder, entries: childEntries };
    return null;
  }));
  const games = candidates.filter(Boolean);
  const sameName = games.find(({ folder }) => pathKey(path.basename(folder)) === pathKey(path.basename(top)));
  return sameName ?? (games.length === 1 ? games[0] : null);
}

async function scanCatalog(libraryRoot, mtoolRecords = [], { coverDirectory } = {}) {
  const warnings = [];
  const root = await fs.realpath(libraryRoot).catch(() => null);
  if (!root || !(await fs.lstat(root).catch(() => null))?.isDirectory()) {
    return { games: [], warnings: ['游戏库目录无法访问。'] };
  }
  const records = new Map();
  for (const record of mtoolRecords) {
    if (typeof record?.exe !== 'string' || !path.isAbsolute(record.exe) || path.extname(record.exe).toLowerCase() !== '.exe') continue;
    const parent = path.dirname(record.exe);
    if (!relativeParts(root, parent)?.length) continue;
    const key = pathKey(parent);
    if (!records.has(key)) records.set(key, []);
    records.get(key).push(record);
  }

  const [manifest, coversById] = await Promise.all([readManifest(root, warnings), loadCoverDirectory(coverDirectory, warnings)]);
  const indexes = { records, coversById };
  const imported = await Promise.all(manifest.map(async (entry) => {
    const folder = await locateManifestFolder(root, entry.folder);
    return makeGame(root, folder, folder ? await readDirectory(folder) : [], indexes, entry);
  }));
  const indexedTop = new Set(imported.flatMap(({ folder }) => folder ? [pathKey(relativeParts(root, folder)[0])] : []));
  const topEntries = (await readDirectory(root)).filter((entry) => entry.isDirectory() && !/^[_.]/.test(entry.name) && !indexedTop.has(pathKey(entry.name)));
  const discovered = await Promise.all(topEntries.map(async (entry) => {
    const found = await discoverFolder(path.join(root, entry.name), records);
    return found ? makeGame(root, found.folder, found.entries, indexes) : null;
  }));

  const seen = new Set();
  const games = [...imported, ...discovered.filter(Boolean)].filter(({ id }) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const duplicates = imported.length + discovered.filter(Boolean).length - games.length;
  if (duplicates) warnings.push(`已略过 ${duplicates} 条重复的游戏编号。`);
  const missing = games.filter(({ available }) => !available).length;
  if (missing) warnings.push(`${missing} 条清单记录的游戏目录当前无法访问。`);
  games.sort((left, right) => left.title.localeCompare(right.title, 'zh-CN', { numeric: true }));
  return { games, warnings };
}

module.exports = { scanCatalog };
