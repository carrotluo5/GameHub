const { app, BrowserWindow, dialog, ipcMain, protocol, shell } = require('electron');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { scanCatalog } = require('./catalog');
const { normalizeContentTags, readContentTags } = require('./content-tags');
const {
  MTOOL_RELEASE_URL, readMtoolLibrary, getMtoolInfo, launchMtool, checkMtoolUpdate, applyMtoolUpdate,
} = require('./mtool');

const view = path.join(__dirname, '../renderer/index.html');
const viewUrl = pathToFileURL(view).href;
const imageLimit = 24 * 1024 * 1024;

protocol.registerSchemesAsPrivileged([
  { scheme: 'game-cover', privileges: { standard: true, secure: true } },
]);
app.setName('GameHub');

let window;
let storage;
let state = { root: null, edits: {}, coverDirectories: {}, contentTagFiles: {}, mtool: { executable: null } };
let library = { root: null, games: [], mtool: state.mtool, coverDirectory: null, contentTagFile: null, warnings: [] };
let coverPaths = new Map();
let revision = 0;
let pending = Promise.resolve();

function queue(work) {
  const task = pending.then(work);
  pending = task.catch(() => {});
  return task;
}

async function loadState() {
  try {
    const saved = JSON.parse(await fs.readFile(path.join(storage, 'library.json'), 'utf8'));
    return { ...state, ...saved };
  } catch (error) {
    if (error.code === 'ENOENT') return state;
    throw new Error('无法读取游戏库设置。请检查 GameHub 的 library.json 文件。');
  }
}

async function migrateProfile() {
  const appData = app.getPath('appData');
  if (path.relative(path.join(appData, 'GameHub'), storage)) return;
  const config = path.join(storage, 'library.json');
  if (await fs.stat(config).catch(() => null)) return;

  const original = path.join(appData, 'GameShelf');
  const originalConfig = path.join(original, 'library.json');
  if (!(await fs.lstat(originalConfig).catch(() => null))?.isFile()) return;
  await fs.mkdir(storage, { recursive: true });
  const covers = path.join(original, 'covers');
  const entries = await fs.readdir(covers, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !/^[0-9a-f-]{36}\.img$/.test(entry.name)) continue;
    const destination = path.join(storage, 'covers', entry.name);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(path.join(covers, entry.name), destination, constants.COPYFILE_EXCL)
      .catch((error) => { if (error.code !== 'EEXIST') throw error; });
  }
  await fs.copyFile(originalConfig, config, constants.COPYFILE_EXCL)
    .catch((error) => { if (error.code !== 'EEXIST') throw error; });
}

