import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import JSZip from 'jszip'

// Keep setup, catalog generation and the independent entity registry in sync.
export const MINECRAFT_VERSION = '26.4'
export const CLIENT_SHA1 = '4c2bf9e253762186ec9d85a4583ace96caa2a82e'

async function json(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${response.status}: ${url}`)
  return response.json()
}

async function versionMetadata(version) {
  const manifest = await json('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json')
  const entry = manifest.versions.find(v => v.id === version)
  if (!entry) throw new Error(`找不到版本 ${version}`)
  return json(entry.url)
}

export async function languages(version) {
  const metadata = await versionMetadata(version)
  const index = await json(metadata.assetIndex.url)
  const { hash } = index.objects['minecraft/lang/zh_cn.json']
  const response = await fetch(`https://resources.download.minecraft.net/${hash.slice(0, 2)}/${hash}`)
  if (!response.ok) throw new Error(`下载 zh_cn.json 失败：${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (createHash('sha1').update(bytes).digest('hex') !== hash) throw new Error('zh_cn.json 校验失败')
  const zip = await loadClient(version)
  const en = JSON.parse(await zip.file('assets/minecraft/lang/en_us.json').async('string'))
  return { zh: JSON.parse(bytes), en, hash, clientUrl: metadata.downloads.client.url }
}

// Setup and the data generators can reuse the same verified client download.
export async function loadClient(version) {
  const { sha1, url } = version === MINECRAFT_VERSION
    ? { sha1: CLIENT_SHA1, url: `https://piston-data.mojang.com/v1/objects/${CLIENT_SHA1}/client.jar` }
    : (await versionMetadata(version)).downloads.client
  const cache = new URL(`./_ref/audit-${version}-client.jar`, import.meta.url)
  const matches = bytes => createHash('sha1').update(bytes).digest('hex') === sha1
  let bytes = await readFile(cache).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!bytes || !matches(bytes)) {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`下载 client.jar 失败：${response.status}`)
    bytes = Buffer.from(await response.arrayBuffer())
    if (!matches(bytes)) throw new Error(`Minecraft ${version} client.jar 校验失败`)
    await mkdir(new URL('.', cache), { recursive: true })
    await writeFile(cache, bytes)
  }
  return JSZip.loadAsync(bytes)
}
