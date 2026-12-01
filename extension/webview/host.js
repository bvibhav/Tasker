import { onHostMessage, request } from "./bridge";

const knownKey = ({ lane, name }) => JSON.stringify([lane, name]);

export function createBoardHost(board, report) {
  let known = new Map();
  let writes = Promise.resolve();
  let failedEdit = false;
  const listeners = new Set();

  function notify() {
    const pending = writes;
    void pending.then(() => {
      if (pending !== writes) {
        notify();
        return;
      }
      if (!failedEdit) for (const callback of listeners) callback();
    });
  }

  const dispose = onHostMessage("refresh", notify);

  // Keep the web app's request contract at this boundary. The only I/O is the
  // typed board operations sent to the extension host.
  async function dispatch(url, options) {
    const path = url.match(/\/_api\/(.*)$/)?.[1];
    const [resource, ...names] = (path ?? "").split("/").map(decodeURIComponent);
    const method = options.method ?? "GET";

    if (method === "GET") {
      if (resource === "title") return new Response(board.name);
      if (resource === "tags" || resource === "sort") return Response.json(await request(resource));
      if (resource === "resource" && !names.length) {
        const resources = await request("resources");
        known = new Map(resources.flatMap(lane => lane.files.map(file => [
          knownKey({ lane: lane.name, name: file.name }), file.content,
        ])));
        return Response.json(resources);
      }
    }

    if (resource === "image" && method === "POST") {
      const file = options.body.get("file");
      const encoded = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onload = () => resolve(reader.result.split(",")[1]);
        reader.readAsDataURL(file);
      });
      return new Response(await request("uploadImage", file.name, encoded));
    }

    const body = options.body ? JSON.parse(options.body) : {};
    if (resource === "tags" && method === "PATCH") {
      await request("saveTags", body);
      return new Response(null, { status: 204 });
    }
    if (resource === "sort" && method === "PUT") {
      await request("saveSort", body);
      return new Response(null, { status: 204 });
    }
    if (resource !== "resource" || names.length < 1 || names.length > 2) {
      throw new Error("Unknown board request.");
    }

    const [lane, filename] = names;
    if (filename && !filename.endsWith(".md")) throw new Error("Invalid ticket filename.");
    const card = filename ? { lane, name: filename.slice(0, -3) } : null;

    if (method === "POST") {
      if (card) {
        await request("createCard", card);
        known.set(knownKey(card), "");
      } else {
        await request("createLane", lane);
      }
      return new Response(null, { status: 201 });
    }

    if (method === "DELETE") {
      if (card) {
        await request("deleteCard", card);
        known.delete(knownKey(card));
      } else {
        await request("deleteLane", lane);
      }
      return new Response(null, { status: 204 });
    }

    if (method === "PATCH") {
      if (body.newPath) {
        // Tasks.md's rename payload is a path of raw filenames, while the
        // request URL encodes every segment.
        const [newLane, newFile] = body.newPath.replace(/^\//, "").split("/");
        if (card) {
          const to = { lane: newLane, name: newFile?.slice(0, -3) };
          if (!newFile?.endsWith(".md")) throw new Error("Invalid ticket filename.");
          if (knownKey(card) !== knownKey(to)) {
            await request("moveCard", card, to);
            known.set(knownKey(to), known.get(knownKey(card)));
            known.delete(knownKey(card));
          }
        } else {
          await request("renameLane", lane, newLane);
        }
      } else if (card && typeof body.content === "string") {
        const key = knownKey(card);
        const expected = known.get(key);
        if (body.content !== expected) {
          await request("saveCard", card, body.content, expected);
          known.set(key, body.content);
        }
      }
      return new Response(null, { status: 204 });
    }

    throw new Error("Unknown board request.");
  }

  return {
    request(url, options = {}) {
      if (!options.method || options.method === "GET") return dispatch(url, options);
      const pending = writes.then(() => dispatch(url, options));
      writes = pending.then(() => {}, error => report(error.message));
      return pending;
    },
    confirm: message => request("confirm", message),
    onRefresh(callback) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    scheduleSave: save => (content, card) => {
      if (failedEdit) return;
      void save(content, card).catch(() => { failedEdit = true; });
    },
    imageUrl: filename => `../.tasker-assets/${filename}`,
    observeEditor(container) {
      function showImages() {
        for (const image of container.querySelectorAll("img[src]")) {
          const source = image.getAttribute("src");
          const local = /^\.\.\/\.tasker-assets\/([^/?#]+)$/.exec(source);
          const legacy = /\/(?:_api\/image|api\/images)\/([^/?#]+)$/.exec("/" + source);
          const root = local ? board.assets : board.legacyImages;
          const name = (local ?? legacy)?.[1];
          if (root && name && /^[a-z0-9][a-z0-9._-]*$/i.test(name)) {
            image.srcset = root + name;
          }
        }
      }

      function syncTheme() {
        const classes = document.body.classList;
        container.classList.toggle("theme-dark__forced",
          classes.contains("vscode-dark") || classes.contains("vscode-high-contrast"));
      }

      const images = new MutationObserver(showImages);
      images.observe(container, { subtree: true, childList: true, attributes: true, attributeFilter: ["src"] });
      showImages();
      const theme = new MutationObserver(syncTheme);
      theme.observe(document.body, { attributes: true, attributeFilter: ["class"] });
      syncTheme();
      return () => {
        images.disconnect();
        theme.disconnect();
        if (failedEdit) {
          failedEdit = false;
          notify();
        }
      };
    },
    dispose,
  };
}
