import { randomUUID } from "node:crypto";
import * as vscode from "vscode";

const fs = vscode.workspace.fs;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export interface Board {
  id: string;
  name: string;
  root: vscode.Uri;
  legacyConfig?: vscode.Uri;
  legacyBoardPath?: string;
}

type SortOrder = Record<string, string[]>;
type TagColors = Record<string, string>;

type CardRef = { lane: string; name: string };
type Card = { name: string; content: string; createdAt: string; lastUpdated: string };

export function isMissing(error: unknown): boolean {
  return error instanceof vscode.FileSystemError && error.code === "FileNotFound";
}

export function isTitle(value: string): boolean {
  return Boolean(value.trim()) && !value.startsWith(".") && !/[<>:"/\\|?*\x00-\x1f]/.test(value)
    && !/[. ]$/.test(value) && !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(value);
}

function child(root: vscode.Uri, name: string): vscode.Uri {
  // Existing board names can use characters that Tasker avoids when creating new files.
  if (typeof name !== "string" || !name.trim() || name.startsWith(".") || /[/\\\x00]/.test(name)) {
    throw new Error("Invalid board item name.");
  }
  return vscode.Uri.joinPath(root, name);
}

async function requireType(uri: vscode.Uri, type: vscode.FileType): Promise<void> {
  if ((await fs.stat(uri)).type !== type) {
    throw new Error("Tasker cannot edit this file or directory.");
  }
}

async function entries(uri: vscode.Uri, allowMissing = false): Promise<[string, vscode.FileType][]> {
  try {
    await requireType(uri, vscode.FileType.Directory);
    return await fs.readDirectory(uri);
  } catch (error) {
    if (allowMissing && isMissing(error)) {
      return [];
    }
    throw error;
  }
}

export async function listDirectories(root: vscode.Uri): Promise<string[]> {
  return (await entries(root, true))
    .filter(([name, type]) => type === vscode.FileType.Directory && !name.startsWith("."))
    .map(([name]) => name);
}

async function readText(uri: vscode.Uri): Promise<string> {
  return decoder.decode(await fs.readFile(uri));
}

async function readJson(uri: vscode.Uri): Promise<unknown> {
  try {
    return JSON.parse(await readText(uri));
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }
    throw error;
  }
}