async function storeState(next) {
  const temporary = path.join(storage, 'library-' + randomUUID() + '.tmp');
  try {
    await fs.writeFile(temporary, JSON.stringify(next, null, 2), { flag: 'wx' });
    await fs.rename(temporary, path.join(storage, 'library.json'));
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

function rootKey(root) {
  return path.normalize(root).toLowerCase();
}

function inside(folder, candidate) {
  const relative = path.relative(folder, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep)
    && !path.isAbsolute(relative);
}

async function validateExecutable(folder, candidate) {
  if (!candidate || path.extname(candidate).toLowerCase() !== '.exe' || !inside(folder, candidate)) {
    throw new Error('请在该游戏目录内选择 .exe 启动文件。');
  }
  try {
    const [actualFolder, actualFile] = await Promise.all([fs.realpath(folder), fs.realpath(candidate)]);
    if (!inside(actualFolder, actualFile) || !(await fs.stat(actualFile)).isFile()) {
      throw new Error('Invalid executable');
    }
  } catch {
    throw new Error('启动文件不可用，请确认游戏磁盘已连接，或重新选择 .exe。');
  }
  return candidate;
}

function imageType(data) {
  if (data.length < 12) return null;
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (data.toString('ascii', 4, 8) === 'ftyp' && ['avif', 'avis'].includes(data.toString('ascii', 8, 12))) return 'image/avif';
  if (['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6))) return 'image/gif';
  if (data.toString('ascii', 0, 2) === 'BM') return 'image/bmp';
  return null;
}

async function readImage(filename) {
  const file = await fs.open(filename, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > imageLimit) throw new Error('请选择不超过 24 MB 的图片文件。');
    const data = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read({ buffer: data, offset: 0, length: data.length, position: 0 });
    if (bytesRead !== stat.size) throw new Error('图片读取失败，请重新选择。');
    const type = imageType(data);
    if (!type) throw new Error('封面仅支持 JPG、PNG、WebP、AVIF、GIF 和 BMP 图片。');
    return { data, type };
  } finally {
    await file.close();
  }
}

async function coverResponse(request) {
  const url = new URL(request.url);
  try {
    const filename = url.host === 'local' && coverPaths.get(decodeURIComponent(url.pathname.slice(1)));
    if (!filename) return new Response(null, { status: 404 });
    const { data, type } = await readImage(filename);
    return new Response(data, { headers: {
      'Content-Type': type,
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    } });
  } catch {
    return new Response(null, { status: 404 });
  }
}

async function loadLibrary(next) {
  const warnings = [];
  const configured = next.mtool.executable;
  let mtool = { executable: configured, version: null, updateUrl: MTOOL_RELEASE_URL };
  let records = [];
  if (configured) {
    try {
      [mtool, records] = await Promise.all([getMtoolInfo(configured), readMtoolLibrary(configured)]);
    } catch (error) {
      warnings.push('MTool：' + error.message);
    }
  }
  let games = [];
  const key = next.root ? rootKey(next.root) : null;
  const coverDirectory = key ? next.coverDirectories[key] || null : null;
  const contentTagFile = key ? next.contentTagFiles[key] || null : null;
  if (next.root) {
    let contentTags;
    if (contentTagFile) {
      try {
        contentTags = await readContentTags(contentTagFile);
      } catch {
        warnings.push('无法读取关联的内容标签文件，请重新选择或移除关联。');
      }
    }
    try {
      const scanned = await scanCatalog(next.root, records, { coverDirectory, contentTags });
      games = scanned.games;
      warnings.push(...(scanned.warnings || []));
    } catch (error) {
      warnings.push('无法读取游戏库：' + error.message);
    }
  }

  const paths = new Map();
  const edits = key ? next.edits[key] || {} : {};
  const updatedGames = await Promise.all(games.map(async (game) => {
    const { cover, ...gameData } = game;
    const patch = edits[game.id] || {};
    let executable = game.executable || null;
    if (game.folder && patch.executable) {
      executable = await validateExecutable(game.folder, path.resolve(game.folder, patch.executable))
        .catch(() => null);
    }
    const image = /^[0-9a-f-]{36}\.img$/.test(patch.cover || '')
      ? path.join(storage, 'covers', patch.cover)
      : cover;
    if (image && game.id) paths.set(game.id, image);
    const editedTags = normalizeContentTags(patch.tags || []);
    return {
      ...gameData,
      title: patch.title || game.title,
      aliases: patch.aliases || game.aliases || [],
      tags: editedTags.length || patch.tags?.length === 0 ? editedTags : game.tags,
      mtoolSupport: patch.mtoolSupport || game.mtoolSupport,
      executable,
      coverUrl: image ? 'game-cover://local/' + encodeURIComponent(game.id) + '?v=' + (revision + 1) : null,
    };
  }));
  return { library: { root: next.root, games: updatedGames, mtool, coverDirectory, contentTagFile, warnings }, paths };
}

async function applyState(next, persist = true) {
  const loaded = await loadLibrary(next);
  if (persist) await storeState(next);
  state = next;
  library = loaded.library;
  coverPaths = loaded.paths;
  revision += 1;
  return library;
}

function requireGame(id) {
  const game = library.games.find((item) => item.id === id);
  if (!game) throw new Error('该游戏已变更，请刷新后重试。');
  return game;
}

function requireGameFolder(id) {
  const game = requireGame(id);
  if (!game.available || !game.folder) throw new Error('游戏目录当前不可用，请检查磁盘连接后刷新。');
  return game;
}

async function editGame(id, patch) {
  requireGame(id);
  const key = rootKey(state.root);
  const entries = state.edits[key] || {};
  const previous = entries[id] || {};
  const next = { ...state, edits: {
    ...state.edits,
    [key]: { ...entries, [id]: { ...previous, ...patch } },
  } };
  const result = await applyState(next);
  if (Object.hasOwn(patch, 'cover') && previous.cover && previous.cover !== patch.cover
      && /^[0-9a-f-]{36}\.img$/.test(previous.cover)) {
    await fs.rm(path.join(storage, 'covers', previous.cover), { force: true }).catch(() => {});
  }
  return result;
}

function setCoverDirectory(directory) {
  if (!state.root) throw new Error('请先选择游戏库。');
  return applyState({
    ...state, coverDirectories: { ...state.coverDirectories, [rootKey(state.root)]: directory },
  });
}

function setContentTagFile(filename) {
  if (!state.root) throw new Error('请先选择游戏库。');
  return applyState({
    ...state, contentTagFiles: { ...state.contentTagFiles, [rootKey(state.root)]: filename },
  });
}

function validateList(values, count, length, label) {
  if (!Array.isArray(values) || values.length > count || values.some(
    (value) => typeof value !== 'string' || !value.trim() || value.trim().length > length,
  )) throw new Error(label + '最多 ' + count + ' 个，每个最多 ' + length + ' 字。');
  return [...new Set(values.map((value) => value.trim()))];
}

function directLaunch(executable) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [], { cwd: path.dirname(executable), detached: true, stdio: 'ignore' });
    child.once('spawn', () => {
      child.unref();
      resolve({ message: '已启动游戏。' });
    });
    child.once('error', (error) => reject(new Error('无法启动游戏：' + error.message)));
  });
}

