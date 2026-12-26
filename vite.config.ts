import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

const packageRoot = fileURLToPath(new URL(".", import.meta.url));
const source = (file: string) => resolve(packageRoot, "src", file);
const legalBanner = `/*! Vega visual novel engine. See LICENSE and THIRD_PARTY_NOTICES.md. */`;

export default defineConfig({
  // This package is consumed from other applications. Asset URLs must remain
  // relative to the emitted module instead of resolving against a host's root.
  base: "./",
  plugins: [
    vue({ template: { compilerOptions: { isCustomElement: (tag) => tag.startsWith("md-") } } }),
    {
      name: "vega-external-wasm",
      enforce: "pre",
      transform(code, id) {
        if (id.endsWith("/generated/vega_wasm.js")) return code.replace("vega_wasm_bg.wasm", "vega_wasm_bg.wasm?no-inline");
      },
    },
  ],
  build: {
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    emptyOutDir: true,
    // Leave dynamic imports to the consuming application. A preloaded library
    // would otherwise get a second preload wrapper when bundled by Vite.
    lib: {
      formats: ["es"],
      cssFileName: "styles",
      entry: {
        index: source("index.ts"),
        audio: source("audio-entry.ts"),
        encoding: source("encoding-entry.ts"),
        engine: source("engine-entry.ts"),
        web: source("web-entry.ts"),
        "web-ui": source("web-ui-entry.ts"),
        "story-resources": source("story-resources-entry.ts"),
        "host-resources": source("host-resources-entry.ts"),
        marketplace: source("marketplace-entry.ts"),
        plugin: source("plugin-entry.ts"),
        shell: source("shell-entry.ts"),
        preview: source("preview-entry.ts"),
        "renderer-kit": source("renderer-kit-entry.ts"),
        runtime: source("runtime-entry.ts"),
        vue: source("vue-entry.ts"),
        "vue-controls": source("vue-controls-entry.ts"),
        "vue-player": source("vue-player-entry.ts"),
        "vue-text": source("vue-text-entry.ts"),
      },
    },
    rollupOptions: {
      external: [
        /^@haneoka\/vega-protocol(?:\/|$)/,
        /^@lucide\/vue(?:\/|$)/,
        /^@material\/web(?:\/|$)/,
        "gifenc",
        "howler",
        "mediabunny",
        "popmotion",
        "three",
        "vue",
      ],
      preserveEntrySignatures: "strict",
      output: {
        assetFileNames: (assetInfo) =>
          assetInfo.names.some((name) => name.endsWith(".css")) ? "styles.css" : "assets/[name]-[hash][extname]",
        banner: legalBanner,
        entryFileNames: "[name].js",
        format: "es",
        preserveModules: true,
        preserveModulesRoot: resolve(packageRoot, "src"),
      },
    },
    minify: false,
    sourcemap: false,
    target: "es2022",
  },
});
