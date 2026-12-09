"use strict";

const api = window.gameHub;
const element = (id) => document.getElementById(id);
const libraryDialog = element("game-dialog");
const settingsDialog = element("mtool-dialog");
const search = element("search-games");
const tagFilters = new Set();
const cardButtons = new Map();
const collator = new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" });
const modificationButtons = [
  "pick-cover", "clear-cover", "pick-executable", "clear-executable", "save-game",
];

let library = { root: null, coverDirectory: null, contentTagFile: null, games: [], mtool: {} };
let onlyIncompleteTags = false;
let selectedGameId = null;
let busy = false;
let loadingMessage = "正在读取游戏库…";
let loadError = "";
let stateAction = null;
let toastTimer = null;

function make(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function showMessage(id, message, error = false) {
  const node = element(id);
  node.textContent = message;
  node.dataset.error = String(error);
  node.hidden = !message;

  if (id === "status") {
    clearTimeout(toastTimer);
    if (message) {
      toastTimer = setTimeout(() => {
        node.hidden = true;
        node.textContent = "";
      }, error ? 9000 : 4500);
    }
  }
}

function readableError(error) {
  const message = typeof error?.message === "string" ? error.message : String(error);
  return message
    .replace(/^Error invoking remote method '[^']+':\s*/, "")
    .replace(/^Error:\s*/, "");
}

function currentGame() {
  return library.games.find((game) => game.id === selectedGameId);
}

function refreshControls() {
  element("select-root").disabled = busy;
  element("refresh-library").disabled = busy || !library.root;
  element("open-settings").disabled = busy;
  element("pick-cover-directory").disabled = busy || !library.root;
  element("clear-cover-directory").disabled = busy || !library.coverDirectory;
  element("pick-content-tags").disabled = busy || !library.root;
  element("clear-content-tags").disabled = busy || !library.contentTagFile;
  element("library").setAttribute("aria-busy", String(busy));

  const game = currentGame();
  const installed = Boolean(library.mtool?.executable);
  const available = Boolean(game && game.available !== false);
  const canLaunch = Boolean(available && game.executable);
  element("launch-direct").disabled = busy || !canLaunch;
  element("launch-mtool").disabled = busy || !canLaunch || game.mtoolSupport === "no" || !installed;
  element("open-game-folder").disabled = busy || !available;
  for (const id of modificationButtons) element(id).disabled = busy || !game;
  element("pick-executable").disabled = busy || !available;
  element("clear-executable").disabled = busy || !available;
  for (const id of ["edit-title", "edit-aliases", "edit-tags", "edit-mtool-support"]) {
    element(id).disabled = busy;
  }

  element("pick-mtool").disabled = busy;
  element("clear-mtool").disabled = busy || !installed;
  element("check-mtool-update").disabled = busy || !installed;
  element("apply-mtool-update").disabled = busy || !installed;
  element("open-mtool-release").disabled = busy;
}

async function run(action, { channel = "status", progress = "", reloadError = false } = {}) {
  if (busy) return;
  busy = true;
  loadingMessage = progress;
  refreshControls();
  if (progress && channel === "status") renderLibrary();
  showMessage(channel, progress);
  try {
    await action();
    if (progress && element(channel).textContent === progress) showMessage(channel, "");
  } catch (error) {
    const message = readableError(error);
    if (reloadError) loadError = message;
    showMessage(channel, message || "操作未完成。", true);
  } finally {
    busy = false;
    loadingMessage = "";
    refreshControls();
    if (channel === "status" && (progress || reloadError)) renderLibrary();
  }
}

function setLibrary(result) {
  if (!result || !Array.isArray(result.games)) return;
  if (result.root !== library.root) {
    tagFilters.clear();
    onlyIncompleteTags = false;
    search.value = "";
  }
  library = result;
  loadError = "";
  renderLibrary();
  if (settingsDialog.open) renderMtool();
  if (libraryDialog.open) renderDetails();
  refreshControls();
}

function normalizeSearch(value) {
  return String(value ?? "").normalize("NFKC").toLocaleLowerCase("zh-CN").trim();
}

function filterGames() {
  const queries = normalizeSearch(search.value).split(/\s+/).filter(Boolean);
  return library.games.filter((game) => {
    if (onlyIncompleteTags && game.tags.length >= 3) return false;
    if (![...tagFilters].every((tag) => game.tags?.includes(tag))) return false;
    const terms = [game.title, game.originalName, game.folder, ...(game.aliases || []), ...(game.tags || [])];
    const haystack = normalizeSearch(terms.join(" "));
    return queries.every((query) => haystack.includes(query));
  }).sort((left, right) => collator.compare(left.title, right.title));
}

function renderTags() {
  const counts = new Map();
  for (const game of library.games) {
    for (const tag of new Set(game.tags || [])) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  for (const tag of tagFilters) {
    if (!counts.has(tag)) tagFilters.delete(tag);
  }

  const entries = [...counts].sort(([first, firstCount], [second, secondCount]) =>
    secondCount - firstCount || collator.compare(first, second),
  );
  const list = element("tags");
  const focused = document.activeElement;
  const focusedTag = focused?.dataset.tag;
  const fragment = document.createDocumentFragment();
  let nextFocus = null;
  const incomplete = library.games.filter((game) => game.tags.length < 3).length;
  if (incomplete) {
    const review = make("button", "filter-button");
    review.type = "button";
    review.id = "incomplete-tags";
    review.setAttribute("aria-pressed", String(onlyIncompleteTags));
    review.append(make("span", "", "待补标签"), make("span", "filter-count", String(incomplete)));
    review.addEventListener("click", () => {
      onlyIncompleteTags = !onlyIncompleteTags;
      renderLibrary();
    });
    if (focused?.id === review.id) nextFocus = review;
    fragment.append(review);
  } else {
    onlyIncompleteTags = false;
  }
  for (const [tag, count] of entries) {
    const button = make("button", "filter-button");
    button.type = "button";
    button.dataset.tag = tag;
    button.setAttribute("aria-pressed", String(tagFilters.has(tag)));
    button.append(make("span", "", tag), make("span", "filter-count", String(count)));
    button.addEventListener("click", () => {
      if (tagFilters.has(tag)) tagFilters.delete(tag);
      else tagFilters.add(tag);
      renderLibrary();
    });
    if (focusedTag === tag) nextFocus = button;
    fragment.append(button);
  }
  list.replaceChildren(fragment);
  nextFocus?.focus({ preventScroll: true });
  element("tag-hint").textContent = entries.length ? "选择多个标签时，游戏须同时符合。" : "添加玩法、题材等内容标签后可筛选。";
  element("clear-tags").hidden = !tagFilters.size && !onlyIncompleteTags;
}

function renderCover(target, game, lazy = false) {
  const first = Array.from(String(game.title || game.originalName || "?").trim())[0] || "?";
  const tone = Array.from(String(game.id)).reduce((sum, char) => sum + char.codePointAt(0), 0);
  target.dataset.tone = String(tone % 4);
  const fallback = make("span", "cover-fallback");
  fallback.setAttribute("aria-hidden", "true");
  fallback.append(make("span", "cover-initial", first), make("span", "cover-label", "待添加封面"));
  target.replaceChildren(fallback);
  if (typeof game.coverUrl !== "string" || !game.coverUrl.startsWith("game-cover:")) return;

  const image = document.createElement("img");
  image.alt = "";
  image.loading = lazy ? "lazy" : "eager";
  image.decoding = "async";
  image.addEventListener("error", () => image.remove(), { once: true });
  image.src = game.coverUrl;
  target.append(image);
}

function renderCards(games) {
  const grid = element("cover-grid");
  const focusedId = document.activeElement?.dataset.gameId;
  const fragment = document.createDocumentFragment();
  cardButtons.clear();
  for (const [index, game] of games.entries()) {
    const item = make("li");
    const card = make("button", "game-card");
    card.type = "button";
    card.title = game.title;
    card.dataset.gameId = game.id;
    card.setAttribute("aria-haspopup", "dialog");
    const cover = make("span", "cover");
    renderCover(cover, game, index > 11);
    if (game.available === false) cover.append(make("span", "path-badge", "目录不可用"));

    const body = make("span", "card-body");
    body.append(make("span", "card-title", game.title));
    if (game.tags?.length) {
      const tags = make("span", "card-tags");
      for (const tag of game.tags) tags.append(make("span", "chip", tag));
      body.append(tags);
    }
    card.addEventListener("click", () => openDetails(game.id));
    card.append(cover, body);
    item.append(card);
    fragment.append(item);
    cardButtons.set(game.id, card);
  }
  grid.replaceChildren(fragment);
  cardButtons.get(focusedId)?.focus({ preventScroll: true });
}

function clearFilters() {
  search.value = "";
  tagFilters.clear();
  onlyIncompleteTags = false;
  renderLibrary();
  search.focus();
}

function showLibraryState(title, description, actionLabel, action) {
  element("library-state").hidden = false;
  element("state-title").textContent = title;
  element("state-description").textContent = description;
  const button = element("state-action");
  button.textContent = actionLabel || "";
  button.hidden = !actionLabel;
  button.disabled = busy;
  stateAction = action || null;
}

function renderLibrary() {
  const root = element("root-path");
  root.textContent = library.root || "尚未选择";
  root.title = library.root || "";
  const coverDirectory = element("cover-directory-path");
  coverDirectory.textContent = library.coverDirectory || "";
  coverDirectory.title = library.coverDirectory || "";
  coverDirectory.hidden = !library.coverDirectory;
  element("cover-directory-hint").textContent = library.root
    ? "可按游戏编号匹配图片，例如 G001.jpg。"
    : "导入游戏库后可按编号匹配封面。";
  element("pick-cover-directory").textContent = library.coverDirectory ? "更换目录" : "选择封面目录";
  element("clear-cover-directory").hidden = !library.coverDirectory;
  element("pick-content-tags").textContent = library.contentTagFile ? "更换标签文件" : "导入内容标签";
  element("pick-content-tags").title = library.contentTagFile || "";
  element("clear-content-tags").hidden = !library.contentTagFile;
  renderTags();

  const games = filterGames();
  const total = library.games.length;
  const totalWithCover = library.games.filter((game) => game.coverUrl).length;
  const filtering = Boolean(search.value.trim() || tagFilters.size || onlyIncompleteTags);
  const count = filtering ? `${games.length} / ${total} 款游戏` : `${total} 款游戏`;
  element("library-summary").textContent =
    loadingMessage || (library.root ? `${count} · ${totalWithCover} 张封面` : "从本地目录导入游戏");

  const warnings = Array.isArray(library.warnings) ? library.warnings : [];
  showMessage("library-warning", warnings.join("\n"), warnings.length > 0);
  renderCards(games);
  if (games.length) {
    element("library-state").hidden = true;
  } else if (loadingMessage) {
    showLibraryState(loadingMessage, "处理时间取决于游戏库的大小。");
  } else if (loadError && !library.root) {
    showLibraryState("无法读取游戏库", loadError, "重试", loadLibrary);
  } else if (!library.root) {
    showLibraryState(
      "选择你的游戏库",
      "选择存放游戏文件夹与整理清单的目录，即可浏览封面、筛选标签并启动游戏。",
      "选择游戏库",
      chooseRoot,
    );
  } else if (total) {
    showLibraryState("没有匹配的游戏", "试试其他名称或清除已选标签。", "清除筛选", clearFilters);
  } else {
    showLibraryState("这座游戏库还是空的", "选择存放各个游戏文件夹的上一级目录，或重新扫描此目录。", "重新扫描", rescan);
  }
}

function fillGameForm(game) {
  element("edit-title").value = game.title || "";
  element("edit-aliases").value = (game.aliases || []).join("，");
  element("edit-tags").value = (game.tags || []).join("，");
  element("edit-tags").setCustomValidity("");
  element("edit-mtool-support").value = game.mtoolSupport || "unknown";
}

function renderDetails() {
  const game = currentGame();
  if (!game) return;
  element("game-dialog-title").textContent = game.title;
  renderCover(element("detail-cover"), game);
  element("detail-engine").textContent = game.engine || "";
  element("detail-engine").hidden = !game.engine;
  element("detail-version").textContent = game.version ? `版本 ${game.version}` : "";
  element("detail-version").hidden = !game.version;
  element("detail-folder").textContent = game.folder || "目录不可用";
  element("detail-executable").textContent = game.executable || "尚未找到启动程序";
  element("detail-notes").textContent = game.notes || "";
  element("detail-notes").hidden = !game.notes;
  element("launch-mtool").textContent = game.mtoolRequiresLibrary ? "打开 MTool 游戏库" : "用 MTool 启动";

  let launchHint = "";
  if (game.available === false) launchHint = "连接游戏库所在磁盘后重新扫描。";
  else if (!game.executable) launchHint = "选择此游戏的 EXE 后即可启动。";
  else if (game.mtoolSupport !== "no" && !library.mtool?.executable) {
    launchHint = "在顶部的 MTool 管理中选择已安装的 MTool 程序。";
  } else if (game.mtoolSupport === "unknown") {
    launchHint = "此游戏的 MTool 兼容性尚未确认。";
  }
  element("launch-hint").textContent = launchHint;
  element("launch-hint").hidden = !launchHint;
}

function openDetails(id) {
  selectedGameId = id;
  const game = currentGame();
  if (!game) return;
  fillGameForm(game);
  renderDetails();
  refreshControls();
  showMessage("game-status", "");
  libraryDialog.showModal();
}

function renderMtool() {
  const mtool = library.mtool || {};
  element("mtool-path").textContent = mtool.executable || "尚未配置";
  element("mtool-version").textContent = mtool.executable
    ? (mtool.version ? `当前版本 ${mtool.version}` : "当前版本无法识别")
    : "";
  element("mtool-update-hint").textContent = mtool.executable
    ? "检查官方发布版本，或转到 MTool 内完成更新。"
    : "选择已安装的 MTool 程序后即可管理更新。";
  element("clear-mtool").hidden = !mtool.executable;
  element("open-mtool-release").hidden = typeof api.openMtoolReleasePage !== "function";
}

function parseList(text) {
  return [...new Set(text.split(/[,，、;；]/).map((value) => value.trim()).filter(Boolean))];
}

function loadLibrary() {
  return run(async () => setLibrary(await api.getLibrary()), {
    progress: "正在读取游戏库…", reloadError: true,
  });
}

function chooseRoot() {
  return run(async () => setLibrary(await api.selectRoot()), { progress: "正在导入游戏库…" });
}

function rescan() {
  return run(async () => {
    setLibrary(await api.refresh());
    showMessage("status", "已重新扫描游戏库。");
  }, { progress: "正在扫描游戏库…" });
}

function changeCoverDirectory(clear) {
  return run(async () => {
    const previousDirectory = library.coverDirectory;
    const result = await (clear ? api.clearCoverDirectory() : api.pickCoverDirectory());
    setLibrary(result);
    if (library.coverDirectory !== previousDirectory) {
      showMessage("status", clear ? "已移除封面目录关联。" : "已按游戏编号匹配封面。");
    }
  }, { progress: clear ? "正在重新读取封面…" : "正在匹配封面…" });
}

function changeContentTags(clear) {
  return run(async () => {
    const previous = library.contentTagFile;
    setLibrary(await (clear ? api.clearContentTags() : api.pickContentTags()));
    if (library.contentTagFile !== previous) {
      showMessage("status", clear ? "已移除批量标签文件关联。" : "已按游戏编号导入内容标签。");
    }
  }, { progress: "正在刷新内容标签…" });
}

function gameAction(action, message = "", refresh = true) {
  return run(async () => {
    const result = await action(selectedGameId);
    if (refresh) setLibrary(result);
    if (result?.message || (result && message)) showMessage("game-status", result.message || message);
  }, { channel: "game-status" });
}

function mtoolAction(action, { success = "", progress = "", refresh = true } = {}) {
  return run(async () => {
    const result = await action();
    if (refresh) {
      if (Array.isArray(result?.games)) setLibrary(result);
      else if (result) setLibrary(await api.getLibrary());
    }
    if (result?.message || (result && success)) showMessage("mtool-status", result.message || success);
  }, { channel: "mtool-status", progress });
}

function bind() {
  element("select-root").addEventListener("click", chooseRoot);
  element("refresh-library").addEventListener("click", rescan);
  element("pick-cover-directory").addEventListener("click", () => changeCoverDirectory(false));
  element("clear-cover-directory").addEventListener("click", () => changeCoverDirectory(true));
  element("pick-content-tags").addEventListener("click", () => changeContentTags(false));
  element("clear-content-tags").addEventListener("click", () => changeContentTags(true));
  element("state-action").addEventListener("click", () => stateAction?.());
  element("clear-tags").addEventListener("click", () => {
    tagFilters.clear();
    onlyIncompleteTags = false;
    renderLibrary();
    element("tags").querySelector("button")?.focus();
  });
  search.addEventListener("input", renderLibrary);
  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k" && !document.querySelector("dialog[open]")) {
      event.preventDefault();
      search.focus();
      search.select();
    }
  });

  for (const button of document.querySelectorAll("[data-close]")) {
    button.addEventListener("click", () => {
      if (!busy) element(button.dataset.close).close();
    });
  }
  for (const dialog of [libraryDialog, settingsDialog]) {
    dialog.addEventListener("cancel", (event) => {
      if (busy) event.preventDefault();
    });
  }
  libraryDialog.addEventListener("close", () => {
    (cardButtons.get(selectedGameId) || search).focus({ preventScroll: true });
    selectedGameId = null;
  });
  element("edit-tags").addEventListener("input", () => element("edit-tags").setCustomValidity(""));
  element("edit-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const tags = parseList(element("edit-tags").value);
    if (tags.length > 4) {
      element("edit-tags").setCustomValidity("每个游戏最多保留 4 个标签。");
      element("edit-tags").reportValidity();
      return;
    }
    const title = element("edit-title").value.trim();
    if (!title) {
      showMessage("game-status", "请输入显示名称。", true);
      element("edit-title").focus();
      return;
    }
    const changes = {
      title,
      aliases: parseList(element("edit-aliases").value),
      mtoolSupport: element("edit-mtool-support").value,
    };
    if (JSON.stringify(tags) !== JSON.stringify(currentGame()?.tags ?? [])) changes.tags = tags;
    gameAction((id) => api.saveGame(id, changes), "资料已保存。");
  });
  for (const [id, method, message] of [
    ["pick-cover", "pickCover", "封面已保存。"],
    ["clear-cover", "clearCover", "已恢复自动封面。"],
    ["pick-executable", "pickExecutable", "启动文件已保存。"],
    ["clear-executable", "clearExecutable", "已恢复自动识别。"],
  ]) {
    element(id).addEventListener("click", () => gameAction((gameId) => api[method](gameId), message));
  }
  element("launch-direct").addEventListener("click", () =>
    gameAction((id) => api.launchGame(id, "direct"), "已发送启动请求。", false));
  element("launch-mtool").addEventListener("click", () =>
    gameAction((id) => api.launchGame(id, "mtool"), "已向 MTool 发送启动请求。", false));
  element("open-game-folder").addEventListener("click", () =>
    gameAction((id) => api.openGameFolder(id), "", false));

  element("open-settings").addEventListener("click", () => {
    renderMtool();
    showMessage("mtool-status", "");
    settingsDialog.showModal();
  });
  element("pick-mtool").addEventListener("click", () =>
    mtoolAction(() => api.pickMtoolExecutable(), { success: "MTool 路径已保存。" }));
  element("clear-mtool").addEventListener("click", () =>
    mtoolAction(() => api.saveMtoolSettings({ executable: null }), { success: "已移除 MTool 关联。" }));
  element("check-mtool-update").addEventListener("click", () =>
    mtoolAction(() => api.checkMtoolUpdate(), { progress: "正在检查官方版本…", refresh: false }));
  element("apply-mtool-update").addEventListener("click", () =>
    mtoolAction(() => api.applyMtoolUpdate(), { progress: "正在打开 MTool…", refresh: false }));
  element("open-mtool-release").addEventListener("click", () =>
    mtoolAction(() => api.openMtoolReleasePage(), { refresh: false }));
}

bind();
loadLibrary();
