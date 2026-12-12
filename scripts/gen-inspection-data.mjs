// 从本地原版资源目录和 Mojang 官方中文语言文件生成检查页目录。
// node scripts/gen-inspection-data.mjs [版本]（先运行 npm run setup）
import { readdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { MINECRAFT_VERSION, languages } from './minecraft-version.mjs'
const version = process.argv[2] || MINECRAFT_VERSION
async function json(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${response.status}: ${url}`)
  return response.json()
}
const { zh, en, hash, clientUrl } = await languages(version)
const catalogNames = translations => Object.fromEntries(Object.entries(translations).filter(([key]) => /^(block|item|entity)\.minecraft\./.test(key)))
const names = catalogNames(zh), english = catalogNames(en)
const ids = async dir => (await readdir(new URL('../public/assets/minecraft/' + dir, import.meta.url)))
  .filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort()
const blocks = await ids('blockstates/'), items = await ids('items/')
// blockstates 只记录影响模型的属性；含水、墙的 none 等须从游戏生成的注册报告补齐。
const reportUrl = `https://raw.githubusercontent.com/misode/mcmeta/${version}-summary/blocks/data.json`
const report = await json(reportUrl)
const missing = Object.keys(report).filter(id => !blocks.includes(id))
if (missing.length) throw new Error('请先安装对应版本的原版资源，缺少方块：' + missing.join(', '))
const states = Object.fromEntries(blocks.filter(id => report[id]).map(id => [id, report[id]]))
const hashStates = createHash('sha256').update(JSON.stringify(states)).digest('hex')
await writeFile(new URL('./inspection-english.js', import.meta.url), `// Minecraft ${version} 官方 en_us：${clientUrl}\nexport const EN_NAMES = ${JSON.stringify(english)}\n`)
await writeFile(new URL('./inspection-block-states.js', import.meta.url),
  `// Minecraft ${version} 的游戏生成方块状态报告，经 mcmeta 归档：${reportUrl}\n`
  + `// gen-inspection-data.mjs 生成；内容 SHA-256：${hashStates}\n`
  + `export const BLOCK_STATES = ${JSON.stringify(states)}\n`)
const output = `// 由 gen-inspection-data.mjs 生成；Minecraft ${version}，官方 zh_cn 资源 SHA-1：${hash}。\n`
  + `export const BLOCK_IDS = ${JSON.stringify(blocks)}\nexport const ITEM_IDS = ${JSON.stringify(items)}\n`
  + `export const ZH_NAMES = ${JSON.stringify(names)}\n`
await writeFile(new URL('./inspection-data.js', import.meta.url), output)
console.log(`检查目录：${blocks.length} 个方块，${items.length} 个物品，${Object.keys(names).length} 条官方译名。`)
