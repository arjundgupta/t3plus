import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
const digest = (data) => createHash("sha256").update(data).digest("hex");
function safe(name) {
  if (
    typeof name !== "string" ||
    !name || name.length > 1024 || /[\x00-\x1f\\]/.test(name) ||
    name
      .split("/")
      .some(
        (p) =>
          !p ||
          p === ".." ||
          p.startsWith(".") ||
          /^(id_rsa|id_ed25519|credentials|secrets?)(\..*)?$|\.(pem|key|p12|pfx|keychain)$/i.test(p),
      )
  )
    throw Error("Only explicit relative workspace files are supported");
}
export function pack(root, names) {
  if (!Array.isArray(names) || !names.length || names.length > 200)
    throw Error("Select 1–200 files to sync");
  let size = 0;
  const base = fs.realpathSync(root);
  return [...new Set(names)].map((name) => {
    safe(name);
    const file = path.join(base, name);
    const stat = fs.lstatSync(file);
    if (
      !stat.isFile() ||
      fs.realpathSync(file) !== file ||
      (size += stat.size) > 12000000
    )
      throw Error("Workspace must contain regular files under 12 MB total");
    const data = fs.readFileSync(file);
    return {
      name,
      hash: digest(data),
      executable: Boolean(stat.mode & 0o100),
      data: data.toString("base64"),
    };
  });
}
export function unpack(dir, j, files) {
  if (!/^[a-f0-9-]{36}$/.test(j.id) || !Number.isSafeInteger(j.attempt) || j.attempt < 0)
    throw Error("Invalid transfer identity");
  if (!Array.isArray(files) || !files.length || files.length > 200 ||
      files.some((f) => typeof f?.data !== "string") ||
      files.reduce((sum, f) => sum + f.data.length, 0) > 16000800)
    throw Error("Select 1–200 files under 12 MB total");
  const root = path.join(dir, "work", j.id + "-" + j.attempt);
  const tmp = root + "-" + crypto.randomUUID();
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  try {
    let total = 0;
    for (const { name, hash, data, executable } of files) {
      safe(name);
      const file = path.join(tmp, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const buffer = Buffer.from(data, "base64");
      if ((total += buffer.length) > 12000000) throw Error("Transfer size exceeds 12 MB");
      if (digest(buffer) !== hash) throw Error("Transfer hash mismatch");
      fs.writeFileSync(file, buffer, {
        flag: "wx",
        mode: executable ? 0o700 : 0o600,
      });
    }
    if (!fs.existsSync(root)) fs.renameSync(tmp, root);
    if (fs.lstatSync(root).isSymbolicLink()) throw Error("Invalid checkpoint directory");
    const hashes = pack(
      root,
      files.map((f) => f.name),
    );
    if (hashes.some((f, i) => f.hash !== files[i].hash))
      throw Error("Destination differs from checkpoint");
    return root;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