const actions = {
  getLibrary: () => library,
  refresh: () => queue(() => applyState(state, false)),
  selectRoot: () => queue(async () => {
    const result = await dialog.showOpenDialog(window, {
      title: '选择整理好的游戏库目录',
      defaultPath: state.root || undefined,
      properties: ['openDirectory'],
    });
    if (result.canceled) return library;
    const root = await fs.realpath(result.filePaths[0]);
    return applyState({ ...state, root });
  }),
  pickCoverDirectory: () => queue(async () => {
    if (!state.root) throw new Error('请先选择游戏库。');
    const result = await dialog.showOpenDialog(window, {
      title: '选择以游戏编号命名的封面目录',
      defaultPath: library.coverDirectory || state.root,
      properties: ['openDirectory'],
    });
    if (result.canceled) return library;
    return setCoverDirectory(await fs.realpath(result.filePaths[0]));
  }),
  clearCoverDirectory: () => queue(() => setCoverDirectory(null)),
  pickContentTags: () => queue(async () => {
    if (!state.root) throw new Error('请先选择游戏库。');
    const result = await dialog.showOpenDialog(window, {
      title: '选择内容标签 JSON 文件',
      defaultPath: library.contentTagFile || state.root,
      properties: ['openFile'],
      filters: [{ name: '内容标签', extensions: ['json'] }],
    });
    if (result.canceled) return library;
    const filename = await fs.realpath(result.filePaths[0]);
    const tags = await readContentTags(filename);
    if (!library.games.some((game) => tags.has(game.id.toLowerCase()))) {
      throw new Error('文件中的游戏编号与当前游戏库不匹配，或对应的内容标签为空。');
    }
    return setContentTagFile(filename);
  }),
  clearContentTags: () => queue(() => setContentTagFile(null)),
  saveGame: (id, patch) => queue(() => {
    const title = typeof patch.title === 'string' ? patch.title.trim() : '';
    if (!title || title.length > 200) throw new Error('请输入有效的显示名称，最多 200 字。');
    const options = { title, aliases: validateList(patch.aliases, 16, 200, '别名') };
    if (Object.hasOwn(patch, 'tags')) {
      const requested = validateList(patch.tags, 4, 24, '内容标签');
      options.tags = normalizeContentTags(requested);
      if (requested.length && !options.tags.length) throw new Error('请填写玩法或题材标签，例如视觉小说、解谜或奇幻。');
    }
    if (patch.mtoolSupport !== undefined) {
      if (!['yes', 'no', 'unknown'].includes(patch.mtoolSupport)) throw new Error('MTool 支持状态无效。');
      options.mtoolSupport = patch.mtoolSupport;
    }
    return editGame(id, options);
  }),
  pickCover: (id) => queue(async () => {
    const game = requireGame(id);
    const result = await dialog.showOpenDialog(window, {
      title: '选择游戏封面',
      defaultPath: game.folder || undefined,
      properties: ['openFile'],
      filters: [{ name: '封面图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif', 'bmp'] }],
    });
    if (result.canceled) return library;
    const { data } = await readImage(result.filePaths[0]);
    const filename = randomUUID() + '.img';
    const target = path.join(storage, 'covers', filename);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data, { flag: 'wx' });
    try {
      return await editGame(id, { cover: filename });
    } catch (error) {
      await fs.rm(target, { force: true }).catch(() => {});
      throw error;
    }
  }),
  clearCover: (id) => queue(() => editGame(id, { cover: null })),
  pickExecutable: (id) => queue(async () => {
    const game = requireGameFolder(id);
    const result = await dialog.showOpenDialog(window, {
      title: '选择该游戏的启动文件',
      defaultPath: game.executable || game.folder,
      properties: ['openFile'],
      filters: [{ name: 'Windows 程序', extensions: ['exe'] }],
    });
    if (result.canceled) return library;
    const executable = await validateExecutable(game.folder, result.filePaths[0]);
    return editGame(id, { executable: path.relative(game.folder, executable) });
  }),
  clearExecutable: (id) => queue(() => editGame(id, { executable: null })),
  async launchGame(id, mode) {
    const game = requireGameFolder(id);
    if (!game.executable) throw new Error('请先为该游戏选择启动 EXE。');
    const executable = await validateExecutable(game.folder, game.executable);
    if (mode === 'direct') return directLaunch(executable);
    if (mode !== 'mtool') throw new Error('启动方式无效。');
    if (game.mtoolSupport === 'no') throw new Error('此游戏标记为不支持 MTool，可以直接启动。');
    return launchMtool(state.mtool.executable, executable, { useLibrary: game.mtoolRequiresLibrary });
  },
  async openGameFolder(id) {
    const game = requireGameFolder(id);
    const error = await shell.openPath(game.folder);
    if (error) throw new Error('无法打开游戏目录：' + error);
  },
  pickMtoolExecutable: () => queue(async () => {
    const result = await dialog.showOpenDialog(window, {
      title: '选择 MTool.exe',
      defaultPath: state.mtool.executable || undefined,
      properties: ['openFile'],
      filters: [{ name: 'MTool 程序', extensions: ['exe'] }],
    });
    if (result.canceled) return library;
    const executable = await fs.realpath(result.filePaths[0]);
    await getMtoolInfo(executable);
    return applyState({ ...state, mtool: { executable } });
  }),
  saveMtoolSettings: (patch) => queue(() => {
    if (patch.executable !== null) throw new Error('请通过文件选择器关联 MTool.exe。');
    return applyState({ ...state, mtool: { executable: null } });
  }),
  checkMtoolUpdate: () => checkMtoolUpdate(state.mtool.executable),
  applyMtoolUpdate: () => applyMtoolUpdate(state.mtool.executable),
  openMtoolReleasePage: () => shell.openExternal(MTOOL_RELEASE_URL),
};

async function initialize() {
  storage = app.getPath('userData');
  await migrateProfile();
  const saved = await loadState();
  await applyState(saved, false);
  protocol.handle('game-cover', coverResponse);
  for (const [method, action] of Object.entries(actions)) {
    ipcMain.handle('library:' + method, async (event, ...args) => {
      if (event.sender !== window?.webContents || event.senderFrame?.url !== viewUrl
          || event.senderFrame?.parent) return { ok: false, error: '无效的调用来源。' };
      try {
        return { ok: true, value: await action(...args) };
      } catch (error) {
        return { ok: false, error: error.message || '操作失败。' };
      }
    });
  }
  window = new BrowserWindow({
    width: 1440, height: 920, minWidth: 820, minHeight: 610,
    backgroundColor: '#131518', autoHideMenuBar: true, title: 'GameHub',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  await window.loadFile(view);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.whenReady().then(initialize).catch((error) => {
    dialog.showErrorBox('GameHub 启动失败', error.message);
    app.exit(1);
  });
  app.on('window-all-closed', () => app.quit());
}
