import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Built into the package's dist/ui, which `viewdat devtools` serves.
export default defineConfig({
  base: "./",
  plugins: [react()],
  build: { outDir: "../dist/ui", emptyOutDir: true },
});
