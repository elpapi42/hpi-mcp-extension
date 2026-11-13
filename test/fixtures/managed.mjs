import { run } from "../../manage.mjs";

await run(process.argv.slice(2), { ui: { authorize: async (url) => {
  const result = await fetch(url);
  if (!result.ok) throw new Error("Fixture browser authorization failed");
} } });
