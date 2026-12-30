#!/usr/bin/env node
/**
 * Real-game check for editable player/AI versions.
 *
 * Run on a game copy that has been launched through the launcher at least once:
 *   node scripts/ai-version-check.mjs --game "<WTOffline game folder>"
 *
 * It sets up the mod server in a temporary mod folder (never touching the installed mod or the
 * game's active packs), edits a stock tank, a stock infantry unit and an enabled mod vehicle on
 * both the player and AI versions, and verifies from the generated patch tree that the two
 * versions stay independent.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const gameArgIdx = process.argv.indexOf('--game');
const gameFolder = path.resolve(gameArgIdx >= 0 && process.argv[gameArgIdx + 1] ? process.argv[gameArgIdx + 1] : 'D:/wt/WTOffline');
const indexMod = await import(pathToFileURL(path.join(rootDir, 'server/index.ts')).href);
const blkMod = await import(pathToFileURL(path.join(rootDir, 'server/lib/blk/index.ts')).href);
const { VehicleBlkInspector, flattenBlkBlock } = await import(pathToFileURL(path.join(rootDir, 'server/blk-inspector.ts')).href);
const { ModSourceReader } = await import(pathToFileURL(path.join(rootDir, 'server/mod-source.ts')).href);
const inspector = new VehicleBlkInspector(gameFolder);
const sourceReader = new ModSourceReader(gameFolder, rootDir);
if (!inspector.isPackAvailable('aces.vromfs.bin') || !inspector.isPackAvailable('char.vromfs.bin')) {
  throw new Error('game packs are unreadable: ' + gameFolder);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wto-ai-version-check-'));
const modDir = path.join(tmpRoot, 'mod');
fs.mkdirSync(path.join(modDir, 'client', 'packs'), { recursive: true });
const routes = new Map();
const hooks = {};
let stored;
const warnings = [];
const ctx = {
  modDir,
  gameFolder,
  dataFolder: path.join(tmpRoot, 'data'),
  port: 27015,
  logger: { info() {}, warn(m) { warnings.push(String(m)); }, error(m) { console.error('server error:', m); } },
  storage: { shared: () => ({ read: () => stored, write: (v) => { stored = JSON.parse(JSON.stringify(v)); } }) },
  hooks: {
    onDatasetsLoaded: (fn) => { hooks.datasets = fn; },
    onCataloguesReady: (fn) => { hooks.catalogues = fn; },
    onServerListening: () => {},
  },
  routes: { http: { register: (p, fn) => { routes.set(p, fn); } }, matching: { register: () => {} } },
};

const vehicle = (name, unitClass, country = 'country_unknown') => ({
  name, country, unitClass, rank: 5, economicRank: 8, economicRankArcade: 8, economicRankHistorical: 8,
  economicRankSimulation: 8, researchPoints: 100, silverLions: 1000, goldenEagles: 0, openCostGold: 0,
  inTechTree: true, premiumPack: false, gift: false, event: false,
});
const unitBlk = (id) => {
  const blks = inspector.findVehicleAcesBlks(id);
  return blks.find((b) => !b.toLowerCase().includes('/weapons/') && !b.toLowerCase().includes('/fm/')
    && !b.toLowerCase().includes('/sensors/') && !b.toLowerCase().includes('/weaponpresets/'));
};
const modIds = inspector.listModVehicleIds().filter((id) => !id.toLowerCase().endsWith('__wto_ai') && unitBlk(id));
// Prefer a vehicle whose unit BLK is present in an enabled source mod, so the player/AI baseline
// checks below can compare against real untouched source data rather than the patched active pack.
const modId = modIds.find((id) => {
  const unit = unitBlk(id);
  return unit && sourceReader.readOwnerUnitTree(unit) && sourceReader.readWpcostBlock(unit, id);
}) ?? modIds[0];
const stockVehicles = ['jp_type_10', 'us_m16a4_standard'].filter((id) => unitBlk(id));
assert.ok(stockVehicles.length > 0, 'expected stock test vehicles in the game packs');
const vehicles = [...stockVehicles.map((id) => vehicle(id, id === 'us_m16a4_standard' ? 'exp_human' : 'exp_tank'))];
if (modId) {
  const p = unitBlk(modId)?.toLowerCase() ?? '';
  vehicles.push(vehicle(modId, p.includes('/units/humans/') ? 'exp_human' : p.includes('/flightmodels/') ? 'exp_fighter' : p.includes('/ships/') ? 'exp_ship' : 'exp_tank'));
}
indexMod.default.setup(ctx);
// `show-all-vehicles` (and similar mods) can expose an already generated `__wto_ai` clone as a
// catalogue vehicle. Include those ids explicitly: the editor must still resolve them as editable
// AI versions instead of ordinary mod vehicles (the v1.9.0 VN20 regression).
const cloneCatalogueEntries = vehicles.map((entry) => ({ ...entry, name: entry.name + '__wto_ai', inTechTree: false }));
hooks.datasets({ vehicles: [...vehicles, ...cloneCatalogueEntries], battleEconomy: { vehicles: {} }, unitNames: {} });
hooks.catalogues({ repair: { vehicle: () => undefined }, battleMatchmaker: undefined });

const api = routes.get('/api/*');
const call = async (method, sub, body) => {
  const [subPath, qs] = sub.split('?');
  const query = Object.fromEntries(new URLSearchParams(qs || ''));
  const res = await api({
    method,
    path: '/mods/jiabailisan.vehicle-editor/api/' + subPath,
    query,
    headers: { host: '127.0.0.1:27015', origin: 'http://127.0.0.1:27015', 'content-type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: JSON.parse(res.body) };
};
const aiIdOf = (id) => id + '__wto_ai';
const acesDir = path.join(modDir, 'client', 'packs', 'aces.vromfs.bin');
const patchOf = (blkPath) => path.join(acesDir, blkPath + '.patch.jsonc');

// Every base vehicle gets an AI entry, and the edition filter separates both versions.
for (const vehicleEntry of vehicles) {
  const list = await call('GET', 'vehicles?edition=ai&q=' + encodeURIComponent(vehicleEntry.name));
  assert.ok(list.json.items.some((item) => item.id === aiIdOf(vehicleEntry.name)), 'AI entry missing for ' + vehicleEntry.name);
  const detail = await call('GET', 'vehicle?id=' + aiIdOf(vehicleEntry.name));
  assert.equal(detail.json.vehicle?.isAiVersion, true, 'AI catalogue id must resolve as an editable AI version: ' + vehicleEntry.name);
  const aces = await call('GET', 'blk/aces?id=' + aiIdOf(vehicleEntry.name));
  assert.equal(aces.json.ok, true, 'AI version BLK must be readable even when the clone id is in the catalogue: ' + vehicleEntry.name);
}
console.log('AI entries visible for: ' + vehicles.map((v) => v.name).join(', '));

// Edit stock tank AI and player versions with distinct values.
if (stockVehicles.includes('jp_type_10')) {
  const aiId = aiIdOf('jp_type_10');
  const unit = (await call('GET', 'vehicle?id=' + aiId)).json.vehicle.availableAcesBlks[0];
  assert.ok(unit.endsWith('jp_type_10__wto_ai.blk'));
  let res = await call('POST', 'vehicle', { id: aiId, overrides: { economicRankHistorical: 33 }, wpcostRawOps: [], acesPatches: [{ targetBlk: unit, ops: [{ path: [], name: 'mass', type: 'real', value: 44555 }] }] });
  assert.equal(res.status, 200, res.json.error || 'AI tank save');
  res = await call('POST', 'vehicle', { id: 'jp_type_10', overrides: { economicRankHistorical: 22 }, wpcostRawOps: [], acesPatches: [{ targetBlk: 'gamedata/units/tankmodels/jp_type_10.blk', ops: [{ path: [], name: 'mass', type: 'real', value: 12345 }] }] });
  assert.equal(res.status, 200, res.json.error || 'player tank save');
  const aiPatch = fs.readFileSync(patchOf(unit), 'utf8');
  const playerPatch = fs.readFileSync(patchOf('gamedata/units/tankmodels/jp_type_10.blk'), 'utf8');
  assert.ok(aiPatch.includes('44555') && !aiPatch.includes('12345'), 'AI patch must carry only the AI edit');
  assert.ok(playerPatch.includes('12345') && !playerPatch.includes('44555'), 'player patch must carry only the player edit');
  const wpPatch = fs.readFileSync(path.join(modDir, 'client/packs/char.vromfs.bin/config/wpcost.blk.patch.jsonc'), 'utf8');
  assert.ok(wpPatch.includes('"newName": "' + aiId + '"'), 'AI wpcost clone op missing');
  assert.ok(wpPatch.includes('"value": 33') && wpPatch.includes('"value": 22'), 'both BR values must be written');
  console.log('stock tank: player/AI unit and wpcost edits are separate');
}

// Stock infantry: the AI version can edit its own gun without generating the player's private templates.
if (stockVehicles.includes('us_m16a4_standard')) {
  const aiId = aiIdOf('us_m16a4_standard');
  const gun = await call('GET', 'blk/infantry-gun?id=' + aiId);
  assert.equal(gun.json.ok, true, gun.json.error || 'AI infantry gun resolution');
  const gParam = (gun.json.gun.params || []).find((p) => p.type === 'real');
  assert.ok(gParam, 'need a numeric infantry gun param');
  const res = await call('POST', 'vehicle', {
    id: aiId,
    overrides: {},
    wpcostRawOps: [],
    acesPatches: [],
    infantryGun: {
      unitTemplate: gun.json.resolution.unitTemplate,
      gunTemplate: gun.json.resolution.gunTemplate,
      gunOps: [{ path: [...(gParam.path || [])], name: gParam.name, type: 'real', value: Number(gParam.value) + 1 }],
    },
  });
  assert.equal(res.status, 200, res.json.error || 'AI infantry gun save');
  const weaponsPatch = fs.readFileSync(path.join(acesDir, 'templates/inf/weapons.blk.patch.jsonc'), 'utf8');
  assert.ok(weaponsPatch.includes('__ai_' + aiId + '_gun'), 'AI private gun template missing');
  assert.ok(!weaponsPatch.includes('__ve_us_m16a4_standard_gun'), 'AI edit must not create the player private gun');
  console.log('stock infantry: AI gun edit uses AI-private templates');
}

// Mod vehicle: its AI baseline must come from the untouched source mod (unit path + FM).
if (modId) {
  const aiId = aiIdOf(modId);
  const detail = await call('GET', 'vehicle?id=' + aiId);
  const unit = detail.json.vehicle.availableAcesBlks[0];
  assert.ok(unit, 'mod AI unit path');
  const res = await call('POST', 'vehicle', { id: aiId, overrides: { economicRankHistorical: 30 }, wpcostRawOps: [], acesPatches: [{ targetBlk: unit, ops: [{ path: [], name: 'viewDistKInSight', type: 'real', value: 1337 }] }] });
  assert.equal(res.status, 200, res.json.error || 'mod AI save');
  const baseline = path.join(acesDir, unit);
  assert.ok(fs.existsSync(baseline), 'mod AI baseline file must exist');
  const patch = fs.readFileSync(baseline + '.patch.jsonc', 'utf8');
  assert.ok(patch.includes('1337'), 'mod AI patch must carry AI edit');
  console.log('mod vehicle (' + modId + '): AI baseline and patch generated from source data');
}

// Player-facing mod vehicles must use the same untouched source baseline. Otherwise a restart
// (which rebuilds the materialized active pack with this editor's previous patches) makes the
// edited values look like the new "original" and the revert key can never restore them.
if (modId) {
  const unit = unitBlk(modId);
  assert.ok(unit, 'mod player unit path');
  const sourceUnit = sourceReader.readOwnerUnitTree(unit);
  assert.ok(sourceUnit, 'mod player unit must exist in an enabled source mod');
  const originParams = flattenBlkBlock(sourceUnit.tree).params;
  const expectedParams = JSON.parse(JSON.stringify(originParams));

  let res = await call('GET', 'blk/aces?id=' + modId + '&path=' + encodeURIComponent(unit));
  assert.equal(res.json.ok, true, res.json.error || 'mod player baseline read');
  assert.equal(res.json.source, 'stock', 'mod player baseline must come from the source mod, not the active pack');
  assert.deepEqual(res.json.params, expectedParams, 'mod player BLK baseline differs from untouched source mod data');

  res = await call('GET', 'blk/common?id=' + modId);
  assert.equal(res.json.ok, true, res.json.error || 'mod player common bundle read');
  const commonUnit = (res.json.files || []).find((file) => file.blkPath.toLowerCase() === unit.toLowerCase());
  assert.ok(commonUnit, 'mod player common bundle must include its unit BLK');
  assert.deepEqual(commonUnit.params, expectedParams, 'common/tuning baseline differs from untouched source mod data');
  assert.ok(!(res.json.files || []).some((file) => file.blkPath.toLowerCase().includes('/wto_private/')), 'common bundle must not present generated private weapon clones as originals');

  res = await call('GET', 'blk/aces-raw?id=' + modId + '&path=' + encodeURIComponent(unit));
  assert.equal(res.json.ok, true, res.json.error || 'mod player raw baseline read');
  assert.equal(res.json.source, 'stock', 'mod player raw text must come from the source mod');

  res = await call('GET', 'blk/wpcost?id=' + modId);
  assert.equal(res.json.ok, true, res.json.error || 'mod player wpcost baseline read');
  assert.equal(res.json.source, 'stock', 'mod player wpcost baseline must come from the source mod');
  const sourceWpcost = sourceReader.readWpcostBlock(unit, modId);
  assert.ok(sourceWpcost, 'mod player wpcost block must exist in an enabled source mod');
  assert.deepEqual(res.json.params, JSON.parse(JSON.stringify(flattenBlkBlock(sourceWpcost.tree).params)), 'mod player wpcost baseline differs from untouched source mod data');
  res = await call('GET', 'blk/wpcost-raw?id=' + modId);
  assert.equal(res.json.ok, true, res.json.error || 'mod player raw wpcost baseline read');
  assert.equal(res.json.source, 'stock', 'mod player raw wpcost baseline must come from the source mod');

  const detail = await call('GET', 'vehicle?id=' + modId);
  assert.equal(detail.json.vehicle.isModVehicle, true);
  assert.ok(!(detail.json.vehicle.availableAcesBlks || []).some((file) => file.toLowerCase().includes('/wto_private/')), 'mod vehicle BLK list must come from source references, not generated private weapon clones');
  for (const field of ['rank', 'economicRankHistorical', 'value']) {
    const sourceField = sourceWpcost.tree.params.find((p) => p.name === field);
    if (sourceField && (sourceField.value.type === 'int' || sourceField.value.type === 'real')) {
      assert.equal(detail.json.vehicle.base[field], sourceField.value.value, 'mod player base.' + field + ' must come from the source mod');
    }
  }

  const numeric = originParams.find((p) => p.pathStr === '' && !p.repeated && !p.name.startsWith('_') && (p.type === 'int' || p.type === 'real'));
  assert.ok(numeric, 'need a numeric root BLK field for the mod baseline save/reset check');
  res = await call('POST', 'vehicle', {
    id: modId,
    overrides: {},
    wpcostRawOps: [],
    acesPatches: [{ targetBlk: unit, ops: [{ path: numeric.path, name: numeric.name, type: numeric.type, value: Number(numeric.value) + 1 }] }],
  });
  assert.equal(res.status, 200, res.json.error || 'mod player save');
  res = await call('GET', 'blk/aces?id=' + modId + '&path=' + encodeURIComponent(unit));
  assert.deepEqual(res.json.params, expectedParams, 'saving a mod player edit must not move the original baseline');
  res = await call('POST', 'vehicle/reset', { id: modId });
  assert.equal(res.status, 200, res.json.error || 'mod player reset');
  res = await call('GET', 'blk/aces?id=' + modId + '&path=' + encodeURIComponent(unit));
  assert.deepEqual(res.json.params, expectedParams, 'resetting a mod player edit must keep the source-mod baseline');
  console.log('mod vehicle (' + modId + '): player baseline comes from untouched source data across save/reset');
}

// AI isolation off removes AI artifacts; switching it back on regenerates them from the stored AI record.
const off = await call('POST', 'settings', { excludeModifiedFromAi: false });
assert.equal(off.status, 200);
assert.equal(off.json.patchStats.aiClones, 0, 'no AI clone while isolation is off');
const offFiles = fs.existsSync(path.join(acesDir, 'gamedata/units/tankmodels/jp_type_10__wto_ai.blk'));
assert.equal(offFiles, false, 'AI baseline must be removed while isolation is off');
const on = await call('POST', 'settings', { excludeModifiedFromAi: true });
assert.equal(on.status, 200);
assert.ok(on.json.patchStats.aiClones >= 1, 'AI clones regenerated when isolation is on');
console.log('AI isolation toggle: off removes AI artifacts, on regenerates them');

if (warnings.length > 0) console.log('server warnings:', warnings.slice(0, 5));
console.log('PASS: editable AI versions work on this game copy');
fs.rmSync(tmpRoot, { recursive: true, force: true });
