/**
 * Read untouched client BLK files from the other mods enabled in this launch.
 *
 * The launcher materialises each enabled mod as a junction under `content/pkg_user/<mod>`,
 * normally pointing at `<mod>/client/addon`. Its original client pack overlays live beside that
 * directory in `<mod>/client/packs`. Those files are the mod author's untouched source data; the
 * active `aces.vromfs.bin` in the game copy already contains this editor's previous patches. AI
 * clones for mod vehicles must be built from the former, never from the active pack.
 */
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { cloneBlock, decodeBlk, formatBlkText, isBinaryBlk, parseBlkText, type BlkBlock } from './lib/blk/index.ts';

interface SourceMod {
  readonly id: string;
  readonly modRoot: string;
  readonly acesRoot: string;
  readonly charRoot: string;
}

export interface ModOwnerTree {
  readonly tree: BlkBlock;
  readonly modId: string;
}

export interface ModOriginTree {
  readonly tree: BlkBlock;
  /** `mod` means an untouched enabled source pack supplied it; `stock` is the game baseline. */
  readonly source: 'mod' | 'stock';
  readonly modId?: string;
}

const FILE_INDEX_CACHE = new Map<string, Map<string, string>>();
const TREE_CACHE = new Map<string, { readonly mtimeMs: number; readonly size: number; readonly tree: BlkBlock | null }>();

function pathKey(filePath: string): string {
  const resolved = resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function blkKey(blkPath: string): string {
  return blkPath.trim().replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
}

function isDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/** Lower-cased relative path -> real path for one untouched source pack directory. */
function sourceFileIndex(root: string): Map<string, string> {
  const key = pathKey(root);
  const cached = FILE_INDEX_CACHE.get(key);
  if (cached) return cached;
  const index = new Map<string, string>();
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        index.set(relative(root, full).replaceAll('\\', '/').toLowerCase(), full);
      }
    }
  }
  FILE_INDEX_CACHE.set(key, index);
  return index;
}

/** Parse one untouched source file, caching the parsed tree keyed by file stamp. */
function readSourceTree(filePath: string): BlkBlock | undefined {
  let stamp;
  try {
    stamp = statSync(filePath);
  } catch {
    return undefined;
  }
  const cached = TREE_CACHE.get(filePath);
  if (cached && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
    return cached.tree ? cloneBlock(cached.tree) : undefined;
  }
  let tree: BlkBlock | null = null;
  try {
    const raw = readFileSync(filePath);
    if (raw.length > 0) {
      tree = isBinaryBlk(raw) ? decodeBlk(raw) : parseBlkText(raw.toString('utf8'));
    }
  } catch {
    tree = null;
  }
  TREE_CACHE.set(filePath, { mtimeMs: stamp.mtimeMs, size: stamp.size, tree });
  return tree ? cloneBlock(tree) : undefined;
}

/**
 * Discover enabled mods that have a `client/packs/aces.vromfs.bin` overlay directory.
 * Only mods currently mounted by the launcher (junctions under `content/pkg_user`) are included.
 */
