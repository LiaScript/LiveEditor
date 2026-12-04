import * as Y from "yjs";

import { IndexeddbPersistence } from "y-indexeddb";
import { GenericProvider } from "y-generic";
import { PeerJSTransport } from "y-generic/dist/providers/peerjs";
import { WebSocketTransport } from "y-generic/dist/providers/websocket";
// peerjs is heavy (WebRTC) and only needed for the "webrtc" connection mode, so
// it is loaded on demand in the constructor to keep it out of the editor's
// startup bundle (see the "webrtc" case below).

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** File extensions that should be opened as editable text in the editor. */
const TEXT_EXTENSIONS = new Set([
  "md", "markdown", "txt", "text", "log",
  "js", "mjs", "cjs", "jsx", "ts", "tsx", "json", "jsonc",
  "css", "scss", "less", "html", "htm", "xml",
  "csv", "tsv", "yaml", "yml", "toml", "ini", "cfg", "conf", "env",
  "py", "rb", "php", "java", "c", "h", "cpp", "hpp", "cs", "go", "rs",
  "sh", "bash", "zsh", "sql", "r", "lua", "pl", "swift", "kt", "dart",
  "vue", "svelte", "gitignore", "lia",
]);

/** File extensions that should be displayed as an image. */
const IMAGE_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "ico", "svg",
]);

/** File extensions that should be played as audio. */
const AUDIO_EXTENSIONS = new Set([
  "mp3", "ogg", "wav", "flac", "aac", "opus", "m4a",
]);

/** File extensions that should be played as a video. */
const VIDEO_EXTENSIONS = new Set([
  "webm", "mp4", "ogv", "ogg", "mov", "avi", "mkv", "m4v",
]);

/**
 * Decode a text file for the editor. A UTF-8 BOM is cut off and "\r\n" / "\r"
 * become "\n" (Monaco drops / converts both, which would shift every y-monaco
 * offset); both are reported, so that readFileData() can restore the bytes.
 * Bytes that aren't valid UTF-8 (legacy Latin-1 files) are read as
 * Windows-1252, so umlauts survive instead of turning into U+FFFD.
 */
function decodeText(bytes: Uint8Array): { text: string; bom: boolean; crlf: boolean } {
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const body = bom ? bytes.subarray(3) : bytes;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    text = new TextDecoder("windows-1252").decode(body);
  }
  return { text: text.replace(/\r\n?/g, "\n"), bom, crlf: text.includes("\r\n") };
}

function encodeText(text: string, bom?: boolean, crlf?: boolean): Uint8Array {
  const body = new TextEncoder().encode(crlf ? text.replace(/\n/g, "\r\n") : text);
  if (!bom) return body;
  const out = new Uint8Array(body.byteLength + 3);
  out.set([0xef, 0xbb, 0xbf]);
  out.set(body, 3);
  return out;
}

