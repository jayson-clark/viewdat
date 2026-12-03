// Metro in the pnpm monorepo: watch the repo root so workspace packages
// (@viewdat/*, @example/catalog) are part of the bundle graph, and resolve
// node_modules from this package first, then the root.
const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, "../..");

const config = getDefaultConfig(projectRoot);

config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [path.resolve(projectRoot, "node_modules"), path.resolve(workspaceRoot, "node_modules")];
// pnpm links workspace packages and their dependencies with symlinks.
config.resolver.unstable_enableSymlinks = true;
// @viewdat/* expose dist/ through package.json "exports" (`types` + `default`).
config.resolver.unstable_enablePackageExports = true;
config.resolver.unstable_conditionNames = ["react-native", "import", "require", "default"];

module.exports = config;
