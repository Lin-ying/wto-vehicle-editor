#!/usr/bin/env node
/**
 * Pre-launch cleanup for source-mod vehicle overrides.
 *
 * The launcher rebuilds the game copy before the server-side editor is started. If a vehicle
 * source mod has been disabled while the editor still has generated patches for its vehicles,
 * the launcher can fail on a missing target before the editor has any chance to clean those
 * patches. This tool closes that gap: it reads the launcher's current enabled-mod list, keeps
 * the saved overrides untouched, and resyncs the generated patch tree without the dormant
 * vehicles. Re-enable the source mod later: the next successful launch regenerates the saved
 * overrides' patches, and one further restart applies them in game like any other client patch.
 *
 * Run with Node.js 24+ (the Windows wrapper uses the launcher's own Electron/Node runtime):
 *   node scripts/preflight-mod-vehicles.mjs
 *   node scripts/preflight-mod-vehicles.mjs --dry-run
 *   node scripts/preflight-mod-vehicles.mjs --force
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const codeRoot = path.resolve(scriptDir, '..');

function usage() {
  return [
    'Usage: preflight-mod-vehicles.mjs [options]',
    '  --mod-dir <dir>       Generated-pack directory (default: this mod)',
    '  --user-data <dir>     Launcher user-data directory (default: %APPDATA%\\WTOffline Launcher)',
    '  --game <dir>          Game folder (default: active copy from the launcher)',
    '  --data <dir>          Launcher data folder (default: active copy from the launcher)',
    '  --mods-folder <dir>   Launcher mods folder (default: settings.json modsFolder)',
    '  --store <file>        Editor store (default: <data>/mods-data/jiabailisan.vehicle-editor.json)',
    '  --mods-config <file>  Launcher mods config (default: <data>/mods-config.json)',
    '  --dry-run             Report dormant vehicles without changing any files',
    '  --force               Resync even when no dormant vehicle is found',
    '  --no-running-check    Do not refuse when aces.exe is running (tests only)',
  ].join('\n');
}

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new Error(`Unexpected argument: ${token}`);
    const eq = token.indexOf('=');
    if (eq >= 0) {
      result[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      result[key] = next;
      i += 1;
    } else {
      result[key] = true;
    }
  }
  return result;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function parseManifestId(manifestPath) {
  try {
    const text = fs.readFileSync(manifestPath, 'utf8');
    const match = text.match(/(?:^|\r?\n)\s*"id"\s*:\s*"([^"]+)"/);
    return match?.[1]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function isDirectory(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function findLauncherCopy(userDataDir) {
  let copies;
  try {
    copies = readJson(path.join(userDataDir, 'copies.json'));
  } catch {
    return undefined;
  }
  let last;
  try {
    last = readJson(path.join(userDataDir, 'last-recorded-game.json'));
  } catch {
    last = undefined;
  }
  const list = Array.isArray(copies?.copies) ? copies.copies : [];
  const current = Array.isArray(copies?.current) ? copies.current[0] : copies?.current;
  return list.find((entry) => entry?.id === last?.copyId)
    ?? list.find((entry) => entry?.id === current)
    ?? list[0];
}

/** Find every unit BLK in an aces overlay for the requested vehicle ids. */
function collectUnitIds(packRoot, wantedIds) {
  const found = new Set();
  if (!isDirectory(packRoot)) return found;
  const stack = [{ dir: packRoot, rel: '' }];
  while (stack.length > 0) {
    const { dir, rel } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push({ dir: child, rel: childRel });
        continue;
      }
      if (!entry.isFile()) continue;
      const low = childRel.toLowerCase();
      if (!low.endsWith('.blk')) continue;
      if (!low.startsWith('gamedata/units/') && !low.startsWith('gamedata/flightmodels/')) continue;
      if (low.startsWith('gamedata/flightmodels/fm/') || low.includes('/weapons/')
        || low.includes('/sensors/') || low.includes('/weaponpresets/')) continue;
      const id = entry.name.slice(0, -'.blk'.length).toLowerCase();
      if (wantedIds.has(id)) found.add(id);
    }
  }
  return found;
}

