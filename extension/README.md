# Tasker

Tasker is an offline Kanban board for VS Code. Each lane is a folder and each ticket is a Markdown file you can edit in VS Code, sync with Git, or update with other tools.

## Use Tasker

- Open **Tasker** in the Activity Bar. **Personal** is available from the start and gets a folder when you add its first lane. Use **Tasker: Create Board** to add another board.
- Run **Tasker: Quick Capture** to choose a board, select a lane, and enter a title. An empty board starts with a **To do** lane.
- Open **All Tickets** to search across your library and registered boards, including completed tickets. Select a ticket to open it in its source board.
- Tasker refreshes when boards or ticket files change on disk. Use the **Refresh** button in the Boards view or run **Tasker: Refresh** to rescan the library and update open boards. If you edit a ticket from two places at once, Tasker keeps the disk version and leaves the draft open so you can copy it.

## Board library

The board library contains regular folders and Markdown files. By default it lives in the `boards/` folder inside Tasker's VS Code extension storage. VS Code chooses the location for the current platform and profile. On macOS with the default profile, the library is at `~/Library/Application Support/Code/User/globalStorage/tasker.tasker/boards/`.

Set `tasker.libraryPath` in VS Code user settings to use a custom library such as `~/Projects/Tasks`. A ticket there could live at `~/Projects/Tasks/Personal/To do/Book dentist.md`. Each visible subdirectory becomes a board. You can edit its files with any Markdown editor or keep the library in its own Git repo.

**Tasker: Link Workspace to Board** puts the chosen board first in Quick Capture and Open Board for that workspace. Choose **Unlink Workspace** in the same command to remove the association. Links live in VS Code user settings, so you can relink after moving a workspace or board.

Boards created in an earlier version remain available under their legacy names, including existing boards in `~/Tasker/`, the old profile-level Global board, and existing `.tasker/` folders in open workspaces. To move one into the library, move the whole board folder, including its hidden metadata and attachments, into a named subdirectory of the library.

## Open an existing Tasks.md board

Run **Tasker: Add Existing Board** and select the directory that contains the lane folders. You can register multiple boards, including nested Tasks.md projects and folders outside the current workspace. Edit or remove registrations in the user setting `tasker.boards`.

```json
"tasker.boards": [
  {
    "path": "/path/to/tasks",
    "name": "Personal",
    "legacyConfig": "/path/to/config"
  },
  {
    "path": "/path/to/tasks/Projects",
    "name": "Projects",
    "legacyConfig": "/path/to/config",
    "legacyBoardPath": "/Projects"
  }
]
```

Tasker uses the existing Markdown files directly, including Tasks.md 3.x `[tag:…]` and `[due:YYYY-MM-DD]` markers. It looks for a sibling `config` directory when you register a folder named `tasks`. Point `legacyConfig` at your old config folder to reuse its tag colours, saved ordering, and uploaded images. Set `legacyBoardPath` for a project that originally opened at a subpath.

Tasker writes new ordering and tag colour preferences in `.tasker-sort.json` and `.tasker-tags.json` at the board root. New uploads go into `.tasker-assets/` with relative links in ticket Markdown. Keep these files with the board when moving or sharing it.

See [keyboard shortcuts](../KEYBOARD_SHORTCUTS.md) for board navigation.

## Build and install

Use Node.js 22 or later and VS Code 1.96 or later. From the repository root:

```sh
git submodule update --init
npm --prefix frontend ci
npm --prefix extension ci
npm --prefix extension run package
code --install-extension extension/tasker-0.2.3.vsix
```

You can also use **Extensions: Install from VSIX…** in VS Code. For development, run `npm --prefix extension run build` and launch an Extension Development Host with `code --extensionDevelopmentPath="$PWD/extension"`.

The extension build shares the Tasks.md frontend. The installed VSIX includes its Webview assets and runs offline through the VS Code filesystem API.

Tasker is based on Tasks.md by Matheus Baldissara and retains its [MIT licence](../LICENSE). The bundled [Stacks Editor](../frontend/src/components/Stacks-Editor/LICENSE.md) is also MIT-licensed.
