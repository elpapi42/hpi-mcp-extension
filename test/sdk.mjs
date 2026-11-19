// The tests that run the extension inside Headless Pi take the SDK, and the packages the SDK depends on, from one
// folder: HPI_SDK when it is set (the folder of a built SDK package), otherwise the SDK installed on this machine.
// Node resolves a package from another folder only with --experimental-import-meta-resolve, which `npm test` passes.
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const sdk = process.env.HPI_SDK ?? join(homedir(), ".local", "lib", "node_modules", "@elpapi42", "headless-pi-sdk");
const entry = pathToFileURL(join(sdk, "dist", "index.js"));
const own = (file) => import(pathToFileURL(join(sdk, "dist", file)).href);
const dependency = (specifier) => import(import.meta.resolve(specifier, entry));

export const { Runtime } = await own("daemon/harness.js");
export const { Activities } = await own("daemon/activities.js");
export const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await dependency("@earendil-works/pi-ai");
export const { getCurrentTools } = await dependency("@earendil-works/pi-ai/utils/transcript");
