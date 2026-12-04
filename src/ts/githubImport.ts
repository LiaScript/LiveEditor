// Shared logic for importing a set of repository files into a ProjectDoc.
// Used by the import dialog, the pull dialog and the ?/github/owner/repo route.

import { ProjectDoc, isTextFile } from "./ProjectDoc";
import * as GitHub from "./GitHubRepo";
import type { TreeItem, GitHubError } from "./GitHubRepo";

export type ChangeStatus = "added" | "modified" | "deleted";

/**
 * Commit a set of changes to a branch via the Git Data API (blob -> tree ->
 * commit -> ref). Shared by the push and publish dialogs. Returns the new head
 * commit sha, or a GitHubError on the first failed request.
 */
export async function pushChanges(
  doc: ProjectDoc,
  owner: string,
  repo: string,
  branch: string,
  message: string,
  changes: { path: string; status: ChangeStatus }[],
  pat: string
): Promise<{ commitSha: string } | GitHubError> {
  const head = await GitHub.getRef(owner, repo, branch, pat);
  if (GitHub.isError(head)) return head;

  const base = await GitHub.getCommit(owner, repo, head, pat);
  if (GitHub.isError(base)) return base;

  const treeChanges: GitHub.TreeChange[] = [];
  for (const change of changes) {
    if (change.status === "deleted") {
      treeChanges.push({ path: change.path, sha: null });
      continue;
    }
    const bytes = doc.readFileData(change.path) || new Uint8Array();
    const sha = await GitHub.createBlob(owner, repo, bytes, pat);
    if (GitHub.isError(sha)) return sha;
    treeChanges.push({ path: change.path, sha });
  }

  const newTree = await GitHub.createTree(owner, repo, base.treeSha, treeChanges, pat);
  if (GitHub.isError(newTree)) return newTree;

  const newCommit = await GitHub.createCommit(owner, repo, message, newTree, head, pat);
  if (GitHub.isError(newCommit)) return newCommit;

  const updated = await GitHub.updateRef(owner, repo, branch, newCommit, pat);
  if (GitHub.isError(updated)) return updated;

  return { commitSha: newCommit };
}

export interface FileChange {
  path: string;
  status: ChangeStatus;
  isText: boolean;
  size?: number;
  // remote blob sha (modified/deleted) — for fetching the remote version
  remoteSha?: string;
  // which side changed the file since the last synced commit; "both" is a
  // conflict: taking either version overwrites the other one's changes
  by: "local" | "remote" | "both";
}

/**
 * Tree of the last synced commit: the common base that tells a local change
 * from a remote one. undefined when it is unknown or can't be loaded.
 */
export async function loadBase(
  owner: string,
  repo: string,
  commitSha: string,
  headSha: string,
  headItems: TreeItem[],
  pat?: string
): Promise<TreeItem[] | undefined> {
  if (!commitSha) return undefined;
  if (commitSha === headSha) return headItems;
  const tree = await GitHub.getTree(owner, repo, commitSha, pat);
  return GitHub.isError(tree) || tree.truncated ? undefined : tree.items;
}

/**
 * Compare the local explorer files of `doc` against the repository tree
 * `remoteItems` (blobs only). Returns one entry per differing file:
 *   - added    : exists locally, not on the remote
 *   - modified : exists on both, content (git blob sha) differs
 *   - deleted  : exists on the remote, not locally
 * Unchanged files are omitted. `baseItems` (tree of the last synced commit)
 * tells which side changed a file, see FileChange.by.
 */