/**
 * Which of the requested non-stock vehicle ids are supplied by a currently enabled mod?
 * The launcher's mods-config enabled flags are authoritative; junctions under content/pkg_user
 * can be stale after a failed build and are deliberately not used here.
 */
function collectSourceProviders(modsFolder, wantedIds, enabledModIds, ownModId) {
  const providersByVehicle = new Map();
  const enabledProviders = new Set();
  if (!isDirectory(modsFolder)) return { providersByVehicle, enabledProviders };
  for (const entry of fs.readdirSync(modsFolder, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const modDir = path.join(modsFolder, entry.name);
    const manifestPath = path.join(modDir, 'mod.jsonc');
    if (!fs.existsSync(manifestPath)) continue;
    const modId = parseManifestId(manifestPath);
    if (!modId || modId === ownModId) continue;
    const packRoot = path.join(modDir, 'client', 'packs', 'aces.vromfs.bin');
    if (!isDirectory(packRoot)) continue;
    const found = collectUnitIds(packRoot, wantedIds);
    if (found.size === 0) continue;
    const enabled = enabledModIds.has(modId);
    for (const id of found) {
      const owners = providersByVehicle.get(id) ?? new Set();
      owners.add(modId);
      providersByVehicle.set(id, owners);
      if (enabled) enabledProviders.add(id);
    }
  }
  return { providersByVehicle, enabledProviders };
}

function hashFile(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findLingeringReferences(rootDir, ids) {
  const alternatives = [...ids]
    .map((id) => id.toLowerCase())
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp);
  if (alternatives.length === 0) return [];
  const idPattern = new RegExp(`(?<![a-z0-9_-])(?:${alternatives.join('|')})(?![a-z0-9_-])`, 'i');
  const hits = [];
  const textExt = new Set(['.jsonc', '.json', '.csv', '.blk', '.txt', '.patch']);
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (idPattern.test(rel)) {
        hits.push(`path:${rel}`);
        continue;
      }
      if (!textExt.has(path.extname(entry.name).toLowerCase())) continue;
      let text;
      try {
        text = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      if (idPattern.test(text)) hits.push(`text:${rel}`);
    }
  }
  return hits;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  const dryRun = args['dry-run'] === true;
  const force = args.force === true;
  const noRunningCheck = args['no-running-check'] === true;
  const modDir = path.resolve(args['mod-dir'] ?? codeRoot);
  const userDataDir = args['user-data']
    ? path.resolve(args['user-data'])
    : process.env.APPDATA
      ? path.join(process.env.APPDATA, 'WTOffline Launcher')
      : undefined;
  if (!modDir || !isDirectory(modDir)) throw new Error(`Mod directory not found: ${modDir}`);

  const settings = userDataDir && fs.existsSync(path.join(userDataDir, 'settings.json'))
    ? readJson(path.join(userDataDir, 'settings.json'))
    : {};
  const launcherCopy = userDataDir ? findLauncherCopy(userDataDir) : undefined;
  const gameFolderValue = args.game ?? process.env.WTO_GAME ?? launcherCopy?.copyPath;
  const dataFolderValue = args.data ?? process.env.WTO_DATA ?? launcherCopy?.dataPath;
  const modsFolderValue = args['mods-folder'] ?? process.env.WTO_MODS_FOLDER ?? settings.modsFolder;
  if (!gameFolderValue) throw new Error('Game folder was not found. Pass --game or use the Windows preflight launcher entry.');
  if (!dataFolderValue) throw new Error('Launcher data folder was not found. Pass --data or use the Windows preflight launcher entry.');
  if (!modsFolderValue) throw new Error('Launcher mods folder was not found. Pass --mods-folder or use the Windows preflight launcher entry.');
  const gameFolder = path.resolve(gameFolderValue);
  const dataFolder = path.resolve(dataFolderValue);
  const modsFolder = path.resolve(modsFolderValue);
  const storePath = path.resolve(args.store
    ?? path.join(dataFolder, 'mods-data', 'jiabailisan.vehicle-editor.json'));
  const configPath = path.resolve(args['mods-config'] ?? path.join(dataFolder, 'mods-config.json'));

  for (const [label, value] of [
    ['Mods config', configPath],
    ['Editor store', storePath],
    ['Stock char pack', path.join(gameFolder, 'wtoffline', 'stock', 'char.vromfs.bin')],
    ['Stock aces pack', path.join(gameFolder, 'wtoffline', 'stock', 'aces.vromfs.bin')],
  ]) {
    if (!fs.existsSync(value)) throw new Error(`${label} not found: ${value}`);
  }
  if (!isDirectory(modsFolder)) throw new Error(`Launcher mods folder not found: ${modsFolder}`);

  if (process.platform === 'win32' && !noRunningCheck) {
    const probe = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq aces.exe', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (probe.error || probe.status !== 0) {
      throw new Error(`Could not check whether aces.exe is running: ${probe.error?.message ?? `tasklist exited with ${probe.status}`}`);
    }
    if ((probe.stdout ?? '').toLowerCase().includes('aces.exe')) {
      throw new Error('aces.exe is running. Exit the game before running the preflight cleanup.');
    }
  }

  const launcherConfig = readJson(configPath);
  const enabledModIds = new Set(
    Object.entries(launcherConfig?.enabled ?? {})
      .filter(([, enabled]) => enabled === true)
      .map(([id]) => id),
  );
  const storeHashBefore = hashFile(storePath);
  const store = readJson(storePath);
  const sourceModId = parseManifestId(path.join(codeRoot, 'mod.jsonc'));
  const { VehicleBlkInspector } = await import(pathToFileURL(path.join(codeRoot, 'server/blk-inspector.ts')).href);
  const { aiBaseId, isAiCloneId } = await import(pathToFileURL(path.join(codeRoot, 'server/index.ts')).href);
  const inspector = new VehicleBlkInspector(gameFolder);

  const baseIds = new Set();
  const vehicleKeys = Object.keys(store.vehicles ?? {});
  for (const id of vehicleKeys) baseIds.add(isAiCloneId(id) ? aiBaseId(id) : id);
  const isStockById = new Map();
  for (const baseId of baseIds) {
    const state = inspector.isModVehicle(baseId);
    if (state === undefined) {
      throw new Error(`Could not determine whether "${baseId}" is stock: stock char pack is unreadable.`);
    }
    isStockById.set(baseId, state === false);
  }

  const nonStockIds = new Set(
    [...baseIds].filter((id) => isStockById.get(id) === false).map((id) => id.toLowerCase()),
  );
  const { providersByVehicle, enabledProviders } = collectSourceProviders(
    modsFolder,
    nonStockIds,
    enabledModIds,
    sourceModId,
  );
  const dormantBases = new Set(
    [...isStockById.entries()]
      .filter(([baseId, stock]) => !stock && !enabledProviders.has(baseId.toLowerCase()))
      .map(([baseId]) => baseId),
  );
  const dormantKeys = vehicleKeys.filter((id) => dormantBases.has(isAiCloneId(id) ? aiBaseId(id) : id));

  console.log(`Preflight game folder: ${gameFolder}`);
  console.log(`Preflight data folder: ${dataFolder}`);
  console.log(`Preflight mods folder: ${modsFolder}`);
  console.log(`Enabled launcher mods: ${enabledModIds.size}`);
  console.log(`Editor vehicle records: ${vehicleKeys.length}`);
  if (dormantBases.size === 0) {
    console.log('Dormant source-mod vehicle overrides: none');
  } else {
    console.log(`Dormant source-mod vehicle overrides: ${dormantBases.size}`);
    for (const baseId of [...dormantBases].sort((a, b) => a.localeCompare(b))) {
      const owners = providersByVehicle.get(baseId.toLowerCase());
      const ownerText = owners ? [...owners].sort().join(', ') : 'no enabled source mod (removed or unknown)';
      console.log(`  - ${baseId} [source: ${ownerText}]`);
    }
    console.log('Dormant records stay saved in the editor store; they are skipped only while the source mod is disabled.');
  }
  if (dryRun) {
    console.log('Dry run: no files were changed.');
    return;
  }
  if (dormantKeys.length === 0 && !force) {
    console.log('Nothing to clean; no patch regeneration was needed.');
    return;
  }
  if (dormantBases.size > 0 && !force) {
    const needles = new Set([...dormantBases].flatMap((id) => [id, `${id}__wto_ai`]));
    const lingeringBefore = findLingeringReferences(path.join(modDir, 'client', 'packs'), needles);
    if (lingeringBefore.length === 0) {
      console.log('No stale patch artifacts for dormant vehicles; nothing to clean.');
      return;
    }
  }

  const cataloguePath = path.join(dataFolder, 'cache', 'datasets', 'vehicle-catalogue.json');
  if (!fs.existsSync(cataloguePath)) throw new Error(`Vehicle catalogue dataset not found: ${cataloguePath}`);
  const catalogue = readJson(cataloguePath)?.data;
  if (!Array.isArray(catalogue) || catalogue.length === 0) throw new Error(`Vehicle catalogue dataset is empty: ${cataloguePath}`);

  const prunedStore = JSON.parse(JSON.stringify(store));
  for (const id of dormantKeys) delete prunedStore.vehicles[id];
  for (const profile of Object.values(prunedStore.profiles ?? {})) {
    if (!profile || typeof profile !== 'object' || !profile.vehicles) continue;
    for (const id of dormantKeys) delete profile.vehicles[id];
  }

  const { default: serverModule } = await import(pathToFileURL(path.join(codeRoot, 'server/index.ts')).href);
  const routes = new Map();
  const hooks = {};
  const warnings = [];
  const errors = [];
  let unexpectedStoreWrites = 0;
  const ctx = {
    modDir,
    gameFolder,
    dataFolder,
    port: 27015,
    logger: {
      info() {},
      warn(message) { warnings.push(String(message)); },
      error(message) { errors.push(String(message)); },
    },
    storage: {
      shared: () => ({
        read: () => prunedStore,
        write: () => { unexpectedStoreWrites += 1; },
      }),
    },
    hooks: {
      onDatasetsLoaded: (fn) => { hooks.datasets = fn; },
      onCataloguesReady: (fn) => { hooks.catalogues = fn; },
      onServerListening: () => {},
    },
    routes: {
      http: { register: (route, fn) => { routes.set(route, fn); } },
      matching: { register: () => {} },
    },
  };
  console.log(`Regenerating generated patches in ${modDir} without ${dormantKeys.length} dormant record(s)...`);
  serverModule.setup(ctx);
  if (typeof hooks.datasets !== 'function') throw new Error('Mod setup did not register onDatasetsLoaded.');
  if (typeof hooks.catalogues !== 'function') throw new Error('Mod setup did not register onCataloguesReady.');
  hooks.datasets({ vehicles: catalogue, battleEconomy: { vehicles: {} }, unitNames: {} });
  hooks.catalogues({ repair: { vehicle: () => undefined }, battleMatchmaker: undefined });
  if (unexpectedStoreWrites > 0) throw new Error('Preflight unexpectedly attempted to write the editor store.');
  if (errors.length > 0) throw new Error(`Mod setup reported errors:\n${errors.join('\n')}`);

  const lingering = findLingeringReferences(
    path.join(modDir, 'client', 'packs'),
    new Set([...dormantBases].flatMap((id) => [id, `${id}__wto_ai`])),
  );
  if (lingering.length > 0) {
    throw new Error(`Generated patches still reference dormant vehicles:\n${lingering.slice(0, 20).join('\n')}`);
  }
  if (hashFile(storePath) !== storeHashBefore) {
    throw new Error('Preflight changed the editor store; refusing to continue. Restore the store from backup before launching.');
  }
  for (const message of warnings) console.warn(`[warn] ${message}`);
  console.log(`Preflight synced successfully. Patch references to ${dormantBases.size} dormant vehicle(s) were removed; the store was not modified.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
