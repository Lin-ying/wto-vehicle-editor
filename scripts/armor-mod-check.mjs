#!/usr/bin/env node
/**
 * Real-game check for mod-vehicle 3D models in the bundled armor editor.
 *
 * Run against a launched WTOffline copy whose content/pkg_user contains at least one vehicle mod:
 *   node scripts/armor-mod-check.mjs --game "D:/wt/WTOffline"
 *
 * The script starts the armor editor on a temporary local port, verifies that a model whose GRP
 * belongs to a mod returns 200 from /api/mesh, checks a stock model too, and shuts it down again.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const argValue = (name) => {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}
const gameDir = path.resolve(argValue('--game') ?? process.env.WTO_GAME ?? '')
if (!argValue('--game') && !process.env.WTO_GAME) {
  console.error('Usage: node scripts/armor-mod-check.mjs --game <WTOffline game folder> [--exe <armor editor>] [--port <port>]')
  process.exit(2)
}
assert.ok(fs.existsSync(path.join(gameDir, 'content', 'pkg_user')), `No content/pkg_user under ${gameDir}; launch the game once through the launcher first`)

const exeName = process.platform === 'win32' ? 'wto-armor-editor.exe' : 'wto-armor-editor'
const exePath = path.resolve(argValue('--exe') ?? path.join(rootDir, 'tools', exeName))
assert.ok(fs.existsSync(exePath), `Armor editor binary not found: ${exePath}`)
const port = Number(argValue('--port') ?? 27189)
assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, 'invalid --port')

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const base = `http://127.0.0.1:${port}`

function collectModGrpNames() {
  const names = new Set()
  const walk = (dir) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.toLowerCase().endsWith('.grp')) names.add(entry.name.slice(0, -4).toLowerCase())
    }
  }
  const pkgUser = path.join(gameDir, 'content', 'pkg_user')
  for (const entry of fs.readdirSync(pkgUser, { withFileTypes: true })) {
    // The launcher mounts each addon as a junction (content/pkg_user/<mod> -> client/addon).
    if (entry.isDirectory() || entry.isSymbolicLink()) walk(path.join(pkgUser, entry.name, 'res'))
  }
  return names
}

const { VehicleBlkInspector } = await import(pathToFileURL(path.join(rootDir, 'server/blk-inspector.ts')).href)
const inspector = new VehicleBlkInspector(gameDir)
const modGrpNames = collectModGrpNames()
assert.ok(modGrpNames.size > 0, 'no mod .grp resources found under content/pkg_user/*/res; enable a vehicle mod and launch once first')

const unitBlkOf = (vehicleId) => {
  const blks = inspector.findVehicleAcesBlks(vehicleId)
  return blks.find((p) => {
    const lower = p.toLowerCase()
    return !lower.includes('/weapons/') && !lower.includes('/flightmodels/fm/') && !lower.includes('/sensors/') && !lower.includes('/weaponpresets/')
  }) ?? blks[0]
}
const modelOf = (vehicleId) => {
  const unitBlk = unitBlkOf(vehicleId)
  if (!unitBlk) return undefined
  const tree = inspector.inspectAcesBlk(unitBlk)
  if (!tree.ok) return undefined
  const param = tree.params.find((p) => p.pathStr === '' && p.name === 'model' && p.type === 'string' && typeof p.value === 'string')
  return param ? { model: param.value, unitBlk } : undefined
}

const modIds = inspector.listModVehicleIds().filter((id) => !id.toLowerCase().endsWith('__wto_ai'))
let candidate
for (const id of modIds) {
  const found = modelOf(id)
  if (found && modGrpNames.has(found.model.toLowerCase())) {
    candidate = { id, ...found }
    break
  }
}
assert.ok(candidate, 'no source-mod vehicle with a model backed by a mod .grp was found')

const stock = modelOf('cn_ztz_99a')
assert.ok(stock, 'could not read the stock ZTZ99A model name for the control check')

async function armorRunning() {
  try {
    const response = await fetch(`${base}/api/ping`, { signal: AbortSignal.timeout(700) })
    return response.ok
  } catch {
    return false
  }
}
assert.equal(await armorRunning(), false, `port ${port} is already serving an armor editor; choose another port with --port`)

let child
let stdout = ''
let stderr = ''
let spawnError
let stopping = false
async function stopChild() {
  if (!child || stopping) return
  stopping = true
  if (child.exitCode === null) {
    try {
      await fetch(`${base}/api/shutdown`, { method: 'POST', signal: AbortSignal.timeout(1000) })
    } catch {
      // Fall back to process termination below.
    }
    for (let i = 0; i < 40 && child.exitCode === null; i++) await delay(100)
    if (child.exitCode === null) child.kill()
  }
}

try {
  child = spawn(exePath, ['--game', gameDir, '--port', String(port), '--mod-url', 'http://127.0.0.1:27015'], {
    cwd: path.dirname(exePath),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.on('error', (error) => { spawnError = error })

  let status
  for (let i = 0; i < 150; i++) {
    if (spawnError) throw spawnError
    if (child.exitCode !== null) throw new Error(`armor editor exited early (${child.exitCode})\n${stdout}\n${stderr}`)
    try {
      const ping = await fetch(`${base}/api/ping`, { signal: AbortSignal.timeout(500) })
      if (ping.ok) {
        const response = await fetch(`${base}/api/status`, { signal: AbortSignal.timeout(6000) })
        if (response.ok) {
          status = await response.json()
          break
        }
      }
    } catch {
      // Wait for the native process to finish binding and indexing.
    }
    await delay(150)
  }
  assert.ok(status, `armor editor did not become ready\n${stdout}\n${stderr}`)
  assert.equal(status.addonGrpIndex, true, `the running armor editor is an older binary without mod GRP indexing: ${exePath}`)
  assert.ok(Number(status.grpCount) > 0, `armor editor indexed no GRP packages for ${status.gameFolder}`)

  async function mesh(model) {
    const response = await fetch(`${base}/api/mesh?model=${encodeURIComponent(model)}`, { signal: AbortSignal.timeout(60000) })
    const body = await response.arrayBuffer()
    return { ok: response.ok, status: response.status, bytes: body.byteLength, preview: Buffer.from(body).subarray(0, 200).toString('utf8') }
  }

  const stockMesh = await mesh(stock.model)
  assert.equal(stockMesh.ok, true, `stock model ${stock.model} failed to load: HTTP ${stockMesh.status} ${stockMesh.preview}`)
  assert.ok(stockMesh.bytes > 1024, `stock model ${stock.model} returned an unexpectedly small payload`)

  const modMesh = await mesh(candidate.model)
  assert.equal(modMesh.ok, true, `mod model ${candidate.model} failed to load: HTTP ${modMesh.status} ${modMesh.preview}`)
  assert.ok(modMesh.bytes > 1024, `mod model ${candidate.model} returned an unexpectedly small payload`)

  console.log(`PASS: armor editor indexed ${status.grpCount} GRP packages and ${status.resCount} resources from ${status.gameFolder}`)
  console.log(`      stock mesh=${stock.model} (${stockMesh.bytes} bytes), mod mesh=${candidate.model} (${modMesh.bytes} bytes)`)
  console.log(`      mod vehicle=${candidate.id}, unit BLK=${candidate.unitBlk}`)
} finally {
  await stopChild()
}
