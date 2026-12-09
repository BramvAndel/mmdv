import { defineConfig } from "vite";

// Milkdown's block handle (the + / grip beside a hovered line) only re-locates itself
// once every 200 ms, which feels laggy. Shorten that throttle to about one frame.
const FROM = "event.clientY), 200)";
const TO = "event.clientY), 16)";
const patch = (code: string, id: string) =>
  id.includes("plugin-block") && code.includes(FROM) ? { code: code.replace(FROM, TO), map: null } : null;

export default defineConfig({
  clearScreen: false,
  // production build + any non-prebundled module
  plugins: [{ name: "fast-block-handle", enforce: "pre", transform: patch }],
  // dev server: dependencies are pre-bundled first, so patch there too
  optimizeDeps: {
    rolldownOptions: { plugins: [{ name: "fast-block-handle", transform: patch }] },
  },
});
