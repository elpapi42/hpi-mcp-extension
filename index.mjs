import { fileURLToPath } from "node:url";
import { createExtension } from "./runtime.mjs";

// Locate configuration from the installed entry point, never from the daemon's process.cwd().
const cwd = fileURLToPath(new URL("../../../", import.meta.url));
const { extension, namespaces } = await createExtension({ cwd, signals: true });
/** One codemode namespace per server: pass to `createCodemodeExtension({ namespaces })`. */
export { namespaces };
export default extension;
