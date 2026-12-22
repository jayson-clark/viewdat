import { parseArgs, USAGE, UsageError } from "./args.js";
import { commands, type CliIO } from "./commands.js";

export type { CliIO } from "./commands.js";
export { loadCatalog, loadChecked, sectionsManifest, stringifyCatalog, type LoadOptions } from "./load.js";
export { takeSnapshots, type SnapshotOptions, type SnapshotRecord } from "./snapshot.js";

/** Runs the CLI. Returns the exit code. */
export async function main(argv: string[], io: CliIO = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }): Promise<number> {
  try {
    const parsed = parseArgs(argv);
    if (!parsed) {
      io.out(`${USAGE}\n`);
      return 0;
    }
    const { flags } = parsed;
    const [name, ...args] = parsed.args;
    const command = commands.get(name ?? "");
    if (!command) throw new UsageError();
    for (const flag of flags.keys()) if (!command.flags.includes(flag)) throw new UsageError(`viewdat ${name}: unknown option --${flag}`);
    return await command.run({ args, flags, io });
  } catch (e) {
    const usage = e instanceof UsageError;
    io.err(`${(e as Error).message || (usage ? USAGE : String(e))}\n`);
    return usage ? 2 : 1;
  }
}
