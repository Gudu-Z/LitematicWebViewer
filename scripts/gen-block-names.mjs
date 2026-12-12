// 从 Mojang 官方资源下载 zh_cn.json / en_us.json，提取方块译名生成 src/blockNames.js。
// 用法：node scripts/gen-block-names.mjs [版本]（默认与 fetch-assets 一致）
import { writeFile } from 'node:fs/promises'
import { MINECRAFT_VERSION, languages } from './minecraft-version.mjs'

const version = process.argv[2] || MINECRAFT_VERSION
const PREFIX = 'block.minecraft.'

const { zh, en } = await languages(version)

const blocks = { zh: {}, en: {} }
for (const [k, v] of Object.entries(zh)) if (k.startsWith(PREFIX)) blocks.zh[k.slice(PREFIX.length)] = v
for (const [k, v] of Object.entries(en)) if (k.startsWith(PREFIX)) blocks.en[k.slice(PREFIX.length)] = v

const out =
  '// 由 scripts/gen-block-names.mjs 从官方 zh_cn.json / en_us.json 生成，勿手改。\n' +
  '// 方块英文 ID -> 各语言译名（仅 block.minecraft.*）。\n' +
  'export const BLOCK_NAMES = ' +
  JSON.stringify(blocks) +
  '\n'
await writeFile(new URL('../src/blockNames.js', import.meta.url), out)
console.log(`生成 src/blockNames.js：zh ${Object.keys(blocks.zh).length} / en ${Object.keys(blocks.en).length} 个方块译名`)