export function discoverEnabledSourceMods(gameFolder: string, ownModDir: string): SourceMod[] {
  const pkgRoot = join(gameFolder, 'content', 'pkg_user');
  if (!isDirectory(pkgRoot)) return [];
  const ownRootKey = pathKey(ownModDir);
  const ownAcesKey = pathKey(join(ownModDir, 'client', 'packs', 'aces.vromfs.bin'));
  const seenAces = new Set<string>();
  const sources: SourceMod[] = [];
  let entries;
  try {
    entries = readdirSync(pkgRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    const mountedPath = join(pkgRoot, entry.name);
    let addonDir: string;
    try {
      addonDir = realpathSync(mountedPath);
    } catch {
      continue;
    }
    const parent = dirname(addonDir);
    const launcherLayout = basename(addonDir).toLowerCase() === 'addon'
      && basename(parent).toLowerCase() === 'client';
    const packsDir = launcherLayout ? join(parent, 'packs') : join(addonDir, 'packs');
    const acesRoot = join(packsDir, 'aces.vromfs.bin');
    if (!isDirectory(acesRoot)) continue;
    const charRoot = join(packsDir, 'char.vromfs.bin');
    const modRoot = launcherLayout ? dirname(parent) : addonDir;
    const acesKey = pathKey(acesRoot);
    if (acesKey === ownAcesKey || pathKey(modRoot) === ownRootKey || seenAces.has(acesKey)) continue;
    seenAces.add(acesKey);
    sources.push({ id: entry.name, modRoot, acesRoot, charRoot });
  }
  return sources.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Resolve an untouched BLK tree from the enabled source mod packs. The source pack that provides
 * the vehicle's unit BLK is preferred; other enabled source packs are a fallback for shared
 * references. Stock fallback is supplied by the caller so this module stays independent of the
 * game-pack reader.
 */
export class ModSourceReader {
  readonly #sources: readonly SourceMod[];
  readonly #providerByPath = new Map<string, SourceMod | null>();

  constructor(gameFolder: string, ownModDir: string) {
    this.#sources = discoverEnabledSourceMods(gameFolder, ownModDir);
  }

  get sourceModIds(): readonly string[] {
    return this.#sources.map((source) => source.id);
  }

  /**
   * Find the unit BLK of a mod vehicle in the enabled source packs. Standard unit directories are
   * searched first, then any other `gamedata/units` or `gamedata/flightmodels` path so mods with
   * custom folders still resolve. The materialized active pack is deliberately never consulted.
   */
  findVehicleUnitBlkPath(vehicleId: string): string | undefined {
    const wanted = vehicleId.trim().toLowerCase();
    if (!wanted) return undefined;
    const standard = [
      `gamedata/units/tankmodels/${wanted}.blk`,
      `gamedata/flightmodels/${wanted}.blk`,
      `gamedata/units/humans/${wanted}.blk`,
      `gamedata/units/ships/${wanted}.blk`,
      `gamedata/units/wheeled_vehicles/${wanted}.blk`,
    ];
    for (const candidate of standard) {
      if (this.#sources.some((source) => sourceFileIndex(source.acesRoot).has(candidate))) return candidate;
    }
    const suffix = `/${wanted}.blk`;
    for (const source of this.#sources) {
      for (const key of sourceFileIndex(source.acesRoot).keys()) {
        if (!key.endsWith(suffix)) continue;
        if (!key.startsWith('gamedata/units/') && !key.startsWith('gamedata/flightmodels/')) continue;
        if (key.startsWith('gamedata/flightmodels/fm/') || key.includes('/weapons/')
          || key.includes('/sensors/') || key.includes('/weaponpresets/')) continue;
        return key;
      }
    }
    return undefined;
  }

  #findProvider(blkPath: string): SourceMod | undefined {
    const key = blkKey(blkPath);
    const cached = this.#providerByPath.get(key);
    if (cached !== undefined) return cached ?? undefined;
    let found: SourceMod | undefined;
    for (const source of this.#sources) {
      if (sourceFileIndex(source.acesRoot).has(key)) {
        found = source;
        break;
      }
    }
    this.#providerByPath.set(key, found ?? null);
    return found;
  }

  findProvider(blkPath: string): string | undefined {
    return this.#findProvider(blkPath)?.id;
  }

  #readFromMods(blkPath: string, preferredModId?: string): ModOwnerTree | undefined {
    const key = blkKey(blkPath);
    const preferred = preferredModId ? this.#sources.find((s) => s.id === preferredModId) : undefined;
    const ordered = preferred
      ? [preferred, ...this.#sources.filter((s) => s !== preferred)]
      : [...this.#sources];
    for (const source of ordered) {
      const filePath = sourceFileIndex(source.acesRoot).get(key);
      if (!filePath) continue;
      const tree = readSourceTree(filePath);
      if (tree) return { tree, modId: source.id };
    }
    return undefined;
  }

  /** Read the untouched unit BLK from the source mod that provides it. */
  readOwnerUnitTree(unitBlkPath: string): ModOwnerTree | undefined {
    const owner = this.#findProvider(unitBlkPath);
    if (!owner) return undefined;
    return this.#readFromMods(unitBlkPath, owner.id);
  }

  /**
   * Read the untouched `wpcost.blk` block of a mod vehicle from its source pack.
   *
   * A mod's character pack normally stores the vehicle block in
   * `config/wpcost.blk.patch.blk` (a plain BLK fragment the launcher overlays onto the stock
   * file), but some packs ship a full `config/wpcost.blk`. Prefer the source mod that owns the
   * unit BLK, then the other enabled source mods, and never read the materialized active pack:
   * the latter already carries this editor's previous `wpcost` patches.
   */
  readWpcostBlock(unitBlkPath: string, vehicleId: string): ModOwnerTree | undefined {
    const owner = this.#findProvider(unitBlkPath);
    if (!owner) return undefined;
    const preferred = this.#sources.find((s) => s.id === owner.id);
    const ordered = preferred ? [preferred, ...this.#sources.filter((s) => s !== preferred)] : [...this.#sources];
    const wanted = vehicleId.trim().toLowerCase();
    for (const source of ordered) {
      const index = sourceFileIndex(source.charRoot);
      for (const rel of ['config/wpcost.blk.patch.blk', 'config/wpcost.blk']) {
        const filePath = index.get(rel);
        if (!filePath) continue;
        const tree = readSourceTree(filePath);
        const block = tree?.blocks.find((entry) => entry.name.toLowerCase() === wanted);
        if (block) return { tree: block, modId: source.id };
      }
    }
    return undefined;
  }

  /**
   * Read a dependency of a mod vehicle's AI clone: source-mod overlay first, then the stock game
   * baseline. Never read the game copy's active pack here, since it may already contain this
   * editor's player-facing patches.
   */
  readTreeForUnit(
    unitBlkPath: string,
    blkPath: string,
    readStock: (path: string) => BlkBlock | undefined,
  ): ModOriginTree | undefined {
    const owner = this.#findProvider(unitBlkPath);
    if (!owner) return undefined;
    const modTree = this.#readFromMods(blkPath, owner.id);
    if (modTree) return { tree: modTree.tree, source: 'mod', modId: modTree.modId };
    const stockTree = readStock(blkPath);
    return stockTree ? { tree: stockTree, source: 'stock' } : undefined;
  }

  /**
   * Raw untouched text of a dependency (source-mod file verbatim when it is plain text, formatted
   * after decoding when binary). Used by the AI-version raw editor so it never shows the player's
   * patched active copy.
   */
  readRawTextForUnit(
    unitBlkPath: string,
    blkPath: string,
  ): { readonly text: string; readonly isOriginalText: boolean; readonly source: 'mod' | 'stock' } | undefined {
    const owner = this.#findProvider(unitBlkPath);
    if (!owner) return undefined;
    const key = blkKey(blkPath);
    const preferred = this.#sources.find((s) => s.id === owner.id);
    const ordered = preferred ? [preferred, ...this.#sources.filter((s) => s !== preferred)] : [...this.#sources];
    for (const source of ordered) {
      const filePath = sourceFileIndex(source.acesRoot).get(key);
      if (!filePath) continue;
      try {
        const raw = readFileSync(filePath);
        if (!isBinaryBlk(raw)) {
          return { text: raw.toString('utf8'), isOriginalText: true, source: 'mod' };
        }
        return { text: formatBlkText(decodeBlk(raw)), isOriginalText: false, source: 'mod' };
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}
