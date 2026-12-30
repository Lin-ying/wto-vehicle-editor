#!/usr/bin/env node
/**
 * Real-game check for editing vehicles introduced by other enabled mods.
 *
 * Run against a launched WTOffline copy whose materialized packs contain at least one mod vehicle:
 *   node scripts/mod-vehicle-check.mjs --game "D:/wt/WTOffline"
 *
 * This script never writes to the game folder. It writes one throwaway patch tree under the OS temp
 * folder, verifies the generated wpcost/aces ops and the AI clone built from the source mod's
 * untouched pack, and deletes it afterwards.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const gameArg = process.argv.indexOf('--game')
const gameDir = gameArg >= 0 ? process.argv[gameArg + 1] : process.env.WTO_GAME
if (!gameDir) {
  console.error('Usage: node scripts/mod-vehicle-check.mjs --game <WTOffline game folder>')
  process.exit(2)
}
if (!fs.existsSync(path.join(gameDir, 'wtoffline', 'stock', 'char.vromfs.bin'))) {
  console.error(`No stock char.vromfs.bin under ${gameDir}/wtoffline/stock`)
  process.exit(2)
}

const inspMod = await import(pathToFileURL(path.join(rootDir, 'server/blk-inspector.ts')).href)
const indexMod = await import(pathToFileURL(path.join(rootDir, 'server/index.ts')).href)
const blkMod = await import(pathToFileURL(path.join(rootDir, 'server/lib/blk/index.ts')).href)
const sourceMod = await import(pathToFileURL(path.join(rootDir, 'server/mod-source.ts')).href)
const inspector = new inspMod.VehicleBlkInspector(gameDir)

const modIds = inspector.listModVehicleIds()
assert.ok(modIds.length > 0, 'the materialized char pack has no mod-only vehicles; enable a vehicle mod and launch once first')
// The editor itself (and some other mods) can add generated `__wto_ai` clones. Prefer real
// source-mod vehicles for this check; the clones are covered by their own test case.
const sourceModIds = modIds.filter((id) => !id.toLowerCase().endsWith('__wto_ai'))
assert.ok(sourceModIds.length > 0, 'only generated __wto_ai clones were found; enable a source vehicle mod (for example wto-ztz99b) and launch once')

let candidate
for (const id of sourceModIds) {
  assert.equal(inspector.isModVehicle(id), true, `${id} should be reported as a mod vehicle`)
  if (inspector.hasWpcostBlock(id) !== true) continue
  const wp = inspector.inspectWpcostVehicle(id)
  if (!wp.ok || wp.source !== 'active') continue
  const blks = inspector.findVehicleAcesBlks(id)
  if (blks.length === 0) continue
  const primary = blks.find((p) => p.toLowerCase().startsWith('gamedata/units/') || p.toLowerCase().startsWith('gamedata/flightmodels/') || p.toLowerCase().startsWith('gamedata/flightmodels/fm/')) ?? blks[0]
  // This check verifies the byte-exact unit/FM clone. Infantry additionally generates an ECS template
  // patch, which is covered by the editor's self-check; keep this check focused on the source-pack path.
  if (primary.toLowerCase().startsWith('gamedata/units/humans/')) continue
  const aces = inspector.inspectAcesBlk(primary)
  if (!aces.ok || aces.source !== 'active') continue
  const op = aces.params.find((p) => p.type === 'real' && p.pathStr === '' && !p.name.startsWith('_'))
    ?? aces.params.find((p) => (p.type === 'real' || p.type === 'int') && p.pathStr === '' && !p.name.startsWith('_'))
  if (!op) continue
  candidate = { id, wp, blks, primary, aces, op }
  break
}
assert.ok(candidate, 'no mod vehicle with a readable wpcost block and active-only unit BLK was found')

const baseSummary = inspector.readStockWpcostSummary(candidate.id, new Set(['rank', 'economicRankHistorical', 'value'])) ?? {}
const wpcostEdit = {}
if (baseSummary.economicRankHistorical !== undefined) wpcostEdit.economicRankHistorical = baseSummary.economicRankHistorical
if (baseSummary.rank !== undefined) wpcostEdit.rank = baseSummary.rank
if (baseSummary.value !== undefined) wpcostEdit.value = baseSummary.value
assert.ok(Object.keys(wpcostEdit).length > 0, 'mod vehicle wpcost summary was empty')
const testValue = candidate.op.type === 'int' ? 1234 : 1234.5
const unitNames = indexMod.loadLocalizationFromLang(gameDir, { includeActiveUnitNames: true })

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wto-ve-modcheck-'))
try {
  const store = {
    version: 1,
    activeProfile: 'default',
    profiles: {},
    settings: { privateWeapons: true, excludeModifiedFromAi: true },
    vehicles: {
      [candidate.id]: {
        wpcost: wpcostEdit,
        wpcostRaw: [],
        aces: [{ targetBlk: candidate.primary, ops: [{ path: [], name: candidate.op.name, type: candidate.op.type, value: testValue }] }],
      },
    },
    globals: {},
    baselines: {},
  }
  const stats = indexMod.syncClientBlkPatches(tempRoot, store, new Set([candidate.id]), inspector, unitNames.weapons, unitNames)
  assert.ok(stats.wpcostOps > 0, 'mod vehicle wpcost edits produced no patch ops')
  assert.ok(stats.acesFiles > 0, 'mod vehicle aces edits produced no patch file')
  assert.equal(stats.aiClones ?? 0, 1, 'a modified mod vehicle must get its AI clone')
  assert.ok(stats.skipped !== true, 'patch sync was unexpectedly skipped')

  const wpPatch = path.join(tempRoot, 'client/packs/char.vromfs.bin/config/wpcost.blk.patch.jsonc')
  assert.ok(fs.existsSync(wpPatch), 'wpcost patch JSON was not written')
  const wpOps = JSON.parse(fs.readFileSync(wpPatch, 'utf8')).ops
  assert.ok(wpOps.some((op) => op.op === 'setParam' && op.path?.[0] === candidate.id), 'wpcost patch does not target the mod vehicle')
  const aiId = `${candidate.id}__wto_ai`
  const wpcostCloneIndex = wpOps.findIndex((op) => op.op === 'cloneBlock' && op.newName === aiId)
  const wpcostEditIndex = wpOps.findIndex((op) => op.op === 'setParam' && op.path?.[0] === candidate.id)
  assert.ok(wpcostCloneIndex >= 0, 'mod vehicle AI clone wpcost cloneBlock op is missing')
  assert.deepEqual(wpOps[wpcostCloneIndex].from, [candidate.id], 'wpcost clone must read the untouched pre-patch block')
  assert.equal(wpOps[wpcostCloneIndex].replaceExisting, true)
  assert.ok(wpcostCloneIndex < wpcostEditIndex, 'AI wpcost clone must be created before player edits')

  const acesPatch = path.join(tempRoot, 'client/packs/aces.vromfs.bin', ...candidate.primary.split('/')) + '.patch.jsonc'
  assert.ok(fs.existsSync(acesPatch), 'aces patch JSON was not written for the mod vehicle unit BLK')
  const acesOps = JSON.parse(fs.readFileSync(acesPatch, 'utf8')).ops
  assert.ok(acesOps.some((op) => op.op === 'setParam' && op.name === candidate.op.name), 'aces patch does not contain the expected op')
  const acesRoot = path.join(tempRoot, 'client/packs/aces.vromfs.bin')
  const cloneRel = path.posix.join(path.posix.dirname(candidate.primary), `${aiId}.blk`)
  const clonePath = path.join(acesRoot, ...cloneRel.split('/'))
  assert.ok(fs.existsSync(clonePath), 'mod vehicle AI clone unit BLK was not written')

  const sourceReader = new sourceMod.ModSourceReader(gameDir, tempRoot)
  const original = sourceReader.readOwnerUnitTree(candidate.primary)
  assert.ok(original, 'enabled source mod pack for the vehicle unit BLK was not found')
  const expectedUnit = blkMod.cloneBlock(original.tree)
  const isAircraft = candidate.primary.toLowerCase().startsWith('gamedata/flightmodels/')
  if (isAircraft) {
    blkMod.setParam(expectedUnit, 'fmFile', { type: 'string', value: `fm/${aiId}.blk` })
  }
  assert.deepEqual(
    fs.readFileSync(clonePath),
    Buffer.from(blkMod.encodeBlk(expectedUnit)),
    'AI clone unit must exactly match the untouched source unit BLK',
  )
  if (isAircraft) {
    const fmParam = original.tree.params.find((p) => p.name.toLowerCase() === 'fmfile' && p.value.type === 'string')
    assert.ok(fmParam && typeof fmParam.value.value === 'string', 'source aircraft unit has no fmFile')
    const fmRel = fmParam.value.value.replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase()
    const fmBlk = fmRel.startsWith('gamedata/') ? fmRel : `gamedata/flightmodels/${fmRel}`
    const sourceFm = sourceReader.readTreeForUnit(candidate.primary, fmBlk, () => undefined)
    assert.ok(sourceFm, 'untouched source FM BLK was not found')
    assert.deepEqual(
      fs.readFileSync(path.join(acesRoot, 'gamedata/flightmodels/fm', `${aiId}.blk`)),
      Buffer.from(blkMod.encodeBlk(sourceFm.tree)),
      'AI clone FM must exactly match the untouched source FM BLK',
    )
  }

  const unittagsPath = path.join(tempRoot, 'client/packs/char.vromfs.bin/config/unittags.blk.patch.jsonc')
  const unittagsOps = JSON.parse(fs.readFileSync(unittagsPath, 'utf8')).ops
  assert.ok(unittagsOps.some((op) => op.op === 'cloneBlock' && op.newName === aiId), 'AI clone unittags cloneBlock op is missing')
  assert.equal(fs.existsSync(path.join(tempRoot, 'client/packs/char.vromfs.bin/config/shop.blk.patch.jsonc')), false, 'AI clone must not enter the shop')

  const csvPath = path.join(tempRoot, 'client/packs/lang.vromfs.bin/lang/units.csv.patch.csv')
  assert.ok(fs.existsSync(csvPath), 'AI clone localization patch was not written')
  const csv = fs.readFileSync(csvPath, 'utf8')
  const cloneShopLine = csv.split(/\r?\n/).find((line) => line.startsWith(`"${aiId}_shop";`))
  assert.ok(cloneShopLine, 'AI clone must get its own localized name')
  const originalName = unitNames.units.get(candidate.id)
  if (originalName?.shopEn) assert.ok(cloneShopLine.includes(originalName.shopEn), 'AI clone must keep the original display name')

  const pool = { tanks: [], aircrafts: [], ships: [] }
  const bucket = isAircraft ? pool.aircrafts : candidate.primary.toLowerCase().includes('units/ships/') ? pool.ships : pool.tanks
  bucket.push({ name: candidate.id, country: 'country_china', weight: 1 })
  const redirected = indexMod.redirectCustomBotsToStockAiClones(pool, new Set([candidate.id]))
  assert.equal(redirected.redirectedCount, 1, 'AI bot pool entry for the mod vehicle was not redirected')
  const redirectedBucket = isAircraft
    ? redirected.pool.aircrafts
    : candidate.primary.toLowerCase().includes('units/ships/')
      ? redirected.pool.ships
      : redirected.pool.tanks
  assert.equal(redirectedBucket[0].name, aiId, 'AI bot pool must point at the mod vehicle clone')

  const stockId = 'cn_ztz_99a'
  assert.equal(inspector.isModVehicle(stockId), false, 'stock vehicle was misclassified as a mod vehicle')
  const stockBlks = inspector.findVehicleAcesBlks(stockId)
  assert.ok(stockBlks.length > 0, 'stock vehicle lookup broke')
  assert.ok(stockBlks.every((b) => inspector.inspectAcesBlk(b).source !== undefined), 'stock vehicle inspection broke')

  console.log(`PASS: mod vehicles visible=${modIds.length}, tested=${candidate.id}`)
  console.log(`      unit BLK=${candidate.primary} (source=${candidate.aces.source}), op=${candidate.op.name}`)
  console.log(`      patch result: ${stats.wpcostOps} wpcost ops, ${stats.acesFiles} aces file, ${stats.aiClones ?? 0} AI clone`)
  console.log(`      AI clone=${aiId}; source BLK=${candidate.primary}`)
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
