import { copyFile } from "node:fs/promises";

const files = {
  "../LICENSE": "./LICENSE.txt",
  "../KEYBOARD_SHORTCUTS.md": "./dist/KEYBOARD_SHORTCUTS.md",
  "../frontend/src/components/Stacks-Editor/LICENSE.md": "./dist/Stacks-Editor-LICENSE.md",
};

await Promise.all(Object.entries(files).map(([source, destination]) =>
  copyFile(new URL(source, import.meta.url), new URL(destination, import.meta.url))
));
