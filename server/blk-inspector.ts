/**
 * Live BLK inspector that reads real vehicle BLK trees directly out of the game's
 * `aces.vromfs.bin` and `char.vromfs.bin` archives (preferring `wtoffline/stock/`
 * so stock baseline values are always preserved).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  cloneBlock,
  decodeBlk,
  formatBlkText,
  isBinaryBlk,
  parseBlkText,
  parseSharedNameMap,
  type BlkBlock,
  type BlkValue,
  type BlkValueType,
  type SharedNameContext,
} from './lib/blk/index.ts';
import { getFile, NAME_MAP_PATH, readArchive, type Archive } from './lib/vromfs/index.ts';

export interface InspectedBlkParam {
  readonly path: readonly string[];
  readonly pathStr: string;
  readonly name: string;
  readonly type: BlkValueType;
  /** Single JSON-safe value when `repeated` is false; array of JSON-safe values when `repeated` is true. */
  readonly value: unknown;
  readonly repeated: boolean;
  readonly count: number;
}

export interface InspectedBlkResult {
  readonly ok: boolean;
  readonly pack: 'aces.vromfs.bin' | 'char.vromfs.bin';
  readonly blkPath: string;
  /** `ai` means the values come from the editable AI-version baseline (source/stock data). */
  readonly source: 'stock' | 'active' | 'ai';
  readonly blockPaths: readonly string[];
  readonly params: readonly InspectedBlkParam[];
  readonly error?: string;
}

/** One ECS template resolved out of `templates/**\/*.blk` with its `_use` chain already inlined. */
export interface InspectedTemplateResult {
  readonly ok: boolean;
  readonly pack: 'aces.vromfs.bin';
  /** `<file>#<template>`, so the panel can show where the template lives. */
  readonly blkPath: string;
  readonly source: 'stock' | 'active';
  readonly templateName: string;
  readonly templateFile: string;
  readonly blockPaths: readonly string[];
  /** Parameters of the template with every `_use` parent merged in (child wins). */
  readonly params: readonly InspectedBlkParam[];
  readonly unresolvedTemplates: readonly string[];
  readonly error?: string;
}

/**
 * Untouched source lookup for player-facing mod vehicles.
 *
 * Stock vehicles already have game stock packs as their baseline. Mod vehicles do not: their
 * materialized active pack contains this editor's previous patches after a game restart, so using
 * it as the baseline would turn every saved edit into the next session's "original" value. The
 * server supplies this bridge to the enabled source mods' original `client/packs` instead.
 */
export interface VehicleOriginResolver {
  /** True when the vehicle comes from an enabled source mod rather than the stock game data. */
  isModVehicle(vehicleId: string): boolean;
  /** Untouched source tree of a BLK as seen by the vehicle (source-mod overlay, then stock). */
  readTree(vehicleId: string, blkPath: string): BlkBlock | undefined;
  /** Untouched source raw text of a BLK as seen by the vehicle. */
  readRawText(vehicleId: string, blkPath: string): { readonly text: string; readonly isOriginalText: boolean } | undefined;
  /** Untouched source `wpcost.blk` block of a mod vehicle. */
  readWpcostBlock(vehicleId: string): BlkBlock | undefined;
}

/**
 * Bridge from the server's editable AI versions into the pack reader. AI versions live in their own
 * paths (`<id>__wto_ai` unit / FM, `wto_ai/` presets and sensors), built from untouched source mod or
 * stock data, so the inspector must answer existence/reads for those virtual paths without ever
 * falling back to the materialized active pack (which carries the player's edits).
 */
export interface VehicleAiResolver {
  /** True for `/<something>__wto_ai` ids that have an editable AI version. */
  isAiVehicle(vehicleId: string): boolean;
  /** The player/base vehicle id behind an AI version id. */
  baseVehicleId(aiVehicleId: string): string;
  /** Every BLK the AI editor may open for this AI version (AI copies + shared private-capable weapons). */
  listVehicleBlks(aiVehicleId: string): readonly string[];
  /** True when the path belongs to the AI namespace (unit/FM/preset/sensor AI copies). */
  isOwnedPath(blkPath: string): boolean;
  /** Whether an AI-owned path has a baseline (virtual or already written to the editor pack). */
  hasPath(blkPath: string): boolean;
  /** AI-owned baseline tree (source/stock data, before the AI record's edits). */
  readBaselineTree(blkPath: string): BlkBlock | undefined;
  /**
   * Baseline tree for a path as seen by this AI vehicle: AI-owned copies resolve to their own
   * baseline; shared weapon paths resolve to the untouched source-mod or stock file.
   */
  readBaselineVehicleTree(aiVehicleId: string, blkPath: string): BlkBlock | undefined;
  /** Raw baseline text for an AI-owned path (already redirected, not the player's copy). */
  readBaselineRawText(blkPath: string): { readonly text: string; readonly isOriginalText: boolean } | undefined;
  /** Raw baseline text for any path seen by this AI vehicle. */
  readBaselineVehicleRawText(aiVehicleId: string, blkPath: string): { readonly text: string; readonly isOriginalText: boolean } | undefined;
  /** The AI unit BLK path (used by the infantry editor to show the right unit file). */
  unitBlkPath(aiVehicleId: string): string | undefined;
  /** Baseline wpcost block for this AI version (from the base vehicle's untouched data). */
  readBaselineWpcostBlock(aiVehicleId: string): BlkBlock | undefined;
  /** Baseline wpcost block as Dagor text. */
  readBaselineWpcostText(aiVehicleId: string): { readonly text: string; readonly isOriginalText: boolean } | undefined;
  hasWpcost(aiVehicleId: string): boolean | undefined;
  hasUnittags(aiVehicleId: string): boolean | undefined;
  getUnittagsShopValue(aiVehicleId: string, name: string): number | null | undefined;
}

/**
 * How one infantry unit reaches its gun:
 *   `gamedata/units/humans/<id>.blk` `ecsTemplate` = `squad_spawner+<id>_unit`
 *   → `<id>_unit` (`templates/inf/human_units.blk`) `human_weap__weapTemplates.primary`
 *   → a gun template in `templates/inf/weapons.blk` → `gun__shells` → the bullet BLK.
 */
export interface InfantryWeaponResolution {
  readonly ok: boolean;
  readonly error?: string;
  readonly unitBlkPath: string;
  /** The first (effective) `ecsTemplate` value of the unit BLK. */
  readonly ecsTemplate: string;
  /** How many `ecsTemplate` parameters the unit BLK declares (stock has two). */
  readonly ecsTemplateCount: number;
  readonly unitTemplate?: string;
  readonly unitTemplateFile?: string;
  /** Effective `human_weap__weapTemplates` slots (primary/secondary/tertiary/melee/grenade). */
  readonly weaponSlots: Readonly<Record<string, string>>;
  readonly gunTemplate?: string;
  readonly gunTemplateFile?: string;
  /**
   * `<gunTemplate>` without its `_gun` suffix, when that template really exists. The client info
   * card cuts the suffix off (`scripts/airinfo.nut:192`) and reads every number from the cut name,
   * so this is the template a private gun has to keep addressable. Absent for a stock gun that does
   * not follow the convention.
   */
  readonly gunBaseTemplate?: string;
  /** Every `gun__shells` entry of the effective gun template, in declaration order. */
  readonly shells: readonly string[];
  /** First shell BLK: the infantry equivalent of a vehicle's "bullet" file. */
  readonly bulletBlk?: string;
  readonly unresolvedTemplates: readonly string[];
}

/**
 * Files searched first when resolving an ECS template by name. Infantry unit/gun templates live in
 * `templates/inf`, so the weapon chain never has to scan the whole `templates/` tree.
 */
const INFANTRY_TEMPLATE_FILE_ORDER: readonly string[] = [
  'templates/inf/human_units.blk',
  'templates/inf/inf_units.blk',
  'templates/inf/human_entities.blk',
  'templates/inf/soldiers.blk',
  'templates/inf/weapons.blk',
  'templates/inf/teams.blk',
  'templates/inf/squads.blk',
];

/** Max `_use` depth before the chain is treated as circular. */
const MAX_TEMPLATE_USE_DEPTH = 16;

interface OpenedPack {
  readonly archive: Archive;
  readonly shared: SharedNameContext;
  readonly source: 'stock' | 'active';
  readonly lowerToActual: Map<string, string>;
  readonly allPaths: readonly string[];
}

/** Stock-wins path overlay shared by every vehicle discovery call until a pack is reopened. */
interface AcesOverlayPathIndex {
  readonly stockPack: OpenedPack | undefined;
  readonly activePack: OpenedPack | undefined;
  readonly lowerToActual: Map<string, string>;
  readonly allPaths: readonly string[];
}

function findDictionary(archive: Archive): Uint8Array | undefined {
  const dicts = [...archive.files.keys()].filter((p) => p.endsWith('.dict'));
  return dicts.length === 1 ? archive.files.get(dicts[0]!) : undefined;
}

function openPackAt(chosenPath: string, source: 'stock' | 'active'): OpenedPack | undefined {
  try {
    const archive = readArchive(readFileSync(chosenPath));
    const dictionary = findDictionary(archive);
    const names = archive.files.has(NAME_MAP_PATH)
      ? parseSharedNameMap(getFile(archive, NAME_MAP_PATH), dictionary).names
      : [];
    const lowerToActual = new Map<string, string>();
    const allPaths: string[] = [];
    for (const key of archive.files.keys()) {
      lowerToActual.set(key.toLowerCase(), key);
      allPaths.push(key);
    }
    allPaths.sort();
    return { archive, shared: { names, dictionary }, source, lowerToActual, allPaths };
  } catch {
    return undefined;
  }
}

function openPackFromDisk(gameFolder: string, packName: 'aces.vromfs.bin' | 'char.vromfs.bin'): OpenedPack | undefined {
  const stockPath = join(gameFolder, 'wtoffline', 'stock', packName);
  const activePath = join(gameFolder, packName);
  const chosenPath = existsSync(stockPath) ? stockPath : existsSync(activePath) ? activePath : undefined;
  if (!chosenPath) return undefined;
  return openPackAt(chosenPath, chosenPath === stockPath ? 'stock' : 'active');
}

function toJsonSafeValue(v: BlkValue): unknown {
  if (v.type === 'int64') return v.value.toString();
  if (Array.isArray(v.value)) return [...v.value];
  return v.value;
}

