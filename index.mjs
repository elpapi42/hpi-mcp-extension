import { fileURLToPath } from "node:url";
import { createExtension } from "./runtime.mjs";

// Locate configuration from the installed entry point, never from the daemon's process.cwd().
const cwd = fileURLToPath(new URL("../../../", import.meta.url));
const { extension } = await createExtension({ cwd, signals: true });
export default extension;