export async function computeChanges(
  doc: ProjectDoc,
  remoteItems: TreeItem[],
  baseItems?: TreeItem[]
): Promise<FileChange[]> {
  const remote = new Map<string, TreeItem>();
  for (const item of remoteItems) {
    if (item.type === "blob") remote.set(item.path, item);
  }

  // An unknown base counts as an empty one: a file only one side has is that
  // side's addition, a file that differs is a conflict. Nothing gets deleted
  // or overwritten on a guess.
  const base = new Map((baseItems || []).map((i) => [i.path, i.sha]));
  // a side that still equals the base did not change the file (sha undefined = no file)
  const by = (path: string, local?: string, remote?: string): FileChange["by"] =>
    local === base.get(path) ? "remote" : remote === base.get(path) ? "local" : "both";

  const changes: FileChange[] = [];
  const localPaths = new Set<string>();

  for (const { path, meta } of doc.entries()) {
    if (meta.type !== "file") continue;
    localPaths.add(path);
    const bytes = doc.readFileData(path);
    if (!bytes) continue;
    const remoteItem = remote.get(path);
    const isText = isTextFile(path, meta.mime);
    const localSha = await GitHub.gitBlobSha(bytes);
    if (!remoteItem) {
      changes.push({
        path,
        status: "added",
        isText,
        size: bytes.byteLength,
        by: by(path, localSha, undefined),
      });
    } else if (localSha !== remoteItem.sha) {
      changes.push({
        path,
        status: "modified",
        isText,
        size: bytes.byteLength,
        remoteSha: remoteItem.sha,
        by: by(path, localSha, remoteItem.sha),
      });
    }
  }

  // remote files that no longer exist locally → deletions
  for (const [path, item] of remote) {
    if (!localPaths.has(path)) {
      changes.push({
        path,
        status: "deleted",
        isText: isTextFile(path),
        size: item.size,
        remoteSha: item.sha,
        by: by(path, undefined, item.sha),
      });
    }
  }

  changes.sort((a, b) => a.path.localeCompare(b.path));
  return changes;
}

/**
 * Used when importing from an empty repository: the main course document
 * (README.md by default) already exists implicitly and starts empty, so the
 * project simply opens with that editable starter file. Returns its path.
 */
export function seedEmptyReadme(doc: ProjectDoc): string {
  return doc.getMainPath();
}

export interface ImportProgress {
  done: number;
  total: number;
  path: string;
}

/**
 * Download the given `paths` (blobs) from owner/repo and write them into `doc`.
 * Returns the number of imported files, or a GitHubError if a request failed
 * (e.g. rate_limit / auth) so the caller can prompt for a PAT and retry.
 */
export async function importPaths(
  doc: ProjectDoc,
  owner: string,
  repo: string,
  items: TreeItem[],
  paths: string[],
  pat: string | undefined,
  onProgress?: (p: ImportProgress) => void,
  /** commit sha of `items`; enables rate-limit-free raw downloads */
  ref?: string
): Promise<{ imported: number } | GitHubError> {
  const byPath = new Map(items.map((i) => [i.path, i]));
  let done = 0;
  // Written in one Yjs transaction at the end (one persist/sync/explorer
  // rebuild instead of one per file); files fetched before an error are kept.
  const fetched: [string, Uint8Array][] = [];
  const flush = () =>
    doc.ydoc.transact(() => {
      // mime is left undefined: ProjectDoc.importFile decides text-vs-binary
      // from the file extension, which is what we want for README/js/images.
      for (const [path, bytes] of fetched) doc.importFile(path, bytes);
    });

  let useRaw = !!ref;

  for (const path of paths) {
    const item = byPath.get(path);
    done++;
    if (!item || item.type !== "blob") continue;
    onProgress?.({ done, total: paths.length, path });

    let bytes: Uint8Array | GitHubError | undefined;
    if (useRaw) {
      const raw = await GitHub.getRawFile(owner, repo, ref!, path);
      // unavailable (private repo, network): use the API for all remaining files
      if (!raw) useRaw = false;
      // only accept exactly the listed blob, otherwise fall back for this file
      else if ((await GitHub.gitBlobSha(raw)) === item.sha) bytes = raw;
    }
    if (!bytes) bytes = await GitHub.getBlob(owner, repo, item.sha, pat);
    if (GitHub.isError(bytes)) {
      flush();
      return bytes;
    }
    fetched.push([path, bytes]);
  }

  flush();
  return { imported: fetched.length };
}
