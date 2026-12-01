import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import * as vscode from "vscode";
import { assetRoot, Board, BoardStorage, isMissing, isTitle, legacyImages, listDirectories } from "./storage";

type BoardSetting = { path: string; name?: string; legacyConfig?: string; legacyBoardPath?: string };
type Ticket = { lane: string; name: string };
type Panel = { panel: vscode.WebviewPanel; ticket?: Ticket; ready: boolean; refreshOnReveal?: boolean };

const allTickets = "all";
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

function sameBoard(previous: Board | undefined, next: Board | undefined): boolean {
  return previous !== undefined && next !== undefined
    && previous.id === next.id
    && previous.name === next.name
    && previous.legacyConfig?.toString() === next.legacyConfig?.toString()
    && previous.legacyBoardPath === next.legacyBoardPath;
}

export function activate(context: vscode.ExtensionContext) {
  const boards = new Map<string, Board>();
  const panels = new Map<string, Panel>();
  const writes = new Map<string, Promise<unknown>>();
  const libraryWatchers = new Map<string, vscode.Disposable>();
  const boardWatchers: vscode.Disposable[] = [];
  const treeChanged = new vscode.EventEmitter<void>();
  const dirtyBoards = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let boardList = Promise.resolve();
  let disposed = false;

  function boardSettings() {
    return vscode.workspace.getConfiguration("tasker").get<BoardSetting[]>("boards", []);
  }

  function libraryRoot() {
    const configured = vscode.workspace.getConfiguration("tasker").get<string>("libraryPath")?.trim();
    if (!configured) return vscode.Uri.joinPath(context.globalStorageUri, "boards");
    const path = configured === "~" || /^~[/\\]/.test(configured)
      ? join(homedir(), configured.slice(2))
      : configured;
    if (!isAbsolute(path)) {
      throw new Error("Set tasker.libraryPath to an absolute folder path or a path starting with ~/.");
    }
    return vscode.Uri.file(resolve(path));
  }

  function workspaceFolders() {
    return vscode.workspace.isTrusted ? vscode.workspace.workspaceFolders ?? [] : [];
  }

  function activeWorkspace() {
    const folders = workspaceFolders();
    const editor = vscode.window.activeTextEditor;
    const active = editor && folders.length ? vscode.workspace.getWorkspaceFolder(editor.document.uri) : undefined;
    return active ?? (folders.length === 1 ? folders[0] : undefined);
  }

  function workspaceLinks() {
    return vscode.workspace.getConfiguration("tasker").get<Record<string, string>>("workspaceBoards") ?? {};
  }

  function refreshBoards(refreshPanels = false) {
    boardList = boardList.then(async () => {
      const changed = await discoverBoards();
      if (disposed) return;
      if (refreshPanels) {
        await Promise.all([...panels.values()].map(postRefresh));
      } else if (changed) {
        const aggregate = panels.get(allTickets);
        if (aggregate) void postRefresh(aggregate);
      }
    }).catch(error => {
      if (!disposed) void vscode.window.showErrorMessage(`Tasker: ${messageOf(error)}`);
    });
    return boardList;
  }

  async function discoverBoards() {
    if (disposed) return;
    const nextBoards = new Map<string, Board>();
    function add(root: vscode.Uri, name: string, extra: Partial<Board> = {}) {
      const id = root.toString();
      nextBoards.set(id, { id, name, root, ...extra });
    }

    let library: vscode.Uri | undefined;
    try {
      library = libraryRoot();
      const names = await listDirectories(library);
      const personal = names.includes("Personal") ? "Personal"
        : names.find(name => name.toLowerCase() === "personal") ?? "Personal";
      add(vscode.Uri.joinPath(library, personal), personal);
      for (const name of names.sort((a, b) => a.localeCompare(b))) {
        add(vscode.Uri.joinPath(library, name), name);
      }
    } catch (error) {
      if (!disposed) void vscode.window.showErrorMessage(`Tasker board library: ${messageOf(error)}`);
    }

    // Keep boards created by older versions available in place.
    const libraries = library ? [library] : [];
    const oldLibrary = vscode.Uri.file(join(homedir(), "Tasker"));
    if (oldLibrary.toString() !== library?.toString() && await directoryExists(oldLibrary)) {
      libraries.push(oldLibrary);
      for (const name of (await listDirectories(oldLibrary)).sort((a, b) => a.localeCompare(b))) {
        const root = vscode.Uri.joinPath(oldLibrary, name);
        const id = root.toString();
        if (id !== library?.toString() && !nextBoards.has(id)) add(root, `${name} (legacy)`);
      }
    }

    const formerBoards = [
      { root: vscode.Uri.joinPath(context.globalStorageUri, "board"), name: "Global (legacy)" },
      ...workspaceFolders().map(folder => ({
        root: vscode.Uri.joinPath(folder.uri, ".tasker"),
        name: `${folder.name} (legacy)`,
      })),
    ];
    const existing = await Promise.all(formerBoards.map(async board => ({ ...board, exists: await directoryExists(board.root) })));
    for (const { root, name, exists } of existing) {
      if (exists && !nextBoards.has(root.toString())) add(root, name);
    }

    for (const setting of boardSettings()) {
      if (!setting || typeof setting.path !== "string" || !isAbsolute(setting.path)) {
        continue;
      }
      add(vscode.Uri.file(resolve(setting.path)), setting.name || basename(setting.path), {
        legacyConfig: setting.legacyConfig && isAbsolute(setting.legacyConfig)
          ? vscode.Uri.file(setting.legacyConfig) : undefined,
        legacyBoardPath: setting.legacyBoardPath,
      });
    }

    const libraryIds = new Set(libraries.map(root => root.toString()));
    const sameLibraries = libraryWatchers.size === libraryIds.size && [...libraryIds].every(id => libraryWatchers.has(id));
    const currentBoards = [...boards.values()];
    const sameBoards = currentBoards.length === nextBoards.size
      && [...nextBoards.values()].every((board, index) => sameBoard(currentBoards[index], board));
    if (disposed || (sameLibraries && sameBoards)) {
      return;
    }
    for (const [id, entry] of panels) {
      if (id !== allTickets && !sameBoard(boards.get(id), nextBoards.get(id))) {
        entry.panel.dispose();
      }
    }
    boards.clear();
    nextBoards.forEach((board, id) => boards.set(id, board));
    // A board coming or going must not interrupt discovery for its library.
    for (const [id, watcher] of libraryWatchers) {
      if (!libraryIds.has(id)) {
        watcher.dispose();
        libraryWatchers.delete(id);
      }
    }
    for (const root of libraries) {
      const id = root.toString();
      if (!libraryWatchers.has(id)) {
        libraryWatchers.set(id, watch(root, "*", () => { void refreshBoards(); }, true));
      }
    }

    boardWatchers.splice(0).forEach(watcher => watcher.dispose());
    for (const board of boards.values()) {
      boardWatchers.push(watch(board.root, "**", uri => {
        const path = uri.path.slice(board.root.path.length + 1);
        const parts = path.split("/");
        if (path === ".tasker-tags.json" || path === ".tasker-sort.json" ||
            (parts.every(part => !part.startsWith(".")) &&
              (parts.length === 1 || (parts.length === 2 && path.endsWith(".md"))))) {
          invalidate(board.id);
        }
      }));
      if (board.legacyConfig) {
        boardWatchers.push(watch(board.legacyConfig, "{sort,tags}.json", () => invalidate(board.id)));
      }
    }

    treeChanged.fire();
    return true;
  }

  function watch(root: vscode.Uri, pattern: string, listener: (uri: vscode.Uri) => void, ignoreChanges = false) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, pattern), false, ignoreChanges);
    return vscode.Disposable.from(watcher, watcher.onDidCreate(listener), watcher.onDidChange(listener), watcher.onDidDelete(listener));
  }

  async function directoryExists(uri: vscode.Uri) {
    try {
      return (await vscode.workspace.fs.stat(uri)).type === vscode.FileType.Directory;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  function invalidate(id: string) {
    dirtyBoards.add(id);
    clearTimeout(timer);
    timer = setTimeout(() => {
      for (const [key, entry] of panels) {
        if (key === allTickets || dirtyBoards.has(key)) {
          void postRefresh(entry);
        }
      }
      dirtyBoards.clear();
    }, 120);
  }

  function postRefresh(entry: Panel) {
    // Hidden webviews can be suspended, so refresh again when they return.
    entry.refreshOnReveal = !entry.panel.visible;
    return entry.panel.webview.postMessage({ type: "refresh" });
  }

  function write<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const pending = (writes.get(id) ?? Promise.resolve()).then(operation, operation);
    writes.set(id, pending);
    void pending.finally(() => {
      if (writes.get(id) === pending) {
        writes.delete(id);
      }
    }).catch(() => {});
    return pending;
  }

  function getBoard(id: string) {
    const board = boards.get(id);
    if (!board) {
      throw new Error("That board is no longer available.");
    }
    return board;
  }

  async function pickBoard(placeholder: string) {
    const workspace = activeWorkspace();
    const linkedPath = workspace && workspaceLinks()[workspace.uri.toString()];
    const linkedId = typeof linkedPath === "string" && isAbsolute(linkedPath)
      ? vscode.Uri.file(resolve(linkedPath)).toString() : undefined;
    const choices = [...boards.values()];
    const linkedIndex = choices.findIndex(board => board.id === linkedId);
    if (linkedIndex > 0) choices.unshift(...choices.splice(linkedIndex, 1));
    const items = choices.map(board => ({
      label: board.name,
      description: board.root.fsPath,
      board,
    }));
    if (items.length === 1) {
      return items[0].board;
    }
    return (await vscode.window.showQuickPick(items, { placeHolder: placeholder }))?.board;
  }

  function openBoard(board?: Board, ticket?: Ticket) {
    const id = board?.id ?? allTickets;
    const existing = panels.get(id);
    if (existing) {
      existing.panel.reveal();
      if (ticket && existing.ready) {
        void existing.panel.webview.postMessage({ type: "openTicket", ticket });
      } else if (ticket) {
        existing.ticket = ticket;
      }
      return;
    }

    const dist = vscode.Uri.joinPath(context.extensionUri, "dist", "webview");
    const images = board && legacyImages(board);
    const roots = [dist, ...(board ? [assetRoot(board)] : []), ...(images ? [images] : [])];
    const panel = vscode.window.createWebviewPanel("tasker.board", board?.name ?? "All Tickets", vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: roots,
    });
    panel.iconPath = vscode.Uri.joinPath(context.extensionUri, "media", "tasker.svg");

    const entry: Panel = { panel, ticket, ready: false };
    panels.set(id, entry);
    const messages = panel.webview.onDidReceiveMessage(async message => {
      if (!message || typeof message.id !== "number") {
        return;
      }
      try {
        const value = await handleMessage(message);
        await panel.webview.postMessage({ id: message.id, value });
      } catch (error) {
        await panel.webview.postMessage({ id: message.id, error: messageOf(error) });
      }
    });
    const viewState = panel.onDidChangeViewState(({ webviewPanel }) => {
      if (webviewPanel.visible && entry.refreshOnReveal) void postRefresh(entry);
    });
    panel.onDidDispose(() => {
      messages.dispose();
      viewState.dispose();
      panels.delete(id);
    });
    panel.webview.html = webviewHtml(panel.webview, dist);

    async function handleMessage({ method, args }: { method: string; args: unknown[] }): Promise<unknown> {
      if (method === "ready") {
        entry.ready = true;
        const requestedTicket = entry.ticket;
        entry.ticket = undefined;
        const resourceUrl = (root: vscode.Uri) =>
          panel.webview.asWebviewUri(vscode.Uri.joinPath(root, "asset")).toString().replace(/asset$/, "");
        return board ? {
          name: board.name,
          ticket: requestedTicket,
          assets: resourceUrl(assetRoot(board)),
          legacyImages: images && resourceUrl(images),
        } : { all: true };
      }
      if (!board) {
        if (method === "loadAll") {
          return Promise.all(Array.from(boards.values(), async ({ id, name }) => {
            try {
              const data = await new BoardStorage(getBoard(id)).load();
              return { id, name, ...data };
            } catch (error) {
              return { id, name, error: messageOf(error) };
            }
          }));
        }
        if (method === "openTicket") {
          openBoard(getBoard(String(args[0])), args[1] as Ticket);
          return;
        }
        throw new Error("Unknown Tasker operation.");
      }

      const storage = new BoardStorage(getBoard(board.id));
      if (method === "resources" || method === "tags" || method === "sort") {
        await writes.get(board.id)?.catch(() => {});
        return storage[method]();
      }
      if (method === "confirm") {
        return await vscode.window.showWarningMessage(String(args[0]), { modal: true }, "Delete") === "Delete";
      }

      return write(board.id, async () => {
        try {
          switch (method) {
            case "createLane": return await storage.createLane(args[0] as string);
            case "renameLane": return await storage.renameLane(args[0] as string, args[1] as string);
            case "deleteLane": return await storage.deleteLane(args[0] as string);
            case "createCard": return await storage.createCard(args[0] as Ticket);
            case "moveCard": return await storage.moveCard(args[0] as Ticket, args[1] as Ticket);
            case "deleteCard": return await storage.deleteCard(args[0] as Ticket);
            case "saveCard": return await storage.saveCard(args[0] as Ticket, args[1] as string, args[2] as string);
            case "saveTags": return await storage.saveTags(args[0]);
            case "saveSort": return await storage.saveSort(args[0]);
            case "uploadImage": return await storage.uploadImage(args[0] as string, args[1] as string);
            default: throw new Error("Unknown Tasker operation.");
          }
        } finally {
          if (method !== "saveSort") invalidate(board.id);
        }
      });
    }
  }

  async function quickCapture() {
    const board = await pickBoard("Choose a board for the ticket");
    if (!board) {
      return;
    }
    const storage = new BoardStorage(board);
    const lanes = await storage.listLanes();
    const sort = await storage.sort();
    const ordered = [...Object.keys(sort).filter(lane => lanes.includes(lane)), ...lanes.filter(lane => !Object.hasOwn(sort, lane))];
    const lane = lanes.find(lane => /^to[ -]?do$/i.test(lane)) ?? ordered[0] ?? "To do";
    const target = lanes.length > 1
      ? await vscode.window.showQuickPick([lane, ...ordered.filter(name => name !== lane)], { placeHolder: "Choose a lane" })
      : lane;
    if (!target) {
      return;
    }
    const title = await vscode.window.showInputBox({
      title: `Tasker · ${board.name} · ${target}`,
      prompt: "Enter a ticket title",
      validateInput: text => isTitle(text.trim()) && !text.trim().endsWith(".md")
        ? undefined : "Enter a valid filename without the .md extension.",
    });
    if (!title?.trim()) {
      return;
    }
    await write(board.id, async () => {
      if (!lanes.length) {
        await storage.createLane(target, true);
      }
      await storage.createCard({ lane: target, name: title.trim() });
    });
    invalidate(board.id);
    void vscode.window.setStatusBarMessage(`Tasker: Created “${title.trim()}” in ${board.name}`, 4000);
  }

  async function createBoard() {
    const library = libraryRoot();
    const name = (await vscode.window.showInputBox({
      title: "Create Tasker Board",
      prompt: `Enter a board name in ${library.fsPath}`,
      validateInput: text => isTitle(text.trim()) ? undefined : "Enter a valid folder name.",
    }))?.trim();
    if (!name) return;

    const root = vscode.Uri.joinPath(library, name);
    if (await directoryExists(root)) {
      throw new Error("A board with this name already exists in the library.");
    }
    await vscode.workspace.fs.createDirectory(root);
    await refreshBoards();
    openBoard(getBoard(root.toString()));
  }

  async function linkWorkspace() {
    const folders = workspaceFolders();
    if (!folders.length) {
      void vscode.window.showInformationMessage("Open a trusted workspace folder to link it to a Tasker board.");
      return;
    }
    const folder = activeWorkspace() ?? (await vscode.window.showQuickPick(
      folders.map(folder => ({ label: folder.name, description: folder.uri.fsPath, folder })),
      { placeHolder: "Choose a workspace folder to link" },
    ))?.folder;
    if (!folder) return;

    const key = folder.uri.toString();
    const links = workspaceLinks();
    const choices = [...boards.values()].map(board => ({
      label: board.name,
      description: board.root.fsPath,
      path: board.root.fsPath as string | undefined,
    }));
    if (Object.hasOwn(links, key)) {
      choices.unshift({ label: "Unlink Workspace", description: "Show all boards when capturing a ticket", path: undefined });
    }
    const choice = await vscode.window.showQuickPick(choices, { placeHolder: `Choose a board for ${folder.name}` });
    if (!choice) return;

    const updated = { ...links };
    if (choice.path) {
      updated[key] = choice.path;
    } else {
      delete updated[key];
    }
    await vscode.workspace.getConfiguration("tasker").update("workspaceBoards", updated, vscode.ConfigurationTarget.Global);
    const message = choice.path ? `Linked ${folder.name} to ${choice.label}` : `Unlinked ${folder.name}`;
    void vscode.window.setStatusBarMessage(`Tasker: ${message}`, 4000);
  }

  async function addBoard() {
    const selection = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      openLabel: "Add Board",
      title: "Choose the folder that contains the board’s lane directories",
    });
    if (!selection?.length) {
      return;
    }
    const [root] = selection;
    if (boards.has(root.toString())) {
      openBoard(getBoard(root.toString()));
      return;
    }
    const setting: BoardSetting = { path: root.fsPath };
    if (basename(root.fsPath) === "tasks") {
      const config = vscode.Uri.joinPath(root, "..", "config");
      try {
        if ((await vscode.workspace.fs.stat(config)).type === vscode.FileType.Directory) {
          setting.legacyConfig = config.fsPath;
        }
      } catch (error) {
        if (!isMissing(error)) {
          throw error;
        }
      }
    }
    await vscode.workspace.getConfiguration("tasker").update(
      "boards", [...boardSettings(), setting], vscode.ConfigurationTarget.Global
    );
    await refreshBoards();
    openBoard(getBoard(root.toString()));
  }

  function run(command: string, fn: (...args: string[]) => unknown) {
    return vscode.commands.registerCommand(command, async (...args: string[]) => {
      try {
        await boardList;
        await fn(...args);
      } catch (error) {
        await vscode.window.showErrorMessage(`Tasker: ${messageOf(error)}`);
      }
    });
  }

  const boardsView = vscode.window.createTreeView<string>("tasker.boards", {
    treeDataProvider: {
      onDidChangeTreeData: treeChanged.event,
      getChildren: async () => {
        await boardList;
        return [allTickets, ...boards.keys()];
      },
      getTreeItem: id => {
        const board = boards.get(id);
        const item = new vscode.TreeItem(board?.name ?? "All Tickets");
        item.id = id;
        item.tooltip = board?.root.fsPath ?? "Tickets from every Tasker board";
        item.iconPath = new vscode.ThemeIcon(board ? "project" : "list-flat");
        item.command = {
          command: board ? "tasker.openBoard" : "tasker.allTickets",
          title: item.label as string,
          arguments: board ? [id] : [],
        };
        return item;
      },
    },
  });

  context.subscriptions.push(
    treeChanged,
    boardsView,
    { dispose: () => {
      disposed = true;
      clearTimeout(timer);
      libraryWatchers.forEach(watcher => watcher.dispose());
      boardWatchers.splice(0).forEach(watcher => watcher.dispose());
      panels.forEach(({ panel }) => panel.dispose());
    } },
    boardsView.onDidChangeVisibility(({ visible }) => {
      if (visible) void refreshBoards();
    }),
    vscode.window.onDidChangeWindowState(({ focused }) => {
      if (focused) void refreshBoards();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { void refreshBoards(); }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => { void refreshBoards(); }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration("tasker.boards") || event.affectsConfiguration("tasker.libraryPath")) {
        void refreshBoards();
      }
    }),
    run("tasker.openBoard", async id => {
      const board = id ? getBoard(id) : await pickBoard("Choose a Tasker board");
      if (board) {
        openBoard(board);
      }
    }),
    run("tasker.allTickets", () => openBoard()),
    run("tasker.refresh", () => refreshBoards(true)),
    run("tasker.quickCapture", quickCapture),
    run("tasker.addBoard", addBoard),
    run("tasker.createBoard", createBoard),
    run("tasker.linkWorkspace", linkWorkspace),
  );
  void refreshBoards();
}

function webviewHtml(webview: vscode.Webview, dist: vscode.Uri): string {
  const nonce = randomBytes(24).toString("base64");
  const asset = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(dist, file));
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} data:; font-src ${webview.cspSource} data:;">
  <link rel="stylesheet" href="${asset("tasker.css")}">
  <title>Tasker</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${asset("tasker.js")}" type="module"></script>
</body>
</html>`;
}
