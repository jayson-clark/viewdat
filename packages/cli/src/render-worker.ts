/** The script `viewdat render-worker init` writes. */
export function renderWorkerScript(out: string, registryModule: string, exportName: string): string {
  if (exportName !== "default" && !/^[A-Za-z_$][\w$]*$/.test(exportName)) throw new Error(`--export ${exportName} isn't a JavaScript name`);
  const binding = exportName === "default" ? "registry" : exportName;
  const from = JSON.stringify(registryModule);
  const imported = exportName === "default" ? `import registry from ${from};` : `import { ${exportName} } from ${from};`;
  return `// Renders this app's Viewdat pages for a server written in another language. The server starts it
// (for example \`npx tsx ${out}\`) and sends one JSON request per line on stdin; each answer is one line on
// stdout. Give it the setup the client hydrates with (wrap, breakpoints, theme, allowUrls), or the markup won't match.
// Docs: https://jayson-clark.github.io/viewdat/guide/client#servers-in-other-languages
import { serveRenderWorker } from "@viewdat/react-dom/server";
${imported}

await serveRenderWorker({ registry: ${binding} });
`;
}
