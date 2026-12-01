import { randomBytes } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import * as vscode from "vscode";
import { assetRoot, Board, BoardStorage, isMissing, isTitle, legacyImages } from "./storage";

type BoardSetting = { path: string; name?: string; legacyConfig?: string; legacyBoardPath?: string };
type Ticket = { lane: string; name: string };
type Panel = { panel: vscode.WebviewPanel; ticket?: Ticket; ready: boolean };

const allTickets = "all";
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

export function activate(context: vscode.ExtensionContext) {
  const boards = new Map<string, Board>();
  const panels = new Map<string, Panel>();
  const writes = new Map<string, Promise<unknown>>();
  const watchers: vscode.Disposable[] = [];
  const treeChanged = new vscode.EventEmitter<void>();
  const dirtyBoards = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function boardSettings() {
    return vscode.workspace.getConfiguration("tasker").get<BoardSetting[]>("boards", []);
  }

  function refreshBoards() {
    const nextBoards = new Map<string, Board>();
    function add(root: vscode.Uri, name: string, extra: Partial<Board> = {}) {
      const id = root.toString();
      nextBoards.set(id, { id, name, root, ...extra });
    }

    add(vscode.Uri.joinPath(context.globalStorageUri, "board"), "Global");
    for (const folder of vscode.workspace.isTrusted ? vscode.workspace.workspaceFolders ?? [] : []) {
      add(vscode.Uri.joinPath(folder.uri, ".tasker"), folder.name);
    }
    for (const setting of boardSettings()) {
      if (!setting || typeof setting.path !== "string" || !isAbsolute(setting.path)) {
        continue;
      }
      add(vscode.Uri.file(setting.path), setting.name || basename(setting.path), {
        legacyConfig: setting.legacyConfig && isAbsolute(setting.legacyConfig)
          ? vscode.Uri.file(setting.legacyConfig) : undefined,
        legacyBoardPath: setting.legacyBoardPath,
      });
    }

    for (const [id, entry] of panels) {
      if (id !== allTickets && JSON.stringify(boards.get(id)) !== JSON.stringify(nextBoards.get(id))) {
        entry.panel.dispose();
      }
    }
    boards.clear();
    nextBoards.forEach((board, id) => boards.set(id, board));
    watchers.splice(0).forEach(watcher => watcher.dispose());

    for (const board of boards.values()) {
      watch(board.root, "**", uri => {
        const path = uri.path.slice(board.root.path.length + 1);
        const parts = path.split("/");
        if (path === ".tasker-tags.json" || path === ".tasker-sort.json" ||
            (parts.every(part => !part.startsWith(".")) &&
              (parts.length === 1 || (parts.length === 2 && path.endsWith(".md"))))) {
          invalidate(board.id);
        }
      });
      if (board.legacyConfig) {
        watch(board.legacyConfig, "{sort,tags}.json", () => invalidate(board.id));
      }
    }

    treeChanged.fire();
    void panels.get(allTickets)?.panel.webview.postMessage({ type: "refresh" });
  }

  function watch(root: vscode.Uri, pattern: string, listener: (uri: vscode.Uri) => void) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, pattern));
    watchers.push(watcher, watcher.onDidCreate(listener), watcher.onDidChange(listener), watcher.onDidDelete(listener));
  }

  function invalidate(id: string) {
    dirtyBoards.add(id);
    clearTimeout(timer);
    timer = setTimeout(() => {
      for (const [key, { panel }] of panels) {
        if (key === allTickets || dirtyBoards.has(key)) {
          void panel.webview.postMessage({ type: "refresh" });
        }
      }
      dirtyBoards.clear();
    }, 120);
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
    const items = Array.from(boards.values(), board => ({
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
    panel.onDidDispose(() => {
      messages.dispose();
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
    refreshBoards();
    openBoard(getBoard(root.toString()));
  }

  function run(command: string, fn: (...args: string[]) => unknown) {
    return vscode.commands.registerCommand(command, async (...args: string[]) => {
      try {
        await fn(...args);
      } catch (error) {
        await vscode.window.showErrorMessage(`Tasker: ${messageOf(error)}`);
      }
    });
  }

  context.subscriptions.push(
    treeChanged,
    { dispose: () => {
      clearTimeout(timer);
      watchers.splice(0).forEach(watcher => watcher.dispose());
      panels.forEach(({ panel }) => panel.dispose());
    } },
    vscode.workspace.onDidChangeWorkspaceFolders(refreshBoards),
    vscode.workspace.onDidGrantWorkspaceTrust(refreshBoards),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration("tasker.boards")) {
        refreshBoards();
      }
    }),
    vscode.window.registerTreeDataProvider("tasker.boards", {
      onDidChangeTreeData: treeChanged.event,
      getChildren: () => [allTickets, ...boards.keys()],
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
    } satisfies vscode.TreeDataProvider<string>),
    run("tasker.openBoard", async id => {
      const board = id ? getBoard(id) : await pickBoard("Choose a Tasker board");
      if (board) {
        openBoard(board);
      }
    }),
    run("tasker.allTickets", () => openBoard()),
    run("tasker.quickCapture", quickCapture),
    run("tasker.addBoard", addBoard),
  );
  refreshBoards();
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
