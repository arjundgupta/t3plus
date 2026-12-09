// A reader for Electron's app.asar archives, enough for t3+ to copy T3's bundled page out of
// one (inject/frontend.mjs). Plain Node reads it: no Electron, no dependency.
// An archive is a header and then every file's bytes, one after another. The header is
// [4][the next part's size], then that part: [its payload's size][the JSON's length][the JSON].
// The JSON is the folder tree, { files: { name: entry } }: a folder's entry has files of its
// own, a file's has its size and its offset after the header. A file marked unpacked is kept
// as a plain file in app.asar.unpacked, next to the archive.
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

// A name in the header that is a name: not one that would lead out of its folder once joined to a path.
const plainName = (name) => name !== "" && name !== "." && name !== ".." && !/[/\\\0]/.test(name);

// One read may return less than asked for: read on until the buffer is full.
function readAt(fd, buf, position) {
  for (let done = 0; done < buf.length; ) {
    const got = readSync(fd, buf, done, buf.length - done, position + done);
    if (got <= 0) throw new Error("app.asar ends early");
    done += got;
  }
  return buf;
}

/** The archive at `file`, open until close(). Paths are its own, with "/" between names. */
export function openAsar(file) {
  const fd = openSync(file, "r");
  let header;
  let base;
  try {
    const size = readAt(fd, Buffer.alloc(8), 0).readUInt32LE(4);
    const pickle = readAt(fd, Buffer.alloc(size), 8);
    header = JSON.parse(pickle.toString("utf8", 8, 8 + pickle.readUInt32LE(4)));
    base = 8 + size;
  } catch (e) {
    closeSync(fd);
    throw new Error(`not an asar archive: ${file} (${e.message})`);
  }
  const unpacked = `${file}.unpacked`;
  const entry = (path) => {
    let node = header;
    for (const name of path.split("/").filter(Boolean)) {
      node = node.files && Object.hasOwn(node.files, name) ? node.files[name] : null;
      if (!node || typeof node !== "object") return null;
    }
    return node;
  };
  return {
    entry,
    /**
     * Every file under the folder `dir`, at any depth: { path, size, offset, unpacked }. Links
     * are left out, and so is anything whose name is not a plain one ("..", "a/b").
     */
    list(dir) {
      const out = [];
      const walk = (node, at) => {
        for (const [name, e] of Object.entries(node.files ?? {})) {
          if (!plainName(name) || !e || typeof e !== "object") continue;
          const path = at ? `${at}/${name}` : name;
          if (e.files) walk(e, path);
          else if (!e.link) out.push({ path, size: e.size, offset: Number(e.offset), unpacked: e.unpacked === true });
        }
      };
      const root = entry(dir);
      if (root?.files) walk(root, dir.split("/").filter(Boolean).join("/"));
      return out;
    },
    /** A file's bytes, or null when the archive has no such file. */
    read(path) {
      const e = entry(path);
      if (!e || e.files || e.link || !path.split("/").filter(Boolean).every(plainName)) return null;
      if (e.unpacked) return readFileSync(join(unpacked, path));
      return readAt(fd, Buffer.allocUnsafe(e.size), base + Number(e.offset));
    },
    close: () => closeSync(fd),
  };
}
