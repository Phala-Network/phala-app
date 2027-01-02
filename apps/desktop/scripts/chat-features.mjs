import { copyFile } from "node:fs/promises";
import path from "node:path";
import targets from "./features.json" with { type: "json" };

const root = path.resolve(import.meta.dirname, "..");

/** Select static imports in the staged copy. A phone starts with the web copy but has its own selection. */
export async function selectFeatures(directory, target, features = targets[target].features) {
  const folder = "src/nsh/chat/package";
  const writes = features.includes("document-writes");
  if (writes && !features.includes("documents")) throw new Error("Writing from chat needs documents");
  await copyFile(path.join(root, folder, writes ? "document-writes.ts" : "without-document-writes.ts"), path.join(directory, folder, "document-writes.ts"));
  const read = features.includes("folder-read");
  const create = features.includes("folder-create");
  if (create && !read) throw new Error("New files need folder-read");
  for (const file of ["folder-create.ts", "folder-create-ui.ts"]) await copyFile(path.join(root, folder, create ? `with-${file}` : file), path.join(directory, folder, file));
  if (read && (!features.includes("chat") || !target.startsWith("desktop-"))) throw new Error("Folder access needs desktop Chat");
  for (const file of ["folder-read.ts", "folder-ui.ts"]) await copyFile(path.join(root, folder, read ? `with-${file}` : file), path.join(directory, folder, file));
  for (const name of ["documents", "computer"]) {
    for (const file of [`${name}.ts`, `${name}-ui.ts`]) {
      const source = features.includes(name) ? file : `without-${file}`;
      await copyFile(path.join(root, folder, source), path.join(directory, folder, file));
    }
  }
}
