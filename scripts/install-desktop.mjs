/**
 * Install or uninstall `dsh-antigravity-mode` into the local DeepSeek Harness Desktop profile.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_NAME = 'dsh-antigravity-mode'
const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
const profileDir = join(dshHome, 'profiles', 'desktop')
const pkgPath = join(profileDir, 'package.json')
const nodeModulesLink = join(profileDir, 'node_modules', PLUGIN_NAME)
const uninstall = process.argv.includes('--uninstall')

if (!existsSync(pkgPath)) {
  console.error(`Desktop profile package.json not found at: ${pkgPath}`)
  process.exit(1)
}

const rawPkg = readFileSync(pkgPath, 'utf8')
const pkg = JSON.parse(rawPkg)

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const backupPath = `${pkgPath}.bak-antigravity-${stamp}`
copyFileSync(pkgPath, backupPath)
console.log(`Backed up profile package.json -> ${backupPath}`)

if (uninstall) {
  if (pkg.dependencies && Object.hasOwn(pkg.dependencies, PLUGIN_NAME)) {
    delete pkg.dependencies[PLUGIN_NAME]
  }
  if (Array.isArray(pkg.dsh?.profile?.bundles)) {
    pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => b !== PLUGIN_NAME)
  }
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
  if (existsSync(nodeModulesLink) || (() => { try { lstatSync(nodeModulesLink); return true } catch { return false } })()) {
    rmSync(nodeModulesLink, { recursive: true, force: true })
  }
  console.log(`Uninstalled ${PLUGIN_NAME} from ${profileDir}`)
  process.exit(0)
}

mkdirSync(dirname(nodeModulesLink), { recursive: true })
try {
  const st = lstatSync(nodeModulesLink)
  if (st) rmSync(nodeModulesLink, { recursive: true, force: true })
} catch { /* not present */ }

symlinkSync(pluginRoot, nodeModulesLink, process.platform === 'win32' ? 'junction' : 'dir')
console.log(`Linked ${nodeModulesLink} -> ${pluginRoot}`)

pkg.dependencies = pkg.dependencies || {}
pkg.dependencies[PLUGIN_NAME] = `link:${pluginRoot.replace(/\\/g, '/')}`
pkg.dsh = pkg.dsh || {}
pkg.dsh.profile = pkg.dsh.profile || {}
const bundles = Array.isArray(pkg.dsh.profile.bundles) ? [...pkg.dsh.profile.bundles] : []
if (!bundles.includes(PLUGIN_NAME)) bundles.push(PLUGIN_NAME)
pkg.dsh.profile.bundles = bundles

writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
console.log(`Registered ${PLUGIN_NAME} in ${pkgPath}`)
console.log('Restart DeepSeek Harness Desktop to activate「Antigravity 模式」.')