export function flattenBlkBlock(root: BlkBlock): {
  readonly params: InspectedBlkParam[];
  readonly blockPaths: string[];
} {
  const params: InspectedBlkParam[] = [];
  const blockPathSet = new Set<string>();

  const walk = (block: BlkBlock, currentPath: readonly string[]): void => {
    const pathStr = currentPath.join('/');
    if (block.params.length > 0) {
      blockPathSet.add(pathStr);
      // Group params by name within this block to detect repeated params (e.g. gearRatios/ratio)
      const byName = new Map<string, { type: BlkValueType; values: unknown[] }>();
      for (const param of block.params) {
        const existing = byName.get(param.name);
        const safeVal = toJsonSafeValue(param.value);
        if (existing) {
          existing.values.push(safeVal);
        } else {
          byName.set(param.name, { type: param.value.type, values: [safeVal] });
        }
      }
      for (const [name, info] of byName) {
        const repeated = info.values.length > 1;
        params.push({
          path: currentPath,
          pathStr,
          name,
          type: info.type,
          value: repeated ? info.values : info.values[0],
          repeated,
          count: info.values.length,
        });
      }
    }

    // Count sibling block name occurrences so duplicate names use name[0], name[1], ...
    const totalCounts = new Map<string, number>();
    for (const child of block.blocks) {
      totalCounts.set(child.name, (totalCounts.get(child.name) ?? 0) + 1);
    }
    const seenCounts = new Map<string, number>();
    for (const child of block.blocks) {
      const idx = seenCounts.get(child.name) ?? 0;
      seenCounts.set(child.name, idx + 1);
      const step = (totalCounts.get(child.name) ?? 1) > 1 ? `${child.name}[${idx}]` : child.name;
      walk(child, [...currentPath, step]);
    }
  };

  walk(root, []);
  return { params, blockPaths: [...blockPathSet] };
}

/**
 * Ammo fields a swapped gun borrows for display. Purchase fields (maxCount, ammoCount, reqModification, value)
 * are deliberately not copied: injected belts stay free and uncounted, like a native belt without maxCount.
 */
const CARRIED_AMMO_FIELDS = new Set(['bulletsIconParam', 'caliber', 'hasTracer']);

export class VehicleBlkInspector {
  readonly #gameFolder: string;
  #acesPack: OpenedPack | null | undefined;
  #charPack: OpenedPack | null | undefined;
  /** Materialized game packs (stock + enabled mods as launched); read-only fallback for mod-only files. */
  #acesActivePack: OpenedPack | null | undefined;
  #charActivePack: OpenedPack | null | undefined;
  /** Vehicle names present in the unmodified stock wpcost, used to tell stock units from mod units. */
  #stockWpcostNames: Set<string> | undefined;
  #wpcostRoot: BlkBlock | null | undefined;
  #wpcostByName: Map<string, BlkBlock> | undefined;
  #wpcostByLowerName: Map<string, BlkBlock> | undefined;
  #unittagsRoot: BlkBlock | null | undefined;
  #unittagsByName: Map<string, BlkBlock> | undefined;
  #ammoModCache: Map<string, Readonly<Record<string, BlkValue>> | undefined> | undefined;
  #carrierCache: Map<string, { vehicle: string; iconParam?: BlkValue; mods: Map<string, Record<string, BlkValue>> } | undefined> | undefined;
  #weaponCatalogCache: ReadonlyArray<{ readonly path: string; readonly name: string; readonly category: string }> | undefined;
  #sensorCatalogCache: ReadonlyArray<{ readonly path: string; readonly name: string; readonly category: string }> | undefined;
  readonly #vehicleBlksCache = new Map<string, readonly string[]>();
  /** AI versions depend on the current plans/overrides, so they use a separately invalidated cache. */
  readonly #aiVehicleBlksCache = new Map<string, readonly string[]>();
  readonly #acesInspectCache = new Map<string, InspectedBlkResult>();
  /** Combined stock+active aces path lookup; rebuilding it on every vehicle was a major sync cost. */
  #acesOverlayIndex: AcesOverlayPathIndex | undefined;
  /**
   * Bounded LRU of decoded BLK trees. Entries are immutable: private readers only inspect them, and
   * public methods that return a tree (`readStock*BlkTree`) clone it before handing it out. Caching
   * the decode result avoids repeated VROMFS extraction, Zstd decompression and binary decoding.
   */
  readonly #decodedBlkCache = new Map<string, BlkBlock>();
  readonly #decodedPackIds = new WeakMap<OpenedPack, number>();
  #nextDecodedPackId = 1;
  /**
   * A host BLK is searched once for every swapped weapon it carries. Index every `blk` reference
   * in that host once and answer all later target lookups from the index instead of walking the
   * tree again. AI hosts depend on plans/overrides, so they keep a separate invalidatable cache.
   */
  readonly #weaponRefCache = new Map<string, Map<string, string[][]>>();
  readonly #aiWeaponRefCache = new Map<string, Map<string, string[][]>>();
  /** Decoded trees of the template files this inspector has read, keyed by lower-case path. */
  readonly #templateTrees = new Map<string, BlkBlock | null>();
  /** Template name → the file that declares it (`null` = searched everywhere, not found). */
  readonly #templateFiles = new Map<string, string | null>();
  /** Template name → its `_use` chain flattened into one block, plus any unresolved parents encountered. */
  readonly #effectiveTemplates = new Map<string, { readonly block: BlkBlock; readonly unresolved: readonly string[] } | null>();
  #templateCandidatePaths: string[] | undefined;
  /** Templates a `_use` chain referred to that no candidate file declares (diagnostics). */
  readonly #unresolvedTemplates = new Set<string>();
  /** Last failed open attempt per pack, used to throttle retries after the install is repaired. */
  readonly #packRetryAt = new Map<'aces.vromfs.bin' | 'char.vromfs.bin', number>();
  static readonly #MAX_INSPECT_CACHE = 256;
  static readonly #MAX_DECODED_BLK_CACHE = 512;
  static readonly #MAX_WEAPON_REF_CACHE = 512;
  static readonly #PACK_RETRY_INTERVAL_MS = 10_000;
  #aiResolver: VehicleAiResolver | undefined;
  #originResolver: VehicleOriginResolver | undefined;

  constructor(gameFolder: string) {
    this.#gameFolder = gameFolder;
  }

  /** Install the server's editable AI-version bridge. Pass `undefined` to remove it (tests). */
  setAiResolver(resolver: VehicleAiResolver | undefined): void {
    this.#aiResolver = resolver;
    this.#acesInspectCache.clear();
    this.#vehicleBlksCache.clear();
    this.#aiVehicleBlksCache.clear();
    this.#weaponRefCache.clear();
    this.#aiWeaponRefCache.clear();
  }

  /** Install the untouched source-mod baseline bridge for player-facing mod vehicles. */
  setOriginResolver(resolver: VehicleOriginResolver | undefined): void {
    this.#originResolver = resolver;
    this.#acesInspectCache.clear();
    this.#vehicleBlksCache.clear();
    this.#aiVehicleBlksCache.clear();
    this.#weaponRefCache.clear();
    this.#aiWeaponRefCache.clear();
  }

  /** Drop cached reads after the AI versions' overrides or plans changed. */
  invalidateAiCaches(): void {
    this.#acesInspectCache.clear();
    // Base vehicles' discovered BLKs come from immutable stock/source packs. Only AI versions can
    // gain or lose paths when their plans/overrides change, so keep the much larger base cache.
    this.#aiVehicleBlksCache.clear();
    this.#aiWeaponRefCache.clear();
  }

  /** The game folder this inspector reads the packs from (quoted in warning messages). */
  get gameFolder(): string {
    return this.#gameFolder;
  }