function records(value: unknown): [string, unknown][] {
  return value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : [];
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

function isColor(value: unknown): value is string {
  return typeof value === "string" && /^var\(--color-alt-[1-7]\)$|^#[\da-f]{3,8}$/i.test(value);
}

export function assetRoot(board: Board): vscode.Uri {
  return vscode.Uri.joinPath(board.root, ".tasker-assets");
}

export function legacyImages(board: Board): vscode.Uri | undefined {
  return board.legacyConfig && vscode.Uri.joinPath(board.legacyConfig, "images");
}

export class BoardStorage {
  constructor(readonly board: Board) {}

  listLanes(): Promise<string[]> {
    return listDirectories(this.board.root);
  }

  async load() {
    const [resources, tags, sort] = await Promise.all([this.resources(), this.tags(), this.sort()]);
    return { resources, tags, sort };
  }

  async resources() {
    const lanes = await this.listLanes();
    return Promise.all(lanes.map(async lane => {
      const root = child(this.board.root, lane);
      const names = (await entries(root, true))
        .filter(([name, type]) => type === vscode.FileType.File && name.endsWith(".md") && !name.startsWith("."))
        .map(([name]) => name);
      const files = await Promise.all(names.map(async (name): Promise<Card | undefined> => {
        try {
          const uri = child(root, name);
          const [content, stat] = await Promise.all([readText(uri), fs.stat(uri)]);
          return {
            name: name.slice(0, -3),
            content,
            createdAt: new Date(stat.ctime).toISOString(),
            lastUpdated: new Date(stat.mtime).toISOString(),
          };
        } catch (error) {
          if (!isMissing(error)) {
            throw error;
          }
        }
      }));
      return { name: lane, files: files.filter((file): file is Card => file !== undefined) };
    }));
  }

  async tags(): Promise<TagColors> {
    return Object.fromEntries(records(await this.metadata("tags")).filter(
      (entry): entry is [string, string] => isColor(entry[1])
    ));
  }

  async sort(): Promise<SortOrder> {
    return Object.fromEntries(records(await this.metadata("sort")).filter(
      (entry): entry is [string, string[]] => isStringList(entry[1])
    ));
  }

  private async metadata(name: "sort" | "tags") {
    const local = await readJson(this.sidecar(name));
    if (local !== undefined || !this.board.legacyConfig) {
      return local;
    }
    const legacy = await readJson(vscode.Uri.joinPath(this.board.legacyConfig, `${name}.json`));
    const key = this.board.legacyBoardPath ?? "";
    return records(legacy).find(([boardPath]) => boardPath === key)?.[1];
  }

  private sidecar(name: "sort" | "tags") {
    return vscode.Uri.joinPath(this.board.root, `.tasker-${name}.json`);
  }

  async saveSort(value: unknown): Promise<void> {
    const sort = Object.fromEntries(records(value).filter(([, names]) => isStringList(names)));
    if (JSON.stringify(sort) !== JSON.stringify(await this.sort())) {
      await this.saveMetadata("sort", sort);
    }
  }

  async saveTags(value: unknown): Promise<void> {
    const tags = Object.fromEntries(records(value).filter(([, color]) => isColor(color)));
    await this.saveMetadata("tags", { ...await this.tags(), ...tags });
  }

  private async saveMetadata(name: "sort" | "tags", value: object): Promise<void> {
    await requireType(this.board.root, vscode.FileType.Directory);
    await this.writeNewFile(this.sidecar(name), encoder.encode(JSON.stringify(value, null, 2) + "\n"), true);
  }

  private async writeNewFile(uri: vscode.Uri, bytes: Uint8Array, overwrite = false) {
    const temporary = vscode.Uri.joinPath(uri, "..", `.tasker-${randomUUID()}.tmp`);
    await fs.writeFile(temporary, bytes);
    try {
      await fs.rename(temporary, uri, { overwrite });
    } catch (error) {
      await fs.delete(temporary).then(undefined, () => undefined);
      throw error;
    }
  }

  async createLane(lane: string, acceptExisting = false): Promise<void> {
    if (!isTitle(lane)) {
      throw new Error("Enter a valid lane name.");
    }
    await fs.createDirectory(this.board.root);
    await requireType(this.board.root, vscode.FileType.Directory);
    if (!acceptExisting && (await this.listLanes()).includes(lane)) {
      throw new Error("A lane with this name already exists.");
    }
    const target = child(this.board.root, lane);
    await fs.createDirectory(target);
    await requireType(target, vscode.FileType.Directory);
  }

  private async laneUri(lane: string): Promise<vscode.Uri> {
    await requireType(this.board.root, vscode.FileType.Directory);
    const uri = child(this.board.root, lane);
    await requireType(uri, vscode.FileType.Directory);
    return uri;
  }

  private async cardUri({ lane, name }: CardRef): Promise<vscode.Uri> {
    return child(await this.laneUri(lane), `${name}.md`);
  }

  async createCard(card: CardRef): Promise<void> {
    if (!isTitle(card.name)) {
      throw new Error("Enter a valid ticket title.");
    }
    await this.writeNewFile(await this.cardUri(card), new Uint8Array());
  }

  async renameLane(from: string, to: string): Promise<void> {
    if (!isTitle(to)) {
      throw new Error("Enter a valid lane name.");
    }
    await fs.rename(await this.laneUri(from), child(this.board.root, to), { overwrite: false });
  }

  async moveCard(from: CardRef, to: CardRef): Promise<void> {
    if (from.name !== to.name && !isTitle(to.name)) {
      throw new Error("Enter a valid ticket title.");
    }
    const uri = await this.cardUri(from);
    await requireType(uri, vscode.FileType.File);
    await fs.rename(uri, await this.cardUri(to), { overwrite: false });
  }

  async saveCard(card: CardRef, content: string, expected: string): Promise<void> {
    if (typeof content !== "string" || typeof expected !== "string") {
      throw new Error("Invalid ticket content.");
    }
    const uri = await this.cardUri(card);
    await requireType(uri, vscode.FileType.File);
    const document = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
    if (document?.isDirty || await readText(uri) !== expected) {
      throw new Error(`“${card.name}” changed on disk or has unsaved editor changes. Copy your draft before reopening the ticket.`);
    }
    await fs.writeFile(uri, encoder.encode(content));
  }

  async deleteLane(lane: string): Promise<void> {
    await fs.delete(await this.laneUri(lane), { recursive: true, useTrash: true });
  }

  async deleteCard(card: CardRef): Promise<void> {
    const uri = await this.cardUri(card);
    await requireType(uri, vscode.FileType.File);
    await fs.delete(uri, { useTrash: true });
  }

  async uploadImage(filename: string, base64: string): Promise<string> {
    const extension = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i.exec(filename)?.[0].toLowerCase();
    if (!extension || typeof base64 !== "string") {
      throw new Error("Select a supported image file.");
    }
    await requireType(this.board.root, vscode.FileType.Directory);
    const root = assetRoot(this.board);
    await fs.createDirectory(root);
    await requireType(root, vscode.FileType.Directory);
    const name = randomUUID() + extension;
    await this.writeNewFile(child(root, name), Buffer.from(base64, "base64"));
    return name;
  }
}
