// 从 Mojang 官方下载指定 Minecraft 版本的默认资源
// （贴图 textures/block、方块模型 models/block、方块状态 blockstates）
// 到 public/assets/minecraft/ 目录，供预览器默认渲染使用。
//
// 这些资源打包在 client.jar 内，脚本会下载 client.jar 并用 JSZip 解压所需文件。
//
// 用法：
//   npm run setup                 # 下载项目默认版本
//   node scripts/fetch-assets.mjs 1.21.1   # 指定其他版本
//
// 首次运行需要联网，下载完成后可离线使用。

import { mkdir, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MINECRAFT_VERSION, loadClient } from './minecraft-version.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = join(__dirname, '..')
const version = process.argv[2] || MINECRAFT_VERSION
const outDir = join(root, 'public', 'assets', 'minecraft')

const PREFIXES = [
  'assets/minecraft/textures/block/',
  'assets/minecraft/blockstates/',
  'assets/minecraft/models/block/',
  'assets/minecraft/models/item/', // 物品模型（区分 2D 物品贴图与 3D 方块图标）
  'assets/minecraft/items/', // 物品模型定义（26.3 起：方块物品 → 具体 block 模型 / display.fixed 朝向）
  'assets/minecraft/textures/entity/', // 实体贴图（矿车等）
  'assets/minecraft/textures/item/', // 物品贴图（物品展示框内容）
  'assets/minecraft/equipment/', // 装备层、染色与纹饰覆盖规则
  'assets/minecraft/textures/trims/',
  'assets/minecraft/textures/palettes/',
]
// 额外单独下载的粒子贴图（气泡柱的气泡）
const EXTRA_FILES = [
  'assets/minecraft/textures/particle/bubble.png',
  'assets/minecraft/textures/environment/end_sky.png',
  'assets/minecraft/textures/misc/enchanted_glint_armor.png',
  'assets/minecraft/textures/misc/enchanted_glint_armor.png.mcmeta',
]

async function main() {
  console.log(`[fetch-assets] 目标版本：${version}`)

  const zip = await loadClient(version)
  const entries = []
  zip.forEach((rel, file) => {
    if (file.dir) return
    if (PREFIXES.some((p) => rel.startsWith(p)) || EXTRA_FILES.includes(rel)) entries.push({ rel, file })
  })

  console.log(`[fetch-assets] 找到 ${entries.length} 个资源文件，正在解压 …`)

  let done = 0
  for (const { rel, file } of entries) {
    const destRel = rel.slice('assets/minecraft/'.length)
    const dest = join(outDir, ...destRel.split('/'))
    const buf = await file.async('nodebuffer')
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, buf)
    done++
    if (done % 300 === 0 || done === entries.length) {
      console.log(`  进度 ${done}/${entries.length}`)
    }
  }

  // 旧投影和图鉴仍使用 chain。新客户端只有 iron_chain，干净安装时也要提供别名。
  const states = 'assets/minecraft/blockstates/'
  if (!zip.file(states + 'chain.json') && zip.file(states + 'iron_chain.json')) {
    await writeFile(join(outDir, 'blockstates', 'chain.json'), await zip.file(states + 'iron_chain.json').async('nodebuffer'))
  }
  console.log(`[fetch-assets] 完成，共 ${done} 个文件 -> public/assets/minecraft/`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