  #getPack(packName: 'aces.vromfs.bin' | 'char.vromfs.bin'): OpenedPack | undefined {
    if (packName === 'aces.vromfs.bin') {
      if (this.#acesPack === undefined) {
        this.#acesPack = openPackFromDisk(this.#gameFolder, 'aces.vromfs.bin') ?? null;
        if (this.#acesPack === null) this.#packRetryAt.set(packName, Date.now());
      }
      return this.#acesPack ?? undefined;
    }
    if (this.#charPack === undefined) {
      this.#charPack = openPackFromDisk(this.#gameFolder, 'char.vromfs.bin') ?? null;
      if (this.#charPack === null) this.#packRetryAt.set(packName, Date.now());
    }
    return this.#charPack ?? undefined;
  }

  /**
   * Open the materialized game pack separately from the preferred baseline pack. This is strictly
   * a read fallback for files that only exist because another enabled mod added them (mod vehicles,
   * their weapons and templates); stock files always keep using the stock baseline.
   */
  #getActivePack(packName: 'aces.vromfs.bin' | 'char.vromfs.bin'): OpenedPack | undefined {
    const primary = packName === 'aces.vromfs.bin' ? this.#acesPack : this.#charPack;
    if (primary?.source === 'active') return primary;
    const activePath = join(this.#gameFolder, packName);
    if (!existsSync(activePath)) return undefined;
    if (packName === 'aces.vromfs.bin') {
      if (this.#acesActivePack === undefined) this.#acesActivePack = openPackAt(activePath, 'active') ?? null;
      return this.#acesActivePack ?? undefined;
    }
    if (this.#charActivePack === undefined) this.#charActivePack = openPackAt(activePath, 'active') ?? null;
    return this.#charActivePack ?? undefined;
  }

  /**
   * Read a BLK tree from the baseline pack first, then from the materialized pack when the path
   * exists only there. `source` tells the caller which pack actually supplied the file.
   */
  #readBlkFromAny(
    packName: 'aces.vromfs.bin' | 'char.vromfs.bin',
    blkPath: string,
  ): { readonly root: BlkBlock; readonly source: 'stock' | 'active'; readonly blkPath: string } | undefined {
    const normalized = blkPath.trim().replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
    const primary = this.#getPack(packName);
    if (primary) {
      const actual = primary.lowerToActual.get(normalized);
      if (actual) {
        const root = this.#readBlkFromPack(primary, normalized);
        if (root) return { root, source: primary.source, blkPath: actual };
      }
    }
    const active = this.#getActivePack(packName);
    if (active && active !== primary) {
      const actual = active.lowerToActual.get(normalized);
      if (actual) {
        const root = this.#readBlkFromPack(active, normalized);
        if (root) return { root, source: 'active', blkPath: actual };
      }
    }
    return undefined;
  }

  /**
   * Whether `packName` can be opened right now. Every stock-existence check answers `undefined`
   * when the pack is unavailable, which callers must treat as "unknown", never as "missing".
   *
   * A pack that failed to open before is retried (at most once every 10s), so a launcher run that
   * restores `wtoffline/stock/` heals a server that is already running.
   */
  isPackAvailable(packName: 'aces.vromfs.bin' | 'char.vromfs.bin'): boolean {
    if (this.#getPack(packName) !== undefined) return true;
    const lastAttempt = this.#packRetryAt.get(packName) ?? 0;
    if (Date.now() - lastAttempt < VehicleBlkInspector.#PACK_RETRY_INTERVAL_MS) return false;
    if (packName === 'aces.vromfs.bin') {
      this.#acesPack = undefined;
      if (this.#getPack(packName) !== undefined) {
        this.#acesActivePack = undefined;
        this.#decodedBlkCache.clear();
        this.#acesOverlayIndex = undefined;
        this.#weaponRefCache.clear();
        this.#aiWeaponRefCache.clear();
        this.#templateCandidatePaths = undefined;
        this.#templateTrees.clear();
        this.#templateFiles.clear();
        this.#effectiveTemplates.clear();
        this.#weaponCatalogCache = undefined;
        this.#sensorCatalogCache = undefined;
        this.#vehicleBlksCache.clear();
        this.#aiVehicleBlksCache.clear();
        this.#acesInspectCache.clear();
        return true;
      }
      return false;
    }
      this.#charPack = undefined;
      if (this.#getPack(packName) !== undefined) {
        this.#charActivePack = undefined;
        this.#decodedBlkCache.clear();
        this.#weaponRefCache.clear();
        this.#aiWeaponRefCache.clear();
        this.#stockWpcostNames = undefined;
      this.#wpcostRoot = undefined;
      this.#wpcostByName = undefined;
      this.#wpcostByLowerName = undefined;
      this.#unittagsRoot = undefined;
      this.#unittagsByName = undefined;
      this.#ammoModCache = undefined;
      this.#carrierCache = undefined;
      return true;
    }
    return false;
  }

  /** True when the vehicle's wpcost block exists only in the materialized mod packs. */
  isModVehicle(vehicleId: string): boolean | undefined {
    const pack = this.#getPack('char.vromfs.bin');
    if (!pack) return undefined;
    try {
      this.#ensureWpcostIndex(pack);
      if (!this.#stockWpcostNames) return undefined;
      return !this.#stockWpcostNames.has(vehicleId.trim().toLowerCase());
    } catch {
      return undefined;
    }
  }

  /** Names that exist in the materialized wpcost but not in the stock wpcost (mod vehicles). */
  listModVehicleIds(): readonly string[] {
    const pack = this.#getPack('char.vromfs.bin');
    if (!pack) return [];
    try {
      this.#ensureWpcostIndex(pack);
      if (!this.#stockWpcostNames) return [];
      return (this.#wpcostRoot?.blocks ?? [])
        .map((b) => b.name)
        .filter((name) => !this.#stockWpcostNames!.has(name.toLowerCase()))
        .sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
  }

  #readBlkFromPack(pack: OpenedPack, blkPath: string): BlkBlock | undefined {
    const normalized = blkPath.trim().replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
    const actual = pack.lowerToActual.get(normalized);
    if (!actual) return undefined;
    let packId = this.#decodedPackIds.get(pack);
    if (packId === undefined) {
      packId = this.#nextDecodedPackId++;
      this.#decodedPackIds.set(pack, packId);
    }
    const cacheKey = `${packId}\0${normalized}`;
    const cached = this.#decodedBlkCache.get(cacheKey);
    if (cached) {
      // Refresh insertion order so the bounded cache evicts the least recently used tree.
      this.#decodedBlkCache.delete(cacheKey);
      this.#decodedBlkCache.set(cacheKey, cached);
      return cached;
    }
    const raw = getFile(pack.archive, actual);
    const tree = isBinaryBlk(raw)
      ? decodeBlk(raw, pack.shared)
      : parseBlkText(Buffer.from(raw).toString('utf8'));
    this.#decodedBlkCache.set(cacheKey, tree);
    while (this.#decodedBlkCache.size > VehicleBlkInspector.#MAX_DECODED_BLK_CACHE) {
      const oldestKey = this.#decodedBlkCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.#decodedBlkCache.delete(oldestKey);
    }
    return tree;
  }

  /**
   * Player-facing mod-vehicle baseline lookup. AI versions use the AI resolver instead, and stock
   * vehicles keep the stock-pack baseline, so both are explicitly excluded here.
   */
  #readOriginTreeForVehicle(vehicleId: string | undefined, blkPath: string): BlkBlock | undefined {
    if (!vehicleId || !this.#originResolver) return undefined;
    if (this.#aiResolver?.isAiVehicle(vehicleId)) return undefined;
    if (!this.#originResolver.isModVehicle(vehicleId)) return undefined;
    try {
      return this.#originResolver.readTree(vehicleId, blkPath);
    } catch {
      return undefined;
    }
  }

  #readOriginRawTextForVehicle(
    vehicleId: string | undefined,
    blkPath: string,
  ): { readonly text: string; readonly isOriginalText: boolean } | undefined {
    if (!vehicleId || !this.#originResolver) return undefined;
    if (this.#aiResolver?.isAiVehicle(vehicleId)) return undefined;
    if (!this.#originResolver.isModVehicle(vehicleId)) return undefined;
    try {
      return this.#originResolver.readRawText(vehicleId, blkPath);
    } catch {
      return undefined;
    }
  }

  #readOriginWpcostBlock(vehicleId: string | undefined): BlkBlock | undefined {
    if (!vehicleId || !this.#originResolver) return undefined;
    if (this.#aiResolver?.isAiVehicle(vehicleId)) return undefined;
    if (!this.#originResolver.isModVehicle(vehicleId)) return undefined;
    try {
      return this.#originResolver.readWpcostBlock(vehicleId);
    } catch {
      return undefined;
    }
  }

  #ensureWpcostIndex(pack: OpenedPack): Map<string, BlkBlock> | undefined {
    if (this.#wpcostRoot === undefined) {
      const primaryRoot = this.#readBlkFromPack(pack, 'config/wpcost.blk') ?? null;
      const mergedBlocks = primaryRoot ? [...primaryRoot.blocks] : [];
      if (pack.source === 'stock') {
        this.#stockWpcostNames = new Set((primaryRoot?.blocks ?? []).map((b) => b.name.toLowerCase()));
        // The materialized char pack carries blocks added by other enabled mods. Add only
        // names the stock file does not have, so stock entries and baselines stay authoritative.
        const active = this.#getActivePack('char.vromfs.bin');
        if (active && active !== pack) {
          try {
            const activeRoot = this.#readBlkFromPack(active, 'config/wpcost.blk');
            const seen = new Set(mergedBlocks.map((b) => b.name.toLowerCase()));
            for (const block of activeRoot?.blocks ?? []) {
              const key = block.name.toLowerCase();
              if (seen.has(key)) continue;
              seen.add(key);
              mergedBlocks.push(block);
            }
          } catch {
            // A broken active pack must not hide the stock index.
          }
        }
      }
      if (mergedBlocks.length > 0) {
        this.#wpcostRoot = {
          name: primaryRoot?.name ?? '',
          params: primaryRoot?.params ?? [],
          blocks: mergedBlocks,
        };
        const byName = new Map<string, BlkBlock>();
        const byLower = new Map<string, BlkBlock>();
        for (const b of this.#wpcostRoot.blocks) {
          if (!byName.has(b.name)) byName.set(b.name, b);
          const low = b.name.toLowerCase();
          if (!byLower.has(low)) byLower.set(low, b);
        }
        this.#wpcostByName = byName;
        this.#wpcostByLowerName = byLower;
      } else {
        this.#wpcostRoot = null;
      }
    }
    return this.#wpcostByName;
  }

  #lookupWpcostBlock(pack: OpenedPack, vehicleId: string): BlkBlock | undefined {
    const byName = this.#ensureWpcostIndex(pack);
    if (!byName) return undefined;
    const trimmed = vehicleId.trim();
    return byName.get(trimmed) ?? this.#wpcostByLowerName?.get(trimmed.toLowerCase());
  }

  #ensureUnittagsIndex(pack: OpenedPack): Map<string, BlkBlock> | undefined {
    if (this.#unittagsRoot === undefined) {
      const primaryRoot = this.#readBlkFromPack(pack, 'config/unittags.blk') ?? null;
      const mergedBlocks = primaryRoot ? [...primaryRoot.blocks] : [];
      if (pack.source === 'stock') {
        const active = this.#getActivePack('char.vromfs.bin');
        if (active && active !== pack) {
          try {
            const activeRoot = this.#readBlkFromPack(active, 'config/unittags.blk');
            const seen = new Set(mergedBlocks.map((b) => b.name.toLowerCase()));
            for (const block of activeRoot?.blocks ?? []) {
              const key = block.name.toLowerCase();
              if (seen.has(key)) continue;
              seen.add(key);
              mergedBlocks.push(block);
            }
          } catch {
            // A broken active pack must not hide the stock index.
          }
        }
      }
      if (mergedBlocks.length > 0) {
        this.#unittagsRoot = {
          name: primaryRoot?.name ?? '',
          params: primaryRoot?.params ?? [],
          blocks: mergedBlocks,
        };
        const byName = new Map<string, BlkBlock>();
        for (const b of this.#unittagsRoot.blocks) {
          if (!byName.has(b.name)) byName.set(b.name, b);
        }
        this.#unittagsByName = byName;
      } else {
        this.#unittagsRoot = null;
      }
    }
    return this.#unittagsByName;
  }

  /**
   * How a stock vehicle that carries `weaponName` natively presents its ammo, read from its wpcost entry.
   * The vehicle is the one declaring `bulletsIconParams/<weaponName>` (the icon badges of the gun's default
   * rounds); without such a vehicle, the one listing most of `beltNames` (belt names are shared between
   * related guns, so the best overlap is the closest match). `mods` holds the ammo modifications that
   * vehicle lists, by lower-case name, with their display fields (`bulletsIconParam`, `caliber`,
   * `hasTracer`): a belt that only repeats a gun's default rounds is left out there, so copying this list
   * avoids duplicate entries. `iconParam` is set only when the vehicle declares the gun itself.
   * `undefined` when no stock vehicle lists any of the belts or the pack is unreadable.
   */
  findNativeGunCarrier(weaponName: string, beltNames: readonly string[] = []): { readonly vehicle: string; readonly iconParam?: BlkValue; readonly mods: ReadonlyMap<string, Readonly<Record<string, BlkValue>>> } | undefined {
    const pack = this.#getPack('char.vromfs.bin');
    if (!pack) return undefined;
    try {
      this.#ensureWpcostIndex(pack);
      const lower = weaponName.toLowerCase();
      const belts = new Set(beltNames.map((n) => n.toLowerCase()));
      const cacheKey = lower + '|' + [...belts].sort().join(',');
      this.#carrierCache ??= new Map();
      if (this.#carrierCache.has(cacheKey)) return this.#carrierCache.get(cacheKey);
      const exact: { veh: BlkBlock; icon: BlkValue }[] = [];
      let best: { veh: BlkBlock; overlap: number } | undefined;
      for (const veh of this.#wpcostRoot?.blocks ?? []) {
        const icon = veh.blocks.find((b) => b.name === 'bulletsIconParams')?.params.find((p) => p.name.toLowerCase() === lower);
        if (icon) { exact.push({ veh, icon: icon.value }); continue; }
        if (belts.size === 0 || exact.length > 0) continue;
        const listed = veh.blocks.find((b) => b.name === 'modifications')?.blocks ?? [];
        const overlap = listed.filter((m) => belts.has(m.name.toLowerCase())).length;
        if (overlap > 0 && (!best || overlap > best.overlap)) best = { veh, overlap };
      }
      // Every vehicle that declares the gun contributes its belts (one may lack a shell another carries);
      // without any, the closest related vehicle does.
      const sources = exact.length > 0 ? exact.map((x) => x.veh) : (best ? [best.veh] : []);
      let found: { vehicle: string; iconParam?: BlkValue; mods: Map<string, Record<string, BlkValue>> } | undefined;
      if (sources.length > 0) {
        const mods = new Map<string, Record<string, BlkValue>>();
        for (const veh of sources) {
          for (const mod of veh.blocks.find((b) => b.name === 'modifications')?.blocks ?? []) {
            const key = mod.name.toLowerCase();
            if (mods.has(key)) continue;
            const fields: Record<string, BlkValue> = {};
            for (const p of mod.params) if (CARRIED_AMMO_FIELDS.has(p.name)) fields[p.name] = p.value;
            mods.set(key, fields);
          }
        }
        found = { vehicle: sources[0]!.name, ...(exact.length > 0 ? { iconParam: exact[0]!.icon } : {}), mods };
      }
      this.#carrierCache.set(cacheKey, found);
      return found;
    } catch {
      return undefined;
    }
  }

  /**
   * Display fields (`bulletsIconParam`, `caliber`, `hasTracer`) of an ammo belt as some stock vehicle
   * defines it in wpcost `modifications/<modName>`, preferring one that sets `bulletsIconParam`. Used when
   * no stock vehicle declares the gun itself. `undefined` when no vehicle defines that belt.
   */
  findStockAmmoModification(modName: string): Readonly<Record<string, BlkValue>> | undefined {
    const pack = this.#getPack('char.vromfs.bin');
    if (!pack) return undefined;
    try {
      this.#ensureWpcostIndex(pack);
      const lower = modName.toLowerCase();
      if (this.#ammoModCache?.has(lower)) return this.#ammoModCache.get(lower);
      this.#ammoModCache ??= new Map();
      let fallback: BlkBlock | undefined;
      let chosen: BlkBlock | undefined;
      for (const veh of this.#wpcostRoot?.blocks ?? []) {
        const mods = veh.blocks.find((b) => b.name === 'modifications');
        const mod = mods?.blocks.find((b) => b.name.toLowerCase() === lower);
        if (!mod) continue;
        if (mod.params.some((p) => p.name === 'bulletsIconParam')) { chosen = mod; break; }
        fallback ??= mod;
      }
      chosen ??= fallback;
      let found: Record<string, BlkValue> | undefined;
      if (chosen) {
        found = {};
        for (const p of chosen.params) if (CARRIED_AMMO_FIELDS.has(p.name)) found[p.name] = p.value;
      }
      this.#ammoModCache.set(lower, found);
      return found;
    } catch {
      return undefined;
    }
  }

  /**
   * Check whether a vehicle block exists in `char.vromfs.bin -> config/wpcost.blk`.
   * Returns `undefined` when `char.vromfs.bin` itself cannot be opened.
   */
  hasWpcostBlock(vehicleId: string): boolean | undefined {
    if (this.#aiResolver?.isAiVehicle(vehicleId)) return this.#aiResolver.hasWpcost(vehicleId);
    const pack = this.#getPack('char.vromfs.bin');
    if (!pack) return undefined;
    try {
      const idx = this.#ensureWpcostIndex(pack);
      return idx ? idx.has(vehicleId) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Check whether a vehicle block exists in `char.vromfs.bin -> config/unittags.blk`.
   * Returns `undefined` when `char.vromfs.bin` itself cannot be opened.
   */
  hasUnittagsBlock(vehicleId: string): boolean | undefined {
    if (this.#aiResolver?.isAiVehicle(vehicleId)) return this.#aiResolver.hasUnittags(vehicleId);
    const pack = this.#getPack('char.vromfs.bin');
    if (!pack) return undefined;
    try {
      const idx = this.#ensureUnittagsIndex(pack);
      return idx ? idx.has(vehicleId) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Numeric value of `<vehicleId>/Shop/<name>` in the stock `config/unittags.blk` (the client's
   * precomputed info-card statistics). `null` when the unit or the field does not exist there;
   * `undefined` when `char.vromfs.bin` cannot be read.
   */
  getUnittagsShopValue(vehicleId: string, name: string): number | null | undefined {
    if (this.#aiResolver?.isAiVehicle(vehicleId)) return this.#aiResolver.getUnittagsShopValue(vehicleId, name);
    const pack = this.#getPack('char.vromfs.bin');
    if (!pack) return undefined;
    try {
      const idx = this.#ensureUnittagsIndex(pack);
      if (!idx) return undefined;
      const unit = idx.get(vehicleId);
      const shop = unit?.blocks.find((b) => b.name === 'Shop');
      const param = shop?.params.find((p) => p.name === name);
      if (!param) return null;
      const v = param.value;
      return (v.type === 'real' || v.type === 'int') && typeof v.value === 'number' && Number.isFinite(v.value) ? v.value : null;
    } catch {
      return undefined;
    }
  }

  /**
   * Check whether a target `.blk` path exists in `aces.vromfs.bin` (case-insensitive).
   * Returns `undefined` if `aces.vromfs.bin` itself cannot be opened.
   */
  hasAcesBlk(blkPath: string): boolean | undefined {
    const stock = this.#getPack('aces.vromfs.bin');
    if (!stock) return undefined;
    const normalized = blkPath.trim().replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
    if (this.#aiResolver?.isOwnedPath(normalized)) return this.#aiResolver.hasPath(normalized);
    if (stock.lowerToActual.has(normalized)) return true;
    return this.#getActivePack('aces.vromfs.bin')?.lowerToActual.has(normalized) === true;
  }

  /**
   * Every path in `aces.vromfs.bin` under a prefix, sorted. Used by the infantry weapon page and by
   * the self-check to walk all human unit BLKs without hard-coding a unit list.
   */
  listAcesPaths(prefix: string): readonly string[] {
    const packs = [this.#getPack('aces.vromfs.bin'), this.#getActivePack('aces.vromfs.bin')]
      .filter((p): p is OpenedPack => p !== undefined);
    if (packs.length === 0) return [];
    const wanted = prefix.trim().toLowerCase();
    const byLower = new Map<string, string>();
    for (const pack of packs) for (const path of pack.allPaths) {
      const key = path.toLowerCase();
      if (key.startsWith(wanted) && !byLower.has(key)) byLower.set(key, path);
    }
    return [...byLower.values()].sort();
  }

  /**
   * Discover every `.blk` file in `aces.vromfs.bin` that belongs to the given vehicle.
   */
  #getAcesOverlayIndex(): AcesOverlayPathIndex | undefined {
    const stockPack = this.#getPack('aces.vromfs.bin');
    const activePack = this.#getActivePack('aces.vromfs.bin');
    if (!stockPack && !activePack) return undefined;
    const cached = this.#acesOverlayIndex;
    if (cached && cached.stockPack === stockPack && cached.activePack === activePack) return cached;
    // Path-level overlay: stock files win, and files that exist only in the materialized
    // packs (mod vehicles, modded weapons/sensors) are visible. wpcost is handled separately
    // at block level because it is one file shared by stock and mod vehicles.
    const lowerToActual = new Map<string, string>();
    const allPathSet = new Set<string>();
    for (const p of [stockPack, activePack]) {
      if (!p) continue;
      for (const [key, actual] of p.lowerToActual) {
        if (!lowerToActual.has(key)) lowerToActual.set(key, actual);
      }
      for (const path of p.allPaths) allPathSet.add(path);
    }
    const index: AcesOverlayPathIndex = {
      stockPack,
      activePack,
      lowerToActual,
      allPaths: [...allPathSet].sort(),
    };
    this.#acesOverlayIndex = index;
    return index;
  }

  findVehicleAcesBlks(vehicleId: string): string[] {
    if (this.#aiResolver?.isAiVehicle(vehicleId)) {
      const idLower = vehicleId.toLowerCase();
      const cached = this.#aiVehicleBlksCache.get(idLower);
      if (cached) return [...cached];
      const found = [...this.#aiResolver.listVehicleBlks(vehicleId)];
      this.#aiVehicleBlksCache.set(idLower, found);
      return [...found];
    }
    const idLower = vehicleId.toLowerCase();
    const cached = this.#vehicleBlksCache.get(idLower);
    if (cached) return [...cached];
    const overlay = this.#getAcesOverlayIndex();
    if (!overlay) return [];
    const { stockPack, activePack, lowerToActual, allPaths } = overlay;
    const readBlk = (path: string): BlkBlock | undefined => {
      // Discover references from the source-mod baseline for player-facing mod vehicles. Reading
      // the active unit here would point at editor-generated private weapon copies and hide the
      // original shared weapons (the UI would then show the private, already-edited copies).
      const origin = this.#readOriginTreeForVehicle(vehicleId, path);
      if (origin) return origin;
      if (stockPack) {
        const root = this.#readBlkFromPack(stockPack, path);
        if (root) return root;
      }
      if (activePack && activePack !== stockPack) return this.#readBlkFromPack(activePack, path);
      return undefined;
    };

    const found: string[] = [];
    const seen = new Set<string>();
    const addIfExists = (candidate: string): void => {
      const actual = lowerToActual.get(candidate.toLowerCase());
      if (actual && !seen.has(actual.toLowerCase())) {
        seen.add(actual.toLowerCase());
        found.push(actual);
      }
    };

    // High-priority standard paths
    addIfExists(`gamedata/units/tankmodels/${idLower}.blk`);
    addIfExists(`gamedata/flightmodels/${idLower}.blk`);
    addIfExists(`gamedata/flightmodels/fm/${idLower}.blk`);
    addIfExists(`gamedata/units/ships/${idLower}.blk`);
    addIfExists(`gamedata/units/wheeled_vehicles/${idLower}.blk`);

    // If flightmodels/<id>.blk specifies fmFile, resolve it too
    const fmEntry = lowerToActual.get(`gamedata/flightmodels/${idLower}.blk`);
    if (fmEntry) {
      try {
        const root = readBlk(fmEntry);
        const fmFileParam = root?.params.find((p) => p.name.toLowerCase() === 'fmfile' && p.value.type === 'string');
        if (fmFileParam && fmFileParam.value.type === 'string' && fmFileParam.value.value) {
          const ref = fmFileParam.value.value.replaceAll('\\', '/').replace(/^\/+/, '');
          addIfExists(ref.toLowerCase().startsWith('gamedata/') ? ref : `gamedata/flightmodels/${ref}`);
        }
      } catch {
        // Ignore parse error on optional fmFile lookup
      }
    }

    // Fallback scan for any exact `<id>.blk` under gamedata/units or gamedata/flightmodels
    const suffix = `/${idLower}.blk`;
    for (const p of allPaths) {
      const pl = p.toLowerCase();
      if (pl.endsWith(suffix) && (pl.startsWith('gamedata/units/') || pl.startsWith('gamedata/flightmodels/'))) {
        addIfExists(p);
      }
    }

    // Discover ALL referenced weapon BLKs (guns, missiles, rockets, bombs, pods),
    // legacy weaponPresets/*.blk (for aircraft without WeaponSlots), and sensor BLKs (radar, RWR, MAW)
    const primaryUnitBlks = [...found];
    const discoveredWeapons: string[] = [];
    const discoveredPresets: string[] = [];
    const discoveredSensors: string[] = [];
    const visitedPresetBlks = new Set<string>();
    for (const unitBlkPath of primaryUnitBlks) {
      try {
        const root = readBlk(unitBlkPath);
        if (!root) continue;
        const collectRefs = (block: BlkBlock): void => {
          for (const param of block.params) {
            if (param.name.toLowerCase() === 'blk' && param.value.type === 'string' && param.value.value) {
              const ref = param.value.value.replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
              if (!ref.endsWith('.blk')) continue;
              if (ref.endsWith('/dummy_weapon.blk')) continue;
              const actual = lowerToActual.get(ref);
              if (!actual) continue;
              if (ref.startsWith('gamedata/weapons/')) {
                if (!seen.has(actual.toLowerCase())) {
                  seen.add(actual.toLowerCase());
                  discoveredWeapons.push(actual);
                }
              } else if (ref.startsWith('gamedata/sensors/')) {
                if (!seen.has(actual.toLowerCase())) {
                  seen.add(actual.toLowerCase());
                  discoveredSensors.push(actual);
                }
              } else if (ref.startsWith('gamedata/flightmodels/weaponpresets/') && !visitedPresetBlks.has(actual.toLowerCase())) {
                visitedPresetBlks.add(actual.toLowerCase());
                try {
                  const presetRoot = readBlk(actual);
                  if (presetRoot) {
                    let hasDirectWeapon = false;
                    const scanPreset = (pb: BlkBlock): void => {
                      for (const pp of pb.params) {
                        if (pp.name.toLowerCase() === 'blk' && pp.value.type === 'string' && pp.value.value) {
                          const wRef = pp.value.value.replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
                          if (!wRef.endsWith('.blk') || wRef.endsWith('/dummy_weapon.blk')) continue;
                          if (wRef.startsWith('gamedata/weapons/')) {
                            hasDirectWeapon = true;
                            const wActual = lowerToActual.get(wRef);
                            if (wActual && !seen.has(wActual.toLowerCase())) {
                              seen.add(wActual.toLowerCase());
                              discoveredWeapons.push(wActual);
                            }
                          }
                        }
                      }
                      for (const pc of pb.blocks) scanPreset(pc);
                    };
                    scanPreset(presetRoot);
                    if (hasDirectWeapon && !seen.has(actual.toLowerCase())) {
                      seen.add(actual.toLowerCase());
                      discoveredPresets.push(actual);
                    }
                  }
                } catch {
                  // Ignore unreadable preset BLK
                }
              }
            }
          }
          for (const child of block.blocks) {
            const cn = child.name.toLowerCase();
            if (
              cn === 'commonweapons' || cn === 'weapon' || cn === 'weaponslots' || cn === 'weaponslot'
              || cn === 'weaponpreset' || cn === 'weapon_presets' || cn === 'preset' || cn === 'weaponpilons'
              || cn === 'countermeasures' || cn === 'sensors' || cn === 'sensor' || cn === 'modifications'
            ) {
              collectRefs(child);
            }
          }
        };
        collectRefs(root);
      } catch {
        // Ignore optional weapon/sensor BLK discovery error
      }
    }

    // Unwrap container BLKs (e.g. helicopter Hellfire/Spike/Hydra/Stinger launchers & multi-rack bomb pods)
    // so the underlying rocketGuns/bombGuns BLKs are directly discoverable and tunable.
    const containerPaths = discoveredWeapons.filter((p) => p.toLowerCase().includes('/containers/'));
    for (const cPath of containerPaths) {
      try {
        const cRoot = readBlk(cPath);
        if (!cRoot) continue;
        const scanContainer = (blk: BlkBlock): void => {
          for (const param of blk.params) {
            if (param.name.toLowerCase() !== 'blk' || param.value.type !== 'string' || !param.value.value) continue;
            const norm = param.value.value.replaceAll('\\', '/').replace(/^\/+/, '');
            const normLow = norm.toLowerCase();
            if (!normLow.startsWith('gamedata/weapons/') || !normLow.endsWith('.blk') || normLow.endsWith('/dummy_weapon.blk')) continue;
            const actual = lowerToActual.get(normLow);
            if (actual && !seen.has(actual.toLowerCase())) {
              seen.add(actual.toLowerCase());
              discoveredWeapons.push(actual);
            }
          }
          for (const child of blk.blocks) scanContainer(child);
        };
        scanContainer(cRoot);
      } catch {
        // Ignore malformed container BLK
      }
    }

    const weaponRank = (p: string): number => {
      const l = p.toLowerCase();
      if (l.includes('/rocketguns/')) return 20;
      if (l.includes('/bombguns/')) return 30;
      if (l.includes('/containers/') || l.includes('/equipment/')) return 40;
      return 10; // cannons, tank guns, naval guns first
    };
    discoveredWeapons.sort((a, b) => weaponRank(a) - weaponRank(b) || a.localeCompare(b, undefined, { numeric: true }));
    discoveredPresets.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    discoveredSensors.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    found.push(...discoveredWeapons, ...discoveredPresets, ...discoveredSensors);
    this.#vehicleBlksCache.set(idLower, found);

    return [...found];
  }

  /**
   * Inspect primary BLKs of a vehicle (model + FM + primary cannon/gun weapon BLKs) for the
   * "Common Vehicle Parameters" tab.
   */
  inspectVehicleBundle(vehicleId: string): {
    readonly ok: boolean;
    readonly files: readonly InspectedBlkResult[];
  } {
    const blks = this.findVehicleAcesBlks(vehicleId);
    if (blks.length === 0) return { ok: false, files: [] };
    // Keep Common tab snappy: include all unit/FM BLKs + up to 6 primary gun/countermeasure BLKs
    const bundlePaths: string[] = [];
    let wepAdded = 0;
    for (const blkPath of blks) {
      const l = blkPath.toLowerCase();
      if (l.startsWith('gamedata/sensors/') || l.includes('/weaponpresets/')) continue;
      if (l.startsWith('gamedata/weapons/')) {
        if (wepAdded >= 6) continue;
        wepAdded++;
      }
      bundlePaths.push(blkPath);
    }
    const files: InspectedBlkResult[] = [];
    for (const blkPath of bundlePaths) {
      const res = this.inspectAcesBlkForVehicle(blkPath, vehicleId);
      if (res.ok) files.push(res);
    }
    return { ok: files.length > 0, files };
  }

  inspectAcesBlk(blkPath: string): InspectedBlkResult {
    return this.inspectAcesBlkForVehicle(blkPath);
  }

  /**
   * Same as `inspectAcesBlk`, with the vehicle context needed for shared weapon BLKs: an AI version
   * must see the untouched source/stock weapon, never the player's patched copy in the active pack.
   */
  inspectAcesBlkForVehicle(blkPath: string, vehicleId?: string): InspectedBlkResult {
    const normalized = blkPath.trim().replaceAll('\\', '/').replace(/^\/+/, '');
    const cacheKey = normalized.toLowerCase() + (vehicleId ? '|' + vehicleId.toLowerCase() : '');
    const cached = this.#acesInspectCache.get(cacheKey);
    if (cached) {
      // Refresh LRU order
      this.#acesInspectCache.delete(cacheKey);
      this.#acesInspectCache.set(cacheKey, cached);
      return cached;
    }
    const stockPack = this.#getPack('aces.vromfs.bin');
    if (!stockPack) {
      return {
        ok: false,
        pack: 'aces.vromfs.bin',
        blkPath: normalized,
        source: 'active',
        blockPaths: [],
        params: [],
        error: 'ACES_PACK_NOT_FOUND',
      };
    }
    let pack = stockPack;
    let originBaseline = false;
    try {
      const ai = this.#aiResolver;
      const aiVehicle = Boolean(vehicleId && ai?.isAiVehicle(vehicleId));
      if (aiVehicle || ai?.isOwnedPath(normalized)) {
        const root = aiVehicle
          ? ai!.readBaselineVehicleTree(vehicleId!, normalized)
          : ai!.readBaselineTree(normalized);
        if (!root) {
          return {
            ok: false,
            pack: 'aces.vromfs.bin',
            blkPath: normalized,
            source: 'ai',
            blockPaths: [],
            params: [],
            error: 'BLK_NOT_FOUND_IN_PACK',
          };
        }
        const { params, blockPaths } = flattenBlkBlock(root);
        const result: InspectedBlkResult = {
          ok: true,
          pack: 'aces.vromfs.bin',
          blkPath: normalized,
          source: 'ai',
          blockPaths,
          params,
        };
        this.#acesInspectCache.set(cacheKey, result);
        return result;
      }
      // Player-facing mod vehicles must be compared against the source mod's untouched copy.
      // The materialized active pack contains this editor's own previous patches after a restart
      // and would otherwise make every saved edit look like the new baseline.
      let root = this.#readOriginTreeForVehicle(vehicleId, normalized);
      if (root) {
        originBaseline = true;
      } else {
        root = this.#readBlkFromPack(stockPack, normalized);
        if (!root) {
          const active = this.#getActivePack('aces.vromfs.bin');
          if (active && active !== stockPack) {
            const activeRoot = this.#readBlkFromPack(active, normalized);
            if (activeRoot) {
              pack = active;
              root = activeRoot;
            }
          }
        }
      }
      if (!root) {
        return {
          ok: false,
          pack: 'aces.vromfs.bin',
          blkPath: normalized,
          source: stockPack.source,
          blockPaths: [],
          params: [],
          error: 'BLK_NOT_FOUND_IN_PACK',
        };
      }
      const { params, blockPaths } = flattenBlkBlock(root);
      const result: InspectedBlkResult = {
        ok: true,
        pack: 'aces.vromfs.bin',
        blkPath: pack.lowerToActual.get(cacheKey) ?? normalized,
        source: originBaseline ? 'stock' : pack.source,
        blockPaths,
        params,
      };
      if (this.#acesInspectCache.size >= VehicleBlkInspector.#MAX_INSPECT_CACHE) {
        const oldestKey = this.#acesInspectCache.keys().next().value;
        if (oldestKey !== undefined) this.#acesInspectCache.delete(oldestKey);
      }
      this.#acesInspectCache.set(cacheKey, result);
      return result;
    } catch (error) {
      return {
        ok: false,
        pack: 'aces.vromfs.bin',
        blkPath,
        source: pack.source,
        blockPaths: [],
        params: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * List every weapon/missile/bomb/cannon/pod `.blk` in `aces.vromfs.bin` with category tags
   * for the universal weapon replacement picker.
   */
  listAllWeaponBlks(): ReadonlyArray<{ readonly path: string; readonly name: string; readonly category: string }> {
    if (this.#weaponCatalogCache) return this.#weaponCatalogCache;
    const stock = this.#getPack('aces.vromfs.bin');
    if (!stock) return [];
    const paths = new Map<string, string>();
    for (const pack of [stock, this.#getActivePack('aces.vromfs.bin')]) {
      if (!pack) continue;
      for (const path of pack.allPaths) {
        const key = path.toLowerCase();
        if (!paths.has(key)) paths.set(key, path);
      }
    }
    const items: Array<{ readonly path: string; readonly name: string; readonly category: string }> = [];
    for (const p of paths.values()) {
      const l = p.toLowerCase();
      if (!l.startsWith('gamedata/weapons/') || !l.endsWith('.blk')) continue;
      if (l.endsWith('/dummy_weapon.blk') || l.includes('/wto_private/')) continue;
      let category = 'air_gun';
      if (l.includes('/rocketguns/')) category = 'missile';
      else if (l.includes('/bombguns/')) category = 'bomb';
      else if (l.includes('/groundmodels_weapons/')) category = 'ground';
      else if (l.includes('/navalmodels_weapons/')) category = 'naval';
      else if (l.includes('/containers/') || l.includes('/equipment/')) category = 'pod';
      const base = p.split('/').pop() ?? p;
      items.push({ path: p, name: base.replace(/\.blk$/i, ''), category });
    }
    this.#weaponCatalogCache = items;
    return items;
  }

  /**
   * Enumerate all sensor / radar / RWR / MLWS / IRST BLKs from `aces.vromfs.bin` (cached once).
   */
  listAllSensorBlks(): ReadonlyArray<{ readonly path: string; readonly name: string; readonly category: string }> {
    if (this.#sensorCatalogCache) return this.#sensorCatalogCache;
    const stock = this.#getPack('aces.vromfs.bin');
    if (!stock) return [];
    const paths = new Map<string, string>();
    for (const pack of [stock, this.#getActivePack('aces.vromfs.bin')]) {
      if (!pack) continue;
      for (const path of pack.allPaths) {
        const key = path.toLowerCase();
        if (!paths.has(key)) paths.set(key, path);
      }
    }
    const items: Array<{ readonly path: string; readonly name: string; readonly category: string }> = [];
    for (const p of paths.values()) {
      const l = p.toLowerCase();
      if (!l.startsWith('gamedata/sensors/') || !l.endsWith('.blk')) continue;
      if (l.includes('/wto_ai/')) continue;
      const base = (p.split('/').pop() ?? p).replace(/\.blk$/i, '');
      const bl = base.toLowerCase();
      let category = 'radar';
      if (l.includes('/naval/') || /naval|ship|maritime/.test(bl)) category = 'naval';
      else if (/mlws|maws|lws|aar_47|aar_54|aar_57|praetorian_lws|dircm|ld_/.test(bl)) category = 'mlws';
      else if (/rwr|apr_|alr_|spo_|ari_|serval|spectra|sherloc|tarang|j_apr|an_alr/.test(bl)) category = 'rwr';
      else if (/irst|ols|pirate|osf|flir|tp_|opt|laser|tads|pnvs|sniper|litening|damocles|targeting/.test(bl)) category = 'irst';
      items.push({ path: p, name: base, category });
    }
    this.#sensorCatalogCache = items;
    return items;
  }

  /**
   * List all global projectile-type preset BLKs (`gamedata/damage_model/projectile_types/*.blk`).
   */
  listProjectileTypeBlks(): readonly string[] {
    const stock = this.#getPack('aces.vromfs.bin');
    if (!stock) return [];
    const paths = new Map<string, string>();
    for (const pack of [stock, this.#getActivePack('aces.vromfs.bin')]) {
      if (!pack) continue;
      for (const path of pack.allPaths) {
        const key = path.toLowerCase();
        if (!paths.has(key)) paths.set(key, path);
      }
    }
    const out: string[] = [];
    for (const p of paths.values()) {
      const l = p.toLowerCase();
      if (l.startsWith('gamedata/damage_model/projectile_types/') && l.endsWith('.blk')) {
        out.push(p);
      }
    }
    out.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return out;
  }

  /**
   * Read a fresh deep-cloned BLK tree directly from `aces.vromfs.bin` (preferring stock).
   */
  readStockAcesBlkTree(blkPath: string): BlkBlock | undefined {
    try {
      const found = this.#readBlkFromAny('aces.vromfs.bin', blkPath);
      return found ? cloneBlock(found.root) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Baseline tree for a patch target: AI-owned paths resolve to the AI version's untouched
   * source/stock copy, every other path keeps the stock-baseline read used by player patches.
   * Patch ops must be computed against this baseline (launcher applies them after materializing the
   * AI baseline file), never against the already-edited active pack.
   */
  readBaselineAcesBlkTree(blkPath: string): BlkBlock | undefined {
    if (this.#aiResolver?.isOwnedPath(blkPath)) return this.#aiResolver.readBaselineTree(blkPath);
    return this.readStockAcesBlkTree(blkPath);
  }

  /** Baseline tree as seen by one vehicle (AI versions also resolve shared source-mod weapons). */
  readBaselineAcesBlkTreeForVehicle(vehicleId: string, blkPath: string): BlkBlock | undefined {
    if (this.#aiResolver?.isAiVehicle(vehicleId)) {
      return this.#aiResolver.readBaselineVehicleTree(vehicleId, blkPath);
    }
    const originTree = this.#readOriginTreeForVehicle(vehicleId, blkPath);
    if (originTree) return originTree;
    return this.readStockAcesBlkTree(blkPath);
  }

  /**
   * Find every `[index]`-disambiguated block path inside `vehicleBlkPath` whose `blk` string
   * parameter points to `targetWeaponBlk` (case-insensitive, slash-normalized).
   */
  findWeaponBlkRefPaths(vehicleBlkPath: string, targetWeaponBlk: string, vehicleId?: string): string[][] {
    const wantLower = targetWeaponBlk.trim().replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
    const hostKey = vehicleBlkPath.trim().replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
    const vehicleKey = (vehicleId ?? '').toLowerCase();
    const cacheKey = `${vehicleKey}\0${hostKey}`;
    const aiDependent = (vehicleId !== undefined && this.#aiResolver?.isAiVehicle(vehicleId) === true)
      || this.#aiResolver?.isOwnedPath(vehicleBlkPath) === true;
    const cache = aiDependent ? this.#aiWeaponRefCache : this.#weaponRefCache;
    let refsByTarget = cache.get(cacheKey);
    if (refsByTarget) {
      cache.delete(cacheKey);
      cache.set(cacheKey, refsByTarget);
    } else {
      let root: BlkBlock | undefined;
      try {
        if (vehicleId && this.#aiResolver?.isAiVehicle(vehicleId)) {
          root = this.#aiResolver.readBaselineVehicleTree(vehicleId, vehicleBlkPath);
        } else if (this.#aiResolver?.isOwnedPath(vehicleBlkPath)) {
          root = this.#aiResolver.readBaselineTree(vehicleBlkPath);
        } else {
          root = this.#readOriginTreeForVehicle(vehicleId, vehicleBlkPath)
            ?? this.#readBlkFromAny('aces.vromfs.bin', vehicleBlkPath)?.root;
        }
      } catch {
        return [];
      }
      if (!root) return [];
      refsByTarget = new Map<string, string[][]>();
      const index = refsByTarget;
      const walk = (block: BlkBlock, currentPath: readonly string[]): void => {
        for (const param of block.params) {
          if (param.name.toLowerCase() !== 'blk' || param.value.type !== 'string') continue;
          const ref = param.value.value.trim().replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
          if (!ref) continue;
          let indexedPaths = index.get(ref);
          if (!indexedPaths) {
            indexedPaths = [];
            index.set(ref, indexedPaths);
          }
          indexedPaths.push([...currentPath]);
        }
        const nameCounts = new Map<string, number>();
        for (const child of block.blocks) {
          nameCounts.set(child.name, (nameCounts.get(child.name) ?? 0) + 1);
        }
        const seenIdx = new Map<string, number>();
        for (const child of block.blocks) {
          const total = nameCounts.get(child.name) ?? 1;
          const idx = seenIdx.get(child.name) ?? 0;
          seenIdx.set(child.name, idx + 1);
          const seg = total > 1 ? `${child.name}[${idx}]` : child.name;
          walk(child, [...currentPath, seg]);
        }
      };
      walk(root, []);
      cache.set(cacheKey, refsByTarget);
      while (cache.size > VehicleBlkInspector.#MAX_WEAPON_REF_CACHE) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        cache.delete(oldestKey);
      }
    }
    if (!refsByTarget) return [];
    const matches = refsByTarget.get(wantLower);
    return matches ? matches.map((path) => [...path]) : [];
  }

  /**
   * Read numeric root parameters of `config/gameparams.blk` (global defaults that vehicle BLKs can
   * override, e.g. `defaultHullWaterCoeff` for amphibious hull water drag).
   */
  readGameParams(names: readonly string[]): Record<string, number> {
    const out: Record<string, number> = {};
    const pack = this.#getPack('aces.vromfs.bin');
    if (!pack) return out;
    try {
      const root = this.#readBlkFromPack(pack, 'config/gameparams.blk');
      for (const param of root?.params ?? []) {
        if (!names.includes(param.name)) continue;
        if (param.value.type === 'real' || param.value.type === 'int') out[param.name] = param.value.value;
      }
    } catch {
      // Optional defaults; the panel falls back to "unknown"
    }
    return out;
  }

  /**
   * Read stock numeric root fields for a vehicle directly from `wtoffline/stock/char.vromfs.bin -> config/wpcost.blk`.
   * Returns `undefined` if stock `char.vromfs.bin` is unavailable (only active pack exists) or the vehicle block is absent.
   */
  /** Return a fresh deep-cloned stock vehicle block from config/wpcost.blk so callers can safely mutate it. */
  readStockWpcostVehicleBlock(vehicleId: string): BlkBlock | undefined {
    if (this.#aiResolver?.isAiVehicle(vehicleId)) return this.#aiResolver.readBaselineWpcostBlock(vehicleId);
    const originBlock = this.#readOriginWpcostBlock(vehicleId);
    if (originBlock) return cloneBlock(originBlock);
    const pack = this.#getPack('char.vromfs.bin');
    if (!pack) return undefined;
    try {
      const found = this.#lookupWpcostBlock(pack, vehicleId);
      return found ? cloneBlock(found) : undefined;
    } catch {
      return undefined;
    }
  }

  readStockWpcostSummary(vehicleId: string, fieldNames: ReadonlySet<string>): Record<string, number> | undefined {
    if (this.#aiResolver?.isAiVehicle(vehicleId)) {
      const block = this.#aiResolver.readBaselineWpcostBlock(vehicleId);
      if (!block) return undefined;
      const out: Record<string, number> = {};
      for (const param of block.params) {
        if (!fieldNames.has(param.name)) continue;
        if (param.value.type === 'int' || param.value.type === 'real') out[param.name] = param.value.value;
      }
      return out;
    }
    const originBlock = this.#readOriginWpcostBlock(vehicleId);
    if (originBlock) {
      const out: Record<string, number> = {};
      for (const param of originBlock.params) {
        if (!fieldNames.has(param.name)) continue;
        if (param.value.type === 'int' || param.value.type === 'real') out[param.name] = param.value.value;
      }
      return out;
    }
    const pack = this.#getPack('char.vromfs.bin');
    if (!pack || pack.source !== 'stock') return undefined;
    try {
      const byName = this.#ensureWpcostIndex(pack);
      if (!byName) return undefined;
      const vehBlock = byName.get(vehicleId);
      if (!vehBlock) return undefined;
      const out: Record<string, number> = {};
      for (const param of vehBlock.params) {
        if (!fieldNames.has(param.name)) continue;
        if (param.value.type === 'int' || param.value.type === 'real') {
          out[param.name] = param.value.value;
        }
      }
      return out;
    } catch {
      return undefined;
    }
  }

  inspectWpcostVehicle(vehicleId: string): InspectedBlkResult {
    if (this.#aiResolver?.isAiVehicle(vehicleId)) {
      const block = this.#aiResolver.readBaselineWpcostBlock(vehicleId);
      if (!block) {
        return {
          ok: false,
          pack: 'char.vromfs.bin',
          blkPath: 'config/wpcost.blk',
          source: 'ai',
          blockPaths: [],
          params: [],
          error: 'VEHICLE_BLOCK_NOT_FOUND',
        };
      }
      const flat = flattenBlkBlock(block);
      return {
        ok: true,
        pack: 'char.vromfs.bin',
        blkPath: 'config/wpcost.blk',
        source: 'ai',
        blockPaths: flat.blockPaths,
        params: flat.params,
      };
    }
    const pack = this.#getPack('char.vromfs.bin');
    if (!pack) {
      return {
        ok: false,
        pack: 'char.vromfs.bin',
        blkPath: 'config/wpcost.blk',
        source: 'active',
        blockPaths: [],
        params: [],
        error: 'CHAR_PACK_NOT_FOUND',
      };
    }
    let vehicleSource: 'stock' | 'active' = pack.source;
    try {
      // Mod vehicles have no stock block. Use the source mod's untouched wpcost block as the
      // baseline so a restart does not present last session's edits as the original data.
      const originBlock = this.#readOriginWpcostBlock(vehicleId);
      if (originBlock) {
        const flat = flattenBlkBlock(originBlock);
        return {
          ok: true,
          pack: 'char.vromfs.bin',
          blkPath: 'config/wpcost.blk',
          source: 'stock',
          blockPaths: flat.blockPaths,
          params: flat.params,
        };
      }
      vehicleSource = this.isModVehicle(vehicleId) === true ? 'active' : pack.source;
      const byName = this.#ensureWpcostIndex(pack);
      if (!byName) {
        return {
          ok: false,
          pack: 'char.vromfs.bin',
          blkPath: 'config/wpcost.blk',
          source: vehicleSource,
          blockPaths: [],
          params: [],
          error: 'WPCOST_NOT_FOUND',
        };
      }
      const vehBlock = byName.get(vehicleId);
      if (!vehBlock) {
        return {
          ok: false,
          pack: 'char.vromfs.bin',
          blkPath: 'config/wpcost.blk',
          source: vehicleSource,
          blockPaths: [],
          params: [],
          error: 'VEHICLE_BLOCK_NOT_FOUND',
        };
      }
      const { params, blockPaths } = flattenBlkBlock(vehBlock);
      return {
        ok: true,
        pack: 'char.vromfs.bin',
        blkPath: 'config/wpcost.blk',
        source: vehicleSource,
        blockPaths,
        params,
      };
    } catch (error) {
      return {
        ok: false,
        pack: 'char.vromfs.bin',
        blkPath: 'config/wpcost.blk',
        source: vehicleSource,
        blockPaths: [],
        params: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Read an `aces.vromfs.bin` BLK file as raw text. If the archive entry is already plain text,
   * returns the original UTF-8 text verbatim without reformatting; if binary BLK, decodes and formats once.
   */
  readStockAcesBlkRawText(
    blkPath: string,
  ): { ok: true; blkPath: string; source: 'stock' | 'active' | 'ai'; text: string; isOriginalText: boolean } | { ok: false; error: string } {
    return this.readStockPackBlkRawText('aces.vromfs.bin', blkPath);
  }

  /**
   * Raw baseline text of any BLK as seen by one vehicle. AI versions must show their own redirected
   * unit copies and the untouched source-mod/stock shared weapons, never the player's active pack.
   */
  readBaselineAcesRawTextForVehicle(
    vehicleId: string,
    blkPath: string,
  ): { ok: true; blkPath: string; source: 'stock' | 'active' | 'ai'; text: string; isOriginalText: boolean } | { ok: false; error: string } {
    const normalized = blkPath.trim().replaceAll('\\', '/').replace(/^\/+/, '');
    if (this.#aiResolver?.isAiVehicle(vehicleId)) {
      const raw = this.#aiResolver.isOwnedPath(normalized)
        ? this.#aiResolver.readBaselineRawText(normalized)
        : this.#aiResolver.readBaselineVehicleRawText(vehicleId, normalized);
      if (!raw) return { ok: false, error: 'BLK_NOT_FOUND' };
      return { ok: true, blkPath: normalized, source: 'ai', text: raw.text, isOriginalText: raw.isOriginalText };
    }
    const originRaw = this.#readOriginRawTextForVehicle(vehicleId, normalized);
    if (originRaw) {
      return { ok: true, blkPath: normalized, source: 'stock', text: originRaw.text, isOriginalText: originRaw.isOriginalText };
    }
    return this.readStockAcesBlkRawText(blkPath);
  }

  hasPackBlk(packName: 'aces.vromfs.bin' | 'char.vromfs.bin', blkPath: string): boolean | undefined {
    const stock = this.#getPack(packName);
    if (!stock) return undefined;
    const normalized = blkPath.trim().replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
    if (stock.lowerToActual.has(normalized)) return true;
    return this.#getActivePack(packName)?.lowerToActual.has(normalized) === true;
  }

  readStockPackBlkTree(packName: 'aces.vromfs.bin' | 'char.vromfs.bin', blkPath: string): BlkBlock | undefined {
    try {
      const found = this.#readBlkFromAny(packName, blkPath);
      return found ? cloneBlock(found.root) : undefined;
    } catch {
      return undefined;
    }
  }

  inspectPackBlk(packName: 'aces.vromfs.bin' | 'char.vromfs.bin', blkPath: string): InspectedBlkResult {
    if (packName === 'aces.vromfs.bin') return this.inspectAcesBlk(blkPath);
    const stockPack = this.#getPack(packName);
    if (!stockPack) {
      return { ok: false, pack: packName, blkPath, source: 'active', blockPaths: [], params: [], error: 'CHAR_PACK_NOT_FOUND' };
    }
    const normalized = blkPath.trim().replaceAll('\\', '/').replace(/^\/+/, '');
    try {
      let pack = stockPack;
      let root = this.#readBlkFromPack(stockPack, normalized);
      if (!root) {
        const active = this.#getActivePack(packName);
        if (active && active !== stockPack) {
          const activeRoot = this.#readBlkFromPack(active, normalized);
          if (activeRoot) {
            pack = active;
            root = activeRoot;
          }
        }
      }
      if (!root) {
        return { ok: false, pack: packName, blkPath: normalized, source: stockPack.source, blockPaths: [], params: [], error: 'BLK_NOT_FOUND_IN_PACK' };
      }
      const { params, blockPaths } = flattenBlkBlock(root);
      return {
        ok: true,
        pack: packName,
        blkPath: pack.lowerToActual.get(normalized.toLowerCase()) ?? normalized,
        source: pack.source,
        blockPaths,
        params,
      };
    } catch (error) {
      return {
        ok: false,
        pack: packName,
        blkPath: normalized,
        source: pack.source,
        blockPaths: [],
        params: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  readStockPackBlkRawText(
    packName: 'aces.vromfs.bin' | 'char.vromfs.bin',
    blkPath: string,
  ): { ok: true; blkPath: string; source: 'stock' | 'active' | 'ai'; text: string; isOriginalText: boolean } | { ok: false; error: string } {
    const stockPack = this.#getPack(packName);
    if (!stockPack) return { ok: false, error: packName === 'aces.vromfs.bin' ? 'ACES_PACK_NOT_FOUND' : 'CHAR_PACK_NOT_FOUND' };
    const normalized = blkPath.trim().replaceAll('\\', '/').replace(/^\/+/, '');
    if (packName === 'aces.vromfs.bin' && this.#aiResolver?.isOwnedPath(normalized)) {
      const raw = this.#aiResolver.readBaselineRawText(normalized);
      if (!raw) return { ok: false, error: 'BLK_NOT_FOUND' };
      return { ok: true, blkPath: normalized, source: 'ai', text: raw.text, isOriginalText: raw.isOriginalText };
    }
    const packs = [stockPack, this.#getActivePack(packName)].filter(
      (p, i, a): p is OpenedPack => p !== undefined && a.indexOf(p) === i,
    );
    for (const pack of packs) {
      const actual = pack.lowerToActual.get(normalized.toLowerCase());
      if (!actual) continue;
      try {
        const raw = getFile(pack.archive, actual);
        if (!isBinaryBlk(raw)) {
          return { ok: true, blkPath: actual, source: pack.source, text: Buffer.from(raw).toString('utf8'), isOriginalText: true };
        }
        const root = decodeBlk(raw, pack.shared);
        return { ok: true, blkPath: actual, source: pack.source, text: formatBlkText(root), isOriginalText: false };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
    return { ok: false, error: 'BLK_NOT_FOUND' };
  }

  /**
   * Read a vehicle's block from `char.vromfs.bin -> config/wpcost.blk` as Dagor BLK text.
   */
  readStockWpcostVehicleRawText(
    vehicleId: string,
  ): { ok: true; source: 'stock' | 'active' | 'ai'; text: string } | { ok: false; error: string } {
    if (this.#aiResolver?.isAiVehicle(vehicleId)) {
      const raw = this.#aiResolver.readBaselineWpcostText(vehicleId);
      return raw ? { ok: true, source: 'ai', text: raw.text } : { ok: false, error: 'VEHICLE_BLOCK_NOT_FOUND' };
    }
    const pack = this.#getPack('char.vromfs.bin');
    if (!pack) return { ok: false, error: 'CHAR_PACK_NOT_FOUND' };
    try {
      const originBlock = this.#readOriginWpcostBlock(vehicleId);
      if (originBlock) {
        return { ok: true, source: 'stock', text: formatBlkText(originBlock) };
      }
      const byName = this.#ensureWpcostIndex(pack);
      if (!byName) return { ok: false, error: 'WPCOST_NOT_FOUND' };
      const vehBlock = byName.get(vehicleId) ?? this.#wpcostByLowerName?.get(vehicleId.trim().toLowerCase());
      if (!vehBlock) return { ok: false, error: 'VEHICLE_BLOCK_NOT_FOUND' };
      const source = this.isModVehicle(vehicleId) === true ? 'active' : pack.source;
      return { ok: true, source, text: formatBlkText(vehBlock) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  // --------------------------------------------------------------------------
  // ECS template resolution: infantry unit BLK -> unit template -> gun template -> bullet BLK
  // --------------------------------------------------------------------------

  /** Read one templates/** file once and keep its decoded tree. */
  #readTemplateFile(filePath: string): BlkBlock | undefined {
    const key = filePath.toLowerCase();
    const cached = this.#templateTrees.get(key);
    if (cached !== undefined) return cached ?? undefined;
    const tree = this.readStockPackBlkTree('aces.vromfs.bin', key);
    this.#templateTrees.set(key, tree ?? null);
    return tree;
  }

  /** Candidate template files, most likely first, so a lookup normally reads one file. */
  #templateCandidates(): string[] {
    if (this.#templateCandidatePaths) return this.#templateCandidatePaths;
    const pack = this.#getPack('aces.vromfs.bin');
    if (!pack) {
      this.#templateCandidatePaths = [];
      return this.#templateCandidatePaths;
    }
    const ordered: string[] = [];
    const seen = new Set<string>();
    const push = (candidate: string): void => {
      const lower = candidate.toLowerCase();
      if (seen.has(lower) || !pack.lowerToActual.has(lower)) return;
      seen.add(lower);
      ordered.push(lower);
    };
    for (const file of INFANTRY_TEMPLATE_FILE_ORDER) push(file);
    for (const entry of pack.allPaths) {
      const lower = entry.toLowerCase();
      if (lower.startsWith('templates/inf/') && lower.endsWith('.blk')) push(lower);
    }
    push('templates/entities.blk');
    push('templates/lib_entities.blk');
    this.#templateCandidatePaths = ordered;
    return ordered;
  }

  /** The file that declares `templateName`, or `undefined` when no candidate file does. */
  findTemplateFile(templateName: string): string | undefined {
    const name = templateName.trim();
    if (!name) return undefined;
    const cached = this.#templateFiles.get(name);
    if (cached !== undefined) return cached ?? undefined;
    let found: string | undefined;
    for (const file of this.#templateCandidates()) {
      const tree = this.#readTemplateFile(file);
      if (tree && tree.blocks.some((block) => block.name === name)) {
        found = file;
        break;
      }
    }
    this.#templateFiles.set(name, found ?? null);
    return found;
  }

  findTemplateBlock(templateName: string): { readonly file: string; readonly block: BlkBlock } | undefined {
    const name = templateName.trim();
    if (!name) return undefined;
    const file = this.findTemplateFile(name);
    if (!file) return undefined;
    const tree = this.#readTemplateFile(file);
    const block = tree?.blocks.find((child) => child.name === name);
    return block ? { file, block } : undefined;
  }

  /**
   * Merge one template layer onto another the way `_use` composition does: a parameter of the same
   * name is replaced, a sub-block of the same name is replaced, and `_group` is transparent (its
   * parameters and blocks belong to the enclosing template).
   */
  #mergeTemplateLayer(target: BlkBlock, source: BlkBlock): void {
    if (source.params.length > 0) {
      const overrideNames = new Set(source.params.map((param) => param.name));
      target.params = target.params.filter((existing) => !overrideNames.has(existing.name));
      for (const param of source.params) {
        target.params.push({ name: param.name, value: param.value });
      }
    }
    for (const child of source.blocks) {
      if (child.name === '_group') {
        this.#mergeTemplateLayer(target, child);
        continue;
      }
      const copy: BlkBlock = { name: child.name, params: [...child.params], blocks: [...child.blocks] };
      const index = target.blocks.findIndex((existing) => existing.name === child.name);
      if (index >= 0) target.blocks[index] = copy;
      else target.blocks.push(copy);
    }
  }

  /** One template with its whole `_use` chain inlined (parents first, the child wins). */
  #effectiveTemplate(templateName: string, depth = 0, stack: readonly string[] = []): BlkBlock | undefined {
    const name = templateName.trim();
    if (!name || depth > MAX_TEMPLATE_USE_DEPTH) return undefined;
    const cached = this.#effectiveTemplates.get(name);
    if (cached !== undefined) {
      if (cached) {
        for (const missing of cached.unresolved) this.#unresolvedTemplates.add(missing);
        return cached.block;
      }
      this.#unresolvedTemplates.add(name);
      return undefined;
    }
    const found = this.findTemplateBlock(name);
    if (!found) {
      this.#unresolvedTemplates.add(name);
      this.#effectiveTemplates.set(name, null);
      return undefined;
    }
    // A circular `_use` chain is a broken template, not a resolvable one: stop instead of looping.
    if (stack.includes(name)) return undefined;
    const nextStack = [...stack, name];
    const out: BlkBlock = { name, params: [], blocks: [] };
    const localUnresolvedBefore = new Set(this.#unresolvedTemplates);
    const parents = [
      ...found.block.params
        .filter((param) => param.name === '_use' && param.value.type === 'string')
        .map((param) => String(param.value.value)),
      ...found.block.blocks
        .filter((block) => block.name === '_use')
        .flatMap((block) => block.params.filter((param) => param.value.type === 'string').map((param) => String(param.value.value))),
    ];
    for (const parent of parents) {
      if (!parent.trim()) continue;
      const effective = this.#effectiveTemplate(parent, depth + 1, nextStack);
      if (effective) this.#mergeTemplateLayer(out, effective);
    }
    this.#mergeTemplateLayer(out, found.block);
    const unresolved = [...this.#unresolvedTemplates].filter((u) => !localUnresolvedBefore.has(u));
    this.#effectiveTemplates.set(name, { block: out, unresolved });
    return out;
  }

  /**
   * List a template to its effective parameters (the `_use` chain merged in) for the panel.
   * `blkPath` is `<file>#<template>` so the UI can show where the template lives.
   */
  inspectTemplateBlock(templateFile: string, templateName: string): InspectedTemplateResult {
    this.#unresolvedTemplates.clear();
    const file = templateFile.trim().replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
    const name = templateName.trim();
    const pack = this.#getPack('aces.vromfs.bin');
    const base = {
      pack: 'aces.vromfs.bin' as const,
      blkPath: file + '#' + name,
      source: (pack?.source ?? 'stock') as 'stock' | 'active',
      templateName: name,
      templateFile: file,
      blockPaths: [] as readonly string[],
      params: [] as readonly InspectedBlkParam[],
      unresolvedTemplates: [] as readonly string[],
    };
    if (!this.isPackAvailable('aces.vromfs.bin')) return { ...base, ok: false, error: 'ACES_PACK_NOT_FOUND' };
    if (!this.findTemplateFile(name)) return { ...base, ok: false, error: 'TEMPLATE_NOT_FOUND' };
    const effective = this.#effectiveTemplate(name);
    if (!effective) return { ...base, ok: false, error: 'TEMPLATE_NOT_FOUND' };
    const flat = flattenBlkBlock(effective);
    return {
      ...base,
      ok: true,
      blockPaths: flat.blockPaths,
      params: flat.params,
      unresolvedTemplates: [...this.#unresolvedTemplates],
    };
  }

  /**
   * Follow one infantry unit to its gun and bullet with real stock data:
   * unit BLK `ecsTemplate` -> `squad_spawner+<id>_unit` -> unit template
   * `human_weap__weapTemplates.primary` -> gun template -> `gun__shells` -> bullet BLK.
   */
  resolveInfantryWeapon(unitId: string): InfantryWeaponResolution {
    if (this.#aiResolver?.isAiVehicle(unitId)) {
      // The AI version resolves against the untouched stock template chain (that is what its private
      // AI gun templates inherit), but reports its own unit BLK so the panel opens the AI unit file.
      const base = this.resolveInfantryWeapon(this.#aiResolver.baseVehicleId(unitId));
      if (!base.ok) return base;
      const aiUnitBlkPath = this.#aiResolver.unitBlkPath(unitId) ?? base.unitBlkPath;
      return {
        ...base,
        unitBlkPath: aiUnitBlkPath,
        ecsTemplate: 'squad_spawner+' + unitId.toLowerCase().replace(/[^a-z0-9_]/g, '_') + '_unit',
      };
    }
    const id = unitId.trim().toLowerCase();
    const unitBlkPath = 'gamedata/units/humans/' + id + '.blk';
    const base: InfantryWeaponResolution = {
      ok: false,
      unitBlkPath,
      ecsTemplate: '',
      ecsTemplateCount: 0,
      weaponSlots: {},
      shells: [],
      unresolvedTemplates: [],
    };
    this.#unresolvedTemplates.clear();
    const tree = this.#readOriginTreeForVehicle(id, unitBlkPath) ?? this.readStockAcesBlkTree(unitBlkPath);
    if (!tree) return { ...base, error: 'UNIT_BLK_NOT_FOUND' };
    const ecsParams = tree.params.filter((param) => param.name === 'ecsTemplate' && param.value.type === 'string');
    const ecsTemplate = ecsParams.length > 0 ? String(ecsParams[0]!.value.value) : '';
    const prefix = 'squad_spawner+';
    if (!ecsTemplate.startsWith(prefix)) {
      return { ...base, ecsTemplate, ecsTemplateCount: ecsParams.length, error: 'NO_SQUAD_TEMPLATE' };
    }
    const unitTemplate = ecsTemplate.slice(prefix.length).trim();
    const unitTemplateFile = this.findTemplateFile(unitTemplate);
    if (!unitTemplateFile) {
      return {
        ...base,
        ecsTemplate,
        ecsTemplateCount: ecsParams.length,
        unitTemplate,
        error: 'UNIT_TEMPLATE_NOT_FOUND',
        unresolvedTemplates: [unitTemplate],
      };
    }
    const unitEffective = this.#effectiveTemplate(unitTemplate);
    const weaponBlock = unitEffective?.blocks.find((block) => block.name === 'human_weap__weapTemplates:object');
    const weaponSlots: Record<string, string> = {};
    if (weaponBlock) {
      for (const param of weaponBlock.params) {
        if (param.value.type === 'string') weaponSlots[param.name] = String(param.value.value);
      }
    }
    const gunTemplate = (weaponSlots.primary ?? '').trim();
    if (!gunTemplate) {
      return {
        ...base,
        ecsTemplate,
        ecsTemplateCount: ecsParams.length,
        unitTemplate,
        unitTemplateFile,
        weaponSlots,
        error: 'NO_PRIMARY_GUN',
        unresolvedTemplates: [...this.#unresolvedTemplates],
      };
    }
    const gunTemplateFile = this.findTemplateFile(gunTemplate);
    if (!gunTemplateFile) {
      return {
        ...base,
        ecsTemplate,
        ecsTemplateCount: ecsParams.length,
        unitTemplate,
        unitTemplateFile,
        weaponSlots,
        gunTemplate,
        error: 'GUN_TEMPLATE_NOT_FOUND',
        unresolvedTemplates: [...new Set([...this.#unresolvedTemplates, gunTemplate])],
      };
    }
    // The info card addresses the gun through the name without its `_gun` suffix; only report it when
    // the stock pack really has such a template, so callers never invent one that does not exist.
    const gunBaseCandidate = gunTemplate.endsWith('_gun') ? gunTemplate.slice(0, -'_gun'.length) : '';
    const gunBaseTemplate = gunBaseCandidate && this.findTemplateFile(gunBaseCandidate)
      ? gunBaseCandidate
      : undefined;
    const gunEffective = this.#effectiveTemplate(gunTemplate);
    const shells: string[] = [];
    for (const block of gunEffective?.blocks ?? []) {
      if (block.name !== 'gun__shells:array') continue;
      for (const param of block.params) {
        if (param.name !== 'shells' || param.value.type !== 'string') continue;
        const shell = String(param.value.value).trim().replaceAll('\\', '/').replace(/^\/+/, '');
        if (shell) shells.push(shell);
      }
    }
    const bulletBlk = shells.find((shell) => this.hasAcesBlk(shell) === true);
    return {
      ok: true,
      unitBlkPath,
      ecsTemplate,
      ecsTemplateCount: ecsParams.length,
      unitTemplate,
      unitTemplateFile,
      weaponSlots,
      gunTemplate,
      gunTemplateFile,
      ...(gunBaseTemplate ? { gunBaseTemplate } : {}),
      shells,
      ...(bulletBlk ? { bulletBlk } : {}),
      unresolvedTemplates: [...this.#unresolvedTemplates],
    };
  }
}
