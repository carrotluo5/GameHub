'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

const MTOOL_RELEASE_URL = 'https://trs.mtool.app/release.php?lang=chs';
const VERSION_PATTERN = /^[\dA-F]{8}$/i;

function stringValue(value) {
  return typeof value === 'string' ? value.trim() : '';
}

async function readLibraryCover(directory, picture) {
  if (!picture) return null;
  try {
    const candidate = await fs.realpath(path.resolve(directory, picture));
    const relative = path.relative(directory, candidate);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return null;
    }
    return (await fs.stat(candidate)).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

async function readMtoolLibrary(executable) {
  if (!executable) return [];
  let directory;
  let files;
  try {
    directory = await fs.realpath(path.join(path.dirname(executable), 'gameLib'));
    files = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  const entries = [];
  for (const file of files) {
    if (!file.isFile() || path.extname(file.name).toLowerCase() !== '.gljson') continue;

    try {
      const source = await fs.readFile(path.join(directory, file.name), 'utf8');
      const entry = JSON.parse(source.replace(/^\uFEFF/, ''));
      const meta = entry.libConf ?? {};
      const args = entry.constArgs ?? {};
      const exe = stringValue(meta.path) || stringValue(args.gameExe) || stringValue(entry.gameExe);
      if (!path.isAbsolute(exe) || path.extname(exe).toLowerCase() !== '.exe') continue;

      entries.push({
        id: stringValue(meta.libConfKey) || path.basename(file.name, path.extname(file.name)),
        exe: path.normalize(exe),
        title: stringValue(meta.title),
        titleTrs: stringValue(meta.titleTrs),
        titleUser: stringValue(meta.titleUser),
        engine: stringValue(meta.engine),
        loader: stringValue(args.dllPath) || stringValue(entry.loader),
        needEnglishPath: args.needEnglishPath === true,
        needEnglishExe: args.needEnglishExe === true,
        tags: Array.isArray(meta.tags) ? meta.tags.map(stringValue).filter(Boolean) : [],
        cover: await readLibraryCover(directory, stringValue(meta.pic)),
      });
    } catch {
      // An incomplete or malformed entry does not prevent the rest of the library from loading.
    }
  }
  return entries;
}

async function getMtoolInfo(executable) {
  let version = null;
  if (executable) {
    await requireMtoolExecutable(executable);
    const versionFile = path.join(path.dirname(executable), 'updateCRC');
    const value = (await fs.readFile(versionFile, 'utf8').catch(() => '')).trim();
    if (VERSION_PATTERN.test(value)) version = value.toUpperCase();
  }
  return { executable: executable || null, version, launchMode: 'direct', updateUrl: MTOOL_RELEASE_URL };
}

async function requireExecutable(executable, errorMessage) {
  if (!executable || !path.isAbsolute(executable) || path.extname(executable).toLowerCase() !== '.exe') {
    throw new Error(errorMessage);
  }
  const file = await fs.stat(executable).catch(() => null);
  if (!file?.isFile()) throw new Error(errorMessage);
}

async function requireMtoolExecutable(executable) {
  await requireExecutable(executable, '找不到 MTool.exe，请重新选择 MTool 的安装位置。');
  if (path.basename(executable).toLowerCase() === 'mtool.exe') return;

  const manifest = path.join(path.dirname(executable), 'package.json');
  const metadata = await fs.readFile(manifest, 'utf8')
    .then((source) => JSON.parse(source.replace(/^\uFEFF/, '')))
    .catch(() => null);
  if (metadata?.window?.id !== 'MToolClient' || metadata?.window?.title !== 'MTool' ||
      !/^MToolClient_/.test(metadata?.name || '')) {
    throw new Error('无法识别所选程序。请选择 MTool.exe。');
  }
}

async function startMtool(executable, args) {
  await requireMtoolExecutable(executable);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: path.dirname(executable),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('error', (error) => reject(new Error(`无法打开 MTool（${error.code || '启动失败'}）。`)));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function launchMtool(executable, gameExecutable, { useLibrary = false } = {}) {
  await requireExecutable(gameExecutable, '请先选择有效的游戏 EXE。');
  if (useLibrary) {
    await startMtool(executable, []);
    return {
      manual: true,
      message: '已打开 MTool。此游戏的库条目配置了英文路径或文件名兼容选项，请从 MTool 游戏库启动。',
    };
  }

  // MTool accepts a standalone executable path and attempts to detect the game engine.
  await startMtool(executable, [gameExecutable]);
  return {
    manual: false,
    message: '已向 MTool 提交启动请求。若只打开工具界面，请从 MTool 游戏库启动或拖入游戏 EXE。',
  };
}

function parseReleaseVersion(html) {
  const visibleText = html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>|&nbsp;|&#160;/gi, ' ');
  const match = visibleText.match(/\b([\dA-F]{8})\s+\d{10}\b/i);
  return match ? match[1].toUpperCase() : null;
}

async function checkMtoolUpdate(executable) {
  const { version, updateUrl } = await getMtoolInfo(executable);
  let latestVersion = null;
  try {
    const response = await fetch(updateUrl, {
      signal: AbortSignal.timeout(7000),
      redirect: 'error',
    });
    if (response.ok) latestVersion = parseReleaseVersion(await response.text());
  } catch {
    // The official page remains available for a manual check when the request fails.
  }

  if (!latestVersion) {
    return { version, latestVersion, status: 'unknown', updateUrl, message: '暂时无法读取官方版本号。可打开发布页，或在 MTool 内检查更新。' };
  }
  if (latestVersion === version) {
    return { version, latestVersion, status: 'match', updateUrl, message: `已安装官方当前公开版本 ${version}。` };
  }
  const message = version
    ? `已安装 ${version}，官方公开版本为 ${latestVersion}。请在 MTool 内确认是否更新。`
    : `官方公开版本为 ${latestVersion}。当前安装的版本号未知。`;
  return { version, latestVersion, status: version ? 'different' : 'unknown', updateUrl, message };
}

async function applyMtoolUpdate(executable) {
  await startMtool(executable, []);
  return {
    updateUrl: MTOOL_RELEASE_URL,
    message: '已打开 MTool。请在 MTool 内获取并完成更新，或查看官方发布页。',
  };
}

module.exports = {
  MTOOL_RELEASE_URL,
  readMtoolLibrary,
  getMtoolInfo,
  launchMtool,
  checkMtoolUpdate,
  applyMtoolUpdate,
};
