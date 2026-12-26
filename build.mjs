import { copyFile, readdir } from "node:fs/promises";

const root = new URL("./", import.meta.url);
for (const [file, source] of [
  ["style.css", "src/style.css"],
  ["flower.svg", "src/flower.svg"],
]) {
  await copyFile(new URL(source, root), new URL(`dist/${file}`, root));
}
// A packed SDK is a standalone distribution. Refuse stray build products.
const expected = ["index", "protocol", "node"].flatMap((name) => [`${name}.js`, `${name}.d.ts`]);
expected.push("style.css", "flower.svg");
const files = await readdir(new URL("dist/", root));
if (files.sort().join() !== expected.sort().join())
  throw Error("Unexpected SDK output. Check dist/ before packaging.");