function extensionOf(path: string): string {
  const name = path.split("/").pop() || "";
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** Decide whether a path should be treated as editable text. */
export function isTextFile(path: string, mime?: string): boolean {
  const m = (mime || "").toLowerCase();
  if (m.startsWith("image/")) return false;
  if (m.startsWith("text/")) return true;
  if (m === "application/json" || m === "application/javascript" || m === "application/xml")
    return true;
  const ext = extensionOf(path);
  // SVG is XML and editable, but we prefer to display it as an image.
  if (ext === "svg") return false;
  return TEXT_EXTENSIONS.has(ext);
}

/** Decide whether a path should be displayed as an image. */
export function isImageFile(path: string, mime?: string): boolean {
  if ((mime || "").toLowerCase().startsWith("image/")) return true;
  return IMAGE_EXTENSIONS.has(extensionOf(path));
}

export function isAudioFile(path: string, mime?: string): boolean {
  if (TEXT_EXTENSIONS.has(extensionOf(path))) return false;
  if ((mime || "").toLowerCase().startsWith("audio/")) return true;
  return AUDIO_EXTENSIONS.has(extensionOf(path));
}

/** Decide whether a path should be played as a video. */
export function isVideoFile(path: string, mime?: string): boolean {
  // browsers report .ts (TypeScript) as video/mp2t; a text extension wins
  if (TEXT_EXTENSIONS.has(extensionOf(path))) return false;
  if ((mime || "").toLowerCase().startsWith("video/")) return true;
  return VIDEO_EXTENSIONS.has(extensionOf(path));
}

/** Decide whether a path should be displayed as a PDF document. */
export function isPdfFile(path: string, mime?: string): boolean {
  if ((mime || "").toLowerCase() === "application/pdf") return true;
  return extensionOf(path) === "pdf";
}

export type FileType = "file" | "folder";

export interface FileMeta {
  type: FileType;
  mime?: string;
  size?: number;
  /** True for the entry backed by the main course document (see mainPath). */
  main?: boolean;
  /** text file had a UTF-8 BOM; readFileData() puts it back */
  bom?: boolean;
  /** text file had "\r\n" line endings; readFileData() puts them back */
  crlf?: boolean;
}

export interface FileEntry {
  path: string;
  meta: FileMeta;
}

/**
 * A ProjectDoc bundles the shared Yjs document for a single LiaScript project
 * (identified by its storageId) together with its network provider and
 * IndexedDB persistence. Both the Monaco editor and the file explorer use the
 * SAME instance so that every mutation is automatically persisted and synced.
 *
 *  - `content`  : Y.Text       -> the single editable LiaScript markdown file
 *  - `blob`     : Y.Map        -> legacy inline media, keyed by `hash+ending`
 *  - `files`    : Y.Map<FileMeta> -> the file-explorer tree (path -> metadata)
 *  - `fileData` : Y.Map<Uint8Array> -> binary content of explorer files (path -> bytes)
 */
export class ProjectDoc {
  readonly storageId: string;
  readonly ydoc: Y.Doc;
  // Not readonly: for the "webrtc" connection the provider is created
  // asynchronously (peerjs is loaded on demand, see constructor), so it starts
  // as null and is set later via setProvider().
  provider: any | null = null;
  readonly idb: IndexeddbPersistence;
  readonly content: Y.Text;
  readonly blob: Y.Map<any>;
  readonly files: Y.Map<FileMeta>;
  readonly fileData: Y.Map<Uint8Array>;
  readonly fileText: Y.Map<Y.Text>;
  /** project-level settings; currently holds `mainPath` (see getMainPath). */
  readonly meta: Y.Map<any>;

  /** internal reference counter for shared lifetime management */
  refCount = 0;
  destroyed = false;
  /** set by handOffProjectDoc(): the next acquirer takes over a reference */
  handoff = false;

  /** callbacks waiting for the network provider (may arrive asynchronously) */
  private providerCallbacks: ((provider: any) => void)[] = [];

  /**
   * Register a callback for when the network provider becomes available. Fires
   * immediately if the provider already exists (websocket / no connection),
   * or later once the lazily-loaded webrtc provider is ready.
   */
  onProvider(cb: (provider: any) => void) {
    if (this.provider) cb(this.provider);
    else this.providerCallbacks.push(cb);
  }

  private setProvider(provider: any) {
    this.provider = provider;
    this.providerCallbacks.forEach((cb) => cb(provider));
    this.providerCallbacks = [];
  }

  constructor(storageId: string, connection?: string) {
    this.storageId = storageId;
    this.ydoc = new Y.Doc();

    let provider: any = null;

    switch (connection) {
      case "webrtc": {
        // Load peerjs lazily; provider stays null until it resolves and is then
        // published via setProvider() to any onProvider() subscribers.
        import("peerjs")
          .then(({ default: Peer }) => {
            // released while peerjs was loading: don't join the room anymore
            if (this.destroyed) return;
            const peerTransport = new PeerJSTransport({
              peer: Peer,
              peerOptions: {
                config: {
                  iceServers: JSON.parse(process.env.ICE_SERVERS || "[]"),
                },
              },
            });
            const p = new GenericProvider(this.ydoc, peerTransport);
            p.connect({ room: storageId }).catch(console.error);
            this.setProvider(p);
          })
          .catch(console.error);
        break;
      }
      case "websocket": {
        const wsTransport = new WebSocketTransport();
        provider = new GenericProvider(this.ydoc, wsTransport, {
          verifyUpdates: false, // Required for y-websocket server compatibility
        });
        provider
          .connect({
            serverUrl: process.env.WEBSOCKET_SERVER || "wss://aamkeaam.com",
            room: storageId,
          })
          .catch(console.error);
        break;
      }
      default: {
        provider = null;
      }
    }

    this.provider = provider;
    this.idb = new IndexeddbPersistence(storageId, this.ydoc);

    this.content = this.ydoc.getText(storageId);
    this.blob = this.ydoc.getMap("blob");
    this.files = this.ydoc.getMap("files");
    this.fileData = this.ydoc.getMap("fileData");
    this.fileText = this.ydoc.getMap("fileText");
    this.meta = this.ydoc.getMap("projectMeta");
  }

  // ---------------------------------------------------------------------------
  // main document — the single legacy course text lives in ydoc.getText(storageId)
  // (this.content) and must stay there for backwards compatibility. It is still
  // surfaced as a normal, renameable file in the explorer via `mainPath`, and
  // all text/data accessors below transparently route that path to `content`.
  // ---------------------------------------------------------------------------

  /** Path under which the main course document appears in the explorer. */
  getMainPath(): string {
    const p = this.meta.get("mainPath");
    return ProjectDoc.normalize(typeof p === "string" && p ? p : "README.md");
  }

  private setMainPathInternal(path: string) {
    this.meta.set("mainPath", ProjectDoc.normalize(path));
  }

  /** Whether `path` resolves to the main course document. */
  isMain(path: string): boolean {
    return ProjectDoc.normalize(path) === this.getMainPath();
  }

  /** A path is "taken" if a real file/folder exists OR it is the main path. */
  private taken(norm: string): boolean {
    return this.files.has(norm) || norm === this.getMainPath();
  }

  // ---------------------------------------------------------------------------
  // file-tree helpers — all mutations run in a single transaction so that yjs
  // persists/syncs them atomically.
  // ---------------------------------------------------------------------------

  /**
   * Normalize a path: strip leading/trailing slashes, collapse doubles and drop
   * "." segments (so "./repo.js" and "repo.js" resolve to the same file).
   */
  static normalize(path: string): string {
    return path
      .split("/")
      .filter((segment) => segment.length > 0 && segment !== ".")
      .join("/");
  }

  /** Ensure every parent folder of `path` exists as an explicit entry. */
  private ensureParents(path: string) {
    const segments = path.split("/");
    let prefix = "";
    for (let i = 0; i < segments.length - 1; i++) {
      prefix = prefix ? prefix + "/" + segments[i] : segments[i];
      if (this.files.get(prefix)?.type !== "folder") {
        this.files.set(prefix, { type: "folder" });
      }
    }
  }

  exists(path: string): boolean {
    return this.taken(ProjectDoc.normalize(path));
  }

  createFile(path: string, mime?: string): string {
    const norm = ProjectDoc.normalize(path);
    this.ydoc.transact(() => {
      this.ensureParents(norm);
      this.files.set(norm, { type: "file", mime, size: 0 });
      // The editable Y.Text content is created lazily on first open via getText().
    });
    return norm;
  }

  createFolder(path: string): string {
    const norm = ProjectDoc.normalize(path);
    this.ydoc.transact(() => {
      this.ensureParents(norm);
      this.files.set(norm, { type: "folder" });
    });
    return norm;
  }

  deletePath(path: string) {
    const norm = ProjectDoc.normalize(path);
    // Never delete the main course document — legacy code depends on its text
    // (ydoc.getText(storageId)). This also guards a folder that contains it.
    const mainPath = this.getMainPath();
    if (norm === mainPath || mainPath.startsWith(norm + "/")) return;
    const prefix = norm + "/";
    this.ydoc.transact(() => {
      for (const key of Array.from(this.files.keys())) {
        if (key === norm || key.startsWith(prefix)) {
          this.files.delete(key);
          this.fileData.delete(key);
          this.fileText.delete(key);
        }
      }
    });
  }

  /** Rename/move a file or folder (and everything below it) to a new path. */
  renamePath(from: string, to: string) {
    const src = ProjectDoc.normalize(from);
    const dst = ProjectDoc.normalize(to);
    if (src === dst) return;
    // The main document may not have an explicit `files` entry (it is injected
    // by entries()), so allow renaming it / a folder containing it as well.
    const mainPath = this.getMainPath();
    const mainAffected = mainPath === src || mainPath.startsWith(src + "/");
    if (!this.files.has(src) && !mainAffected) return;
    // never overwrite an existing file/folder (it would be silently lost)
    if (this.taken(dst)) return;

    const srcPrefix = src + "/";
    this.ydoc.transact(() => {
      this.ensureParents(dst);
      // keep the main document's path in sync (content itself never moves)
      if (mainAffected) {
        const newMain = mainPath === src ? dst : dst + "/" + mainPath.slice(srcPrefix.length);
        this.setMainPathInternal(newMain);
      }
      for (const key of Array.from(this.files.keys())) {
        let target: string | null = null;
        if (key === src) {
          target = dst;
        } else if (key.startsWith(srcPrefix)) {
          target = dst + "/" + key.slice(srcPrefix.length);
        }
        if (target === null) continue;

        const meta = this.files.get(key)!;
        this.files.set(target, meta);
        this.files.delete(key);

        if (this.fileData.has(key)) {
          this.fileData.set(target, this.fileData.get(key)!);
          this.fileData.delete(key);
        }

        // A Y.Text can only live in one place, so move it by copying its string.
        const yt = this.fileText.get(key);
        if (yt) {
          const moved = new Y.Text();
          this.fileText.set(target, moved);
          const value = yt.toString();
          if (value) moved.insert(0, value);
          this.fileText.delete(key);
        }
      }
    });
  }

  /** Move a path into the given destination folder (keeping its base name). */
  movePath(from: string, toFolder: string) {
    const src = ProjectDoc.normalize(from);
    const folder = ProjectDoc.normalize(toFolder);
    const base = src.split("/").pop()!;
    const dst = folder ? folder + "/" + base : base;
    if (dst === src) return;
    // don't move a folder into itself / its own subtree
    if (dst === src || dst.startsWith(src + "/")) return;
    this.renamePath(src, dst);
  }

  /** Find a free path by appending `-1`, `-2`, ... before the extension. */
  uniquePath(path: string): string {
    const norm = ProjectDoc.normalize(path);
    if (!this.taken(norm)) return norm;

    const slash = norm.lastIndexOf("/");
    const dir = slash >= 0 ? norm.slice(0, slash + 1) : "";
    const name = slash >= 0 ? norm.slice(slash + 1) : norm;
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";

    let i = 1;
    let candidate: string;
    do {
      candidate = `${dir}${stem}-${i}${ext}`;
      i++;
    } while (this.taken(candidate));
    return candidate;
  }

  /**
   * Store an uploaded media file under its ORIGINAL name in the explorer,
   * returning the final (possibly disambiguated) path used to reference it.
   * Identical re-uploads of the same name are de-duplicated.
   */
  addUpload(filename: string, data: Uint8Array, mime?: string): string {
    const base = ProjectDoc.normalize(filename) || "file";
    const existing = this.fileData.get(base);
    if (existing && bytesEqual(existing, data)) {
      return base;
    }
    const path = this.uniquePath(base);
    this.writeFileData(path, data, mime);
    return path;
  }

  writeFileData(path: string, data: Uint8Array, mime?: string): string {
    const norm = ProjectDoc.normalize(path);
    // The main document is always text backed by `content`; decode into it.
    if (norm === this.getMainPath()) {
      return this.importText(norm, data, mime || "text/markdown");
    }
    this.ydoc.transact(() => {
      this.ensureParents(norm);
      this.files.set(norm, { type: "file", mime, size: data.byteLength });
      this.fileData.set(norm, data);
      this.fileText.delete(norm); // bytes are now the single source of truth
    });
    return norm;
  }

  readFileData(path: string): Uint8Array | undefined {
    const norm = ProjectDoc.normalize(path);
    // the main document's text lives in `content` (legacy ydoc.getText(storageId))
    if (norm === this.getMainPath()) {
      return encodeText(this.content.toString(), this.meta.get("mainBom"), this.meta.get("mainCrlf"));
    }
    const bytes = this.fileData.get(norm);
    if (bytes) return bytes;
    // text files are stored as Y.Text -> encode them back to bytes on demand
    const yt = this.fileText.get(norm);
    if (yt) {
      const meta = this.files.get(norm);
      return encodeText(yt.toString(), meta?.bom, meta?.crlf);
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // editable text files (collaborative, one nested Y.Text per path)
  // ---------------------------------------------------------------------------

  /**
   * Return the collaborative Y.Text for a text file, creating it on first use.
   * If the file was previously stored as raw bytes (e.g. uploaded), those bytes
   * are decoded as UTF-8 to seed the text and then removed.
   */
  getText(path: string): Y.Text {
    const norm = ProjectDoc.normalize(path);
    // the main document is the legacy course text in `content`
    if (norm === this.getMainPath()) return this.content;
    let yt = this.fileText.get(norm);
    if (!yt) {
      const created = new Y.Text();
      this.ydoc.transact(() => {
        const bytes = this.fileData.get(norm);
        const { text: seed, bom, crlf } = bytes ? decodeText(bytes) : { text: "", bom: false, crlf: false };
        this.fileText.set(norm, created);
        if (seed) created.insert(0, seed);
        if (bytes) this.fileData.delete(norm);
        if (!this.files.has(norm)) {
          this.ensureParents(norm);
          this.files.set(norm, { type: "file" });
        }
        this.setEncoding(norm, bom, crlf);
      });
      yt = created;
    }
    return yt;
  }

  /** Replace the content of a text file (creating it if necessary). */
  setText(path: string, text: string, mime?: string): string {
    const norm = ProjectDoc.normalize(path);
    // route the main document to the legacy `content` text
    if (norm === this.getMainPath()) {
      this.ydoc.transact(() => {
        if (this.content.length) this.content.delete(0, this.content.length);
        if (text) this.content.insert(0, text);
      });
      return norm;
    }
    this.ydoc.transact(() => {
      this.ensureParents(norm);
      this.files.set(norm, { type: "file", mime, size: text.length });
      let yt = this.fileText.get(norm);
      if (!yt) {
        yt = new Y.Text();
        this.fileText.set(norm, yt);
      } else if (yt.length) {
        yt.delete(0, yt.length);
      }
      if (text) yt.insert(0, text);
      this.fileData.delete(norm);
    });
    return norm;
  }

  /**
   * Import an uploaded file: text files become editable Y.Text, binary files
   * (images, ...) are stored as bytes. Returns the path used.
   */
  importFile(path: string, data: Uint8Array, mime?: string): string {
    const norm = ProjectDoc.normalize(path);
    if (isTextFile(norm, mime)) {
      return this.importText(norm, data, mime);
    }
    return this.writeFileData(norm, data, mime);
  }

  /** Decode text bytes into the file's Y.Text, remembering a BOM. */
  private importText(norm: string, data: Uint8Array, mime?: string): string {
    const { text, bom, crlf } = decodeText(data);
    this.ydoc.transact(() => {
      this.setText(norm, text, mime);
      this.setEncoding(norm, bom, crlf);
    });
    return norm;
  }

  private setEncoding(norm: string, bom: boolean, crlf: boolean) {
    if (norm === this.getMainPath()) {
      // the main document has no `files` entry of its own
      if (!!this.meta.get("mainBom") !== bom) this.meta.set("mainBom", bom);
      if (!!this.meta.get("mainCrlf") !== crlf) this.meta.set("mainCrlf", crlf);
      return;
    }
    const meta = this.files.get(norm);
    if (meta && (!!meta.bom !== bom || !!meta.crlf !== crlf)) this.files.set(norm, { ...meta, bom, crlf });
  }

  /** All explorer entries as a flat list (sorted by path). Always includes the
   *  main course document as a regular file entry (marked `main: true`), even
   *  when it has no explicit `files` record. */
  entries(): FileEntry[] {
    const list: FileEntry[] = [];
    this.files.forEach((meta, path) => list.push({ path, meta }));

    const mainPath = this.getMainPath();
    const existing = list.find((e) => e.path === mainPath);
    if (existing) {
      existing.meta = { ...existing.meta, type: "file", main: true };
    } else {
      // ensure the folders leading to the main document are visible too
      const segments = mainPath.split("/");
      let prefix = "";
      for (let i = 0; i < segments.length - 1; i++) {
        prefix = prefix ? prefix + "/" + segments[i] : segments[i];
        if (!list.some((e) => e.path === prefix)) {
          list.push({ path: prefix, meta: { type: "folder" } });
        }
      }
      list.push({ path: mainPath, meta: { type: "file", mime: "text/markdown", main: true } });
    }

    list.sort((a, b) => a.path.localeCompare(b.path));
    return list;
  }
}

// -----------------------------------------------------------------------------
// shared, reference-counted registry keyed by storageId
// -----------------------------------------------------------------------------

const registry = new Map<string, ProjectDoc>();
let persistAsked = false;

/** Acquire the shared ProjectDoc for `storageId` (creating it on first use). */
export function getProjectDoc(storageId: string, connection?: string): ProjectDoc {
  let doc = registry.get(storageId);
  if (!doc) {
    doc = new ProjectDoc(storageId, connection);
    registry.set(storageId, doc);
    // Otherwise the browser may clear IndexedDB, i.e. every course, when disk
    // space runs low. Once per page load: Firefox asks the user, Chrome decides.
    if (!persistAsked) {
      persistAsked = true;
      navigator.storage?.persist?.().catch(() => {});
    }
  }
  if (doc.handoff) doc.handoff = false; // take over the creator's reference
  else doc.refCount++;
  return doc;
}

/**
 * Pass the caller's reference on to whoever acquires the doc next (the editor
 * view after navigateTo). Releasing it instead would hit refCount 0 before the
 * editor has acquired the doc and destroy it mid-transition; keeping it would
 * leave the whole project (incl. media) in memory for the rest of the session.
 */
export function handOffProjectDoc(storageId: string) {
  const doc = registry.get(storageId);
  if (doc) doc.handoff = true;
}

/** Release a previously acquired ProjectDoc; destroys it once unused. */
export function releaseProjectDoc(storageId: string) {
  const doc = registry.get(storageId);
  if (!doc) return;
  doc.refCount--;
  if (doc.refCount <= 0) {
    doc.destroyed = true;
    if (doc.provider) doc.provider.destroy();
    doc.idb.destroy();
    doc.ydoc.destroy();
    registry.delete(storageId);
  }
}

/** Peek at an already-acquired ProjectDoc without changing its ref count. */
export function peekProjectDoc(storageId: string): ProjectDoc | undefined {
  return registry.get(storageId);
}
