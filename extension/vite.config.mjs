import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const frontendRequire = createRequire(new URL("../frontend/package.json", import.meta.url));
const solid = frontendRequire("vite-plugin-solid");
const localPath = (relativePath) => fileURLToPath(new URL(relativePath, import.meta.url));

export default {
  plugins: [solid()],
  base: "/",
  publicDir: false,
  resolve: {
    dedupe: ["solid-js", "@solidjs/router"],
    alias: { "~@stackoverflow/stacks-icons": "@stackoverflow/stacks-icons" },
  },
  build: {
    outDir: localPath("./dist/webview"),
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      input: localPath("./webview/index.jsx"),
      output: {
        entryFileNames: "tasker.js",
        assetFileNames: (asset) => asset.name?.endsWith(".css")
          ? "tasker.css" : "[name][extname]",
      },
    },
  },
};
