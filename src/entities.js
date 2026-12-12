// 实体渲染：把 .litematica 里的实体转成 Three.js 网格。
// 目前支持：item_frame / glow_item_frame（物品展示框）、*_minecart（矿车，含漏斗/箱子/熔炉/TNT）、
// armor_stand（盔甲架）、*_boat（船，含箱船）、cushion（坐垫）、ice_ball（冰球）及生物实体，用原版实体模型
// + 真实皮肤贴图渲染（见 entityAppearance.js；模型数据在 entityModelData.js 等）。
//
// 物品展示框严格按原版 ItemFrameEntityRenderer 的变换复现（1.21.11）：
//   - 实体 Pos = 附着方块中心 − facing × 15/32（新版展示框位置移到支撑方块内，实测 NBT 印证）
//   - 框体锚点 = 附着方块中心 + facing × 1.0（即框所在空气方块中心）
//   - 模型 +z 轴经旋转后指向 −facing（框背贴墙），开面朝玩家
//   - 框板/边框直接用原版 template_item_frame 模型烘焙；物品在框口 0.4375 处、缩放 0.5、
//     按 ItemRotation × 45° 绕框法线旋转
// 矿车在 Minecraft 中没有 JSON 模型（Java 硬编码），故用硬编码盒体 + 真实贴图近似。

import * as THREE from 'three'
import { registerEntityHitbox } from './entityHitboxes.js'
import { minecartRenderPose } from './entityMinecart.js'
import { createMobPlacement } from './entityPlacement.js'
import { BlockModelResolver } from './blocks.js'
import { frameItemKey, getFrameModel } from './frameModelCache.js'
import { bakeModel, resolveTexture } from './modelBaker.js'
import { isTranslucentQuad } from './geometry.js'
import { mergeTranslucentBlocks, TRANSLUCENT_ALPHA_TEST } from './translucentBlocks.js'
import { parsePotSherds } from './schematicDetails.js'
import { ENTITY_MODELS } from './entityModelData.js'
import { EXTRA_MODELS } from './extraEntityModels.js'
import { getMobAppearance, MOB_TABLE } from './entityAppearance.js'
import { createPassengerEntity, vehicleId } from './entityPassengers.js'
import { applyIdlePose, IDLE_ANIMATED_MOBS } from './entityAnimations.js'
import { applyBabyPose } from './entityBabies.js'
import { buildCushion } from './cushion.js'
import { attachEquipment, applyArmorStandPose } from './equipment.js'
import { EQUIPMENT_MODELS } from './equipmentModelData.js'
import { equipmentDye } from './equipmentState.js'
import { compileModel, quadsToEntityMesh, createEntityModelMesh, createEntityRig, sortTransparentFaces } from './entityModel.js'
export { compileModel, quadsToEntityMesh } from './entityModel.js'

// Minecraft Direction 枚举：Facing 字节 -> 方向向量
const FACING_DIRS = {
  0: [0, -1, 0], // down
  1: [0, 1, 0], // up
  2: [0, 0, -1], // north
  3: [0, 0, 1], // south
  4: [-1, 0, 0], // west
  5: [1, 0, 0], // east
}
// 水平方向的 getPositiveHorizontalDegrees()（南 0 / 西 90 / 北 180 / 东 270）
const HORIZ_DEG = { 2: 180, 3: 0, 4: 90, 5: 270 }
const DEG = Math.PI / 180

function shortName(id) {
  return (id || '').replace(/^minecraft:/, '')
}

// display.fixed 旋转 [x,y,z]（度）→ 四元数。Minecraft 的显示变换按 X→Y→Z 依次左乘，
// 即先绕 Z 再绕 Y 再绕 X；这里 q = Qx·Qy·Qz 复现之（对仅单轴的 [0,90,0]/[0,180,0] 无歧义）。
function fixedRotQuaternion(rot) {
  const [x, y, z] = (rot || [0, 0, 0]).map((d) => (Number(d) || 0) * DEG)
  const q = new THREE.Quaternion()
  if (x) q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), x))
  if (y) q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), y))
  if (z) q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), z))
  return q
}
// 2D 物品/头颅/时钟等 item 模型 fixed 显示旋转均为 [0,180,0]
const Q_FLIP = fixedRotQuaternion([0, 180, 0])

// 旗帜 16 色染料（与 renderer.js 的 DYE_COLORS 一致），用于给展示框里旗帜的旗面底色上色。
const DYE_COLORS = {
  white: '#ffffff', orange: '#ff681f', magenta: '#c74ebd', light_blue: '#3ab3da',
  yellow: '#fed83d', lime: '#80c71f', pink: '#f38baa', gray: '#474f52',
  light_gray: '#9d9d97', cyan: '#169c9c', purple: '#8932b8', blue: '#3c44aa',
  brown: '#835432', green: '#5e7c16', red: '#b02e26', black: '#000000',
}

// 把 items/NAME.json 的 model 定义解析成「fixed 展示（默认）状态」的模型列表。
// 返回 [{ path: "block/xxx"|"item/xxx", transform: {translation,scale,...}|null }]。
// 各类解析为默认分支：composite 拆成多个（如床的 head+foot）；condition 取 on_false；
// range_dispatch 取 fallback；select 取 fixed/gui/ground 的 case，否则 fallback；
// special 的几何交由特殊渲染器处理，但所有显示场景都必须保留 base 的显示变换。
// 注意 composite 的 transformation.translation 单位是「方块」（床 foot 偏移 [0,0,1] 即 1 格），
// 与 display 变换的 translation（单位像素 1/16）不同。
function resolveItemModelDef(def, out = [], context = 'fixed', item = {}) {
  if (!def || typeof def !== 'object') return out
  const t = def.type
  if (t === 'minecraft:model') {
    if (typeof def.model === 'string') out.push({ path: def.model.replace(/^minecraft:/, ''), transform: def.transformation || null, tints: def.tints || [] })
    return out
  }
  if (t === 'minecraft:special' && typeof def.base === 'string') {
    out.push({ path: def.base.replace(/^minecraft:/, ''), transform: def.transformation || null, special: def.model, tints: [] })
    return out
  }
  if (t === 'minecraft:composite') {
    for (const m of def.models || []) resolveItemModelDef(m, out, context, item)
    return out
  }
  if (t === 'minecraft:condition') return resolveItemModelDef(def.on_false, out, context, item)
  if (t === 'minecraft:range_dispatch') return resolveItemModelDef(def.fallback, out, context, item)
  if (t === 'minecraft:select') {
    const cases = def.cases || []
    const selected = def.property === 'minecraft:block_state'
      ? String((item.components?.['minecraft:block_state'] || item.components?.block_state)?.[def.block_state_property]) : context
    for (const c of cases) {
      const w = c.when
      const list = Array.isArray(w) ? w : [w]
      if (list.includes(selected)) return resolveItemModelDef(c.model, out, context, item)
    }
    return resolveItemModelDef(def.fallback, out, context, item)
  }
  return out
}

// 把实体转成网格；不支持的实体返回 null
export async function buildEntityMesh(entity, assets, data, ancestors = new Set()) {
  // Passengers are nested NBT compounds, not independent entries in the region's entity list.
  if (ancestors.size >= 32 || ancestors.has(entity.nbt)) return null
  const next = new Set(ancestors).add(entity.nbt)
  const model = await buildSingleEntityMesh(entity, assets, data)
  if (!model) return null
  const passengers = Array.isArray(entity.nbt?.Passengers) ? entity.nbt.Passengers.filter(p => p && typeof p.id === 'string') : []
  if (!passengers.length) return registerEntityHitbox(model, entity)
  // Keep each model's own orientation: the hull's -90° correction must not rotate its riders.
  const group = new THREE.Group()
  group.position.fromArray(entity.pos)
  group.userData = { ...model.userData, vehicleId: vehicleId(entity) }
  model.position.sub(group.position)
  group.add(model)
  for (const [index, nbt] of passengers.entries()) {
    const passenger = createPassengerEntity(entity, nbt, index, passengers.length)
    const child = await buildEntityMesh(passenger, assets, data, next)
    if (!child) continue
    child.position.sub(group.position)
    child.name = 'passenger-' + index
    child.userData.isPassenger = true
    group.add(child)
  }
  return registerEntityHitbox(group, entity)
}

async function buildSingleEntityMesh(entity, assets, data) {
  const id = vehicleId(entity)
  if (id === 'item_frame' || id === 'glow_item_frame') {
    return buildItemFrame(entity, id, assets)
  }
  if (id === 'minecart' || id.endsWith('_minecart')) {
    return buildMinecart(entity, id, assets, data)
  }
  if (id === 'armor_stand') {
    return buildArmorStand(entity, assets)
  }
  if (id.endsWith('_boat') || id.endsWith('_raft')) {
    return buildBoat(entity, id, assets)
  }
  if (id === 'cushion') return buildCushion(entity, assets)
  if (id === 'ice_ball') return buildIceBall(entity, assets)
  if (MOB_TABLE[id] || (entity.nbt && 'Health' in entity.nbt)) {
    return buildMob(entity, id, assets, data) // 生物实体（猪/牛/羊/村民等）
  }
  return null
}

// ThrownItemRenderer uses the ground display transform facing the camera.
// Rotate only the visual child so the saved position and hitbox stay fixed.
async function buildIceBall(entity, assets) {
  const item = entity.nbt?.Item
  const model = await buildEquippedItem(item?.id ? item : { id: 'minecraft:ice_ball' }, assets, 'ground')
  if (!model) return null
  const root = new THREE.Group(), billboard = new THREE.Group()
  root.position.fromArray(entity.pos)
  root.add(billboard)
  billboard.add(model)
  model.traverse(mesh => {
    if (!mesh.isMesh) return
    const before = mesh.onBeforeRender
    mesh.onBeforeRender = function (renderer, scene, camera, ...args) {
      if (!billboard.quaternion.equals(camera.quaternion)) {
        billboard.quaternion.copy(camera.quaternion)
        billboard.updateMatrixWorld(true)
      }
      before.call(this, renderer, scene, camera, ...args)
    }
  })
  return root
}

// 一个放在 XY 平面、法线 +z 的四边形，UV 用 MC 约定（v=0 在上，配合贴图 flipY=false）。
// three.js 自带的 PlaneGeometry 顶边是 v=1，会把 MC 贴图上下颠倒，故这里手写。
function quadGeometry(w, h) {
  const geo = new THREE.BufferGeometry()
  const hw = w / 2
  const hh = h / 2
  geo.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array([-hw, hh, 0, hw, hh, 0, -hw, -hh, 0, hw, -hh, 0]), 3),
  )
  geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), 2))
  geo.setIndex([0, 2, 1, 1, 2, 3]) // 法线 +z
  return geo
}

// 把一组烘焙好的 quads（verts/uvs/texKey，局部坐标 0..1）转成 Three.js 网格。
// offset 统一加到顶点上（展示框传 -0.5，使模型居中于方块）；materialFor 按 texKey、shade 取材质。
const quadMaterialKey = (texKey, shade, forceTranslucent = false) => `${texKey}|${shade !== false}|${!!forceTranslucent}`
function quadsToMesh(quads, offset, materialFor, vertexColors = false) {
  const byTex = new Map()
  for (const q of quads) {
    const key = quadMaterialKey(q.texKey, q.shade, q.forceTranslucent)
    let a = byTex.get(key)
    if (!a) {
      a = []
      byTex.set(key, a)
    }
    a.push(q)
  }
  const group = new THREE.Group()
  for (const qs of byTex.values()) {
    const mat = materialFor(qs[0].texKey, qs[0].shade !== false, qs[0].forceTranslucent)
    if (!mat) continue
    const n = qs.length
    const positions = new Float32Array(n * 12)
    const colors = vertexColors ? new Float32Array(n * 12) : null
    const uvs = new Float32Array(n * 8)
    const indices = new Uint32Array(n * 6)
    for (let i = 0; i < n; i++) {
      const q = qs[i]
      const color = colors ? new THREE.Color(q.color ?? 0xffffff) : null
      for (let k = 0; k < 4; k++) {
        positions[i * 12 + k * 3] = q.verts[k][0] + offset[0]
        positions[i * 12 + k * 3 + 1] = q.verts[k][1] + offset[1]
        positions[i * 12 + k * 3 + 2] = q.verts[k][2] + offset[2]
        uvs[i * 8 + k * 2] = q.uvs[k][0]
        uvs[i * 8 + k * 2 + 1] = q.uvs[k][1]
        if (color) color.toArray(colors, i * 12 + k * 3)
      }
      const b = i * 4
      // 与 geometry.js 的 writeFace 相同三角化：0,1,2 + 2,1,3
      indices[i * 6] = b
      indices[i * 6 + 1] = b + 1
      indices[i * 6 + 2] = b + 2
      indices[i * 6 + 3] = b + 2
      indices[i * 6 + 4] = b + 1
      indices[i * 6 + 5] = b + 3
    }
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
    if (colors) geo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
    geo.setIndex(new THREE.BufferAttribute(indices, 1))
    group.add(new THREE.Mesh(geo, mat))
  }
  return group
}

// Incomplete bodies can recover after later entities have loaded the same shared
// template. Keep repair state out of cloned/serialized Object3D.userData.
const incompleteFrameBodies = new WeakMap()

export async function repairItemFrameBodies(roots) {
  const repairs = new Set()
  for (const root of roots) root?.traverse(object => {
    const repair = incompleteFrameBodies.get(object)
    if (repair) repairs.add(repair)
  })
  // All instances share the model request, including this final bounded retry.
  await Promise.all([...repairs].map(async repair => {
    try { await repair() } catch (error) { console.error('展示框框体补全失败:', error) }
  }))
}

// 物品展示框
async function buildItemFrame(entity, id, assets) {
  const revision = assets.cacheRevision
  const group = new THREE.Group()
  const [px, py, pz] = entity.pos
  const facingByte = Number(entity.nbt?.Facing)
  const F = FACING_DIRS[facingByte] || [0, 0, -1]

  // 附着方块中心（由 Pos 反推：Pos = 附着中心 − facing × 15/32）。
  // 注意：这里的「附着方块」是框自己所在的空气方块（TileX/Y/Z），墙在 facing 的反面。
  const aCenter = new THREE.Vector3(px + F[0] * 0.46875, py + F[1] * 0.46875, pz + F[2] * 0.46875)
  // 框体锚点 = 框所在方块中心；模型 +z 经旋转后指向 −facing（框背贴墙，墙在 −facing 侧）
  const anchor = aCenter.clone()

  // 朝向（原版）：水平 f=0, g = 180 − positiveHorizontalDegrees；垂直 f = −90 × offset, g = 180
  let f, g
  if (F[1] === 0) {
    f = 0
    g = 180 - (HORIZ_DEG[facingByte] ?? 0)
  } else {
    f = -90 * F[1]
    g = 180
  }
  const qy = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), g * DEG)
  const qx = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), f * DEG)
  const q = qx.clone().multiply(qy) // 等价原版 Rx·Ry（先绕 Y 再绕 X）

  // 框板 + 边框：直接用原版 block/item_frame（或 glow_item_frame）模型烘焙
  const modelId = id === 'glow_item_frame' ? 'minecraft:glow_item_frame' : 'minecraft:item_frame'
  const buildBody = async source => {
    const baked = await new BlockModelResolver(source).resolve(modelId, { map: 'false' })
    if (!baked?.quads?.length) return null
    const texKeys = [...new Set(baked.quads.map((q) => q.texKey))]
    const mats = new Map()
    await Promise.all(
      texKeys.map(async (tk) => {
        const tex = await source.getTexture(tk)
        if (tex) mats.set(tk, new THREE.MeshLambertMaterial({ map: tex, alphaTest: 0.5, flatShading: true }))
      }),
    )
    return quadsToMesh(baked.quads, [-0.5, -0.5, -0.5], (tk) => mats.get(tk))
  }
  let frame = null
  const loadBody = async () => {
    if (assets.cacheRevision !== revision) return
    let incomplete = false
    const replacement = await getFrameModel(assets, modelId, buildBody, {
      retryIncomplete: true, requiredJSON: true,
      onIncomplete: () => { incomplete = true },
    })
    if (assets.cacheRevision !== revision) return
    if (replacement && (!frame || !incomplete)) {
      if (frame) group.remove(frame)
      frame = replacement
      frame.position.copy(anchor)
      frame.quaternion.copy(q)
      group.add(frame)
      // Preserve the original body/item order when a missing body is filled in.
      group.children.splice(group.children.indexOf(frame), 1)
      group.children.unshift(frame)
    }
    if (incomplete) incompleteFrameBodies.set(group, loadBody)
    else incompleteFrameBodies.delete(group)
  }
  await loadBody()

  // 内部物品：框口 0.4375 处，绕框法线按 ItemRotation × 45° 旋转。
  // 框模型（template_item_frame）正面是 −z（+z 贴墙）。物品模型的 display.fixed 显示旋转
  // （2D 物品/头颅 [0,180,0]，方块多为 [0,0,0]，铁砧 [0,90,0]，床 [270,180,0]）先于
  // 物品绕法线旋转，故 quaternion = q · qz · fixedRot。平移也随 ItemRotation 旋转；
  // buildFrameItem 把这两者存进 userData.fixedRot/fixedTrans。
  const item = entity.nbt?.Item
  if (item && item.id) {
    // A failed inherited model can still produce geometry with default transforms
    // (XK chests then face backwards at twice the size). Recover the initial batch
    // before returning it, just as for the shared frame body above.
    const itemMesh = await getFrameModel(assets, frameItemKey(item), source =>
      buildFrameItem(item, new BlockModelResolver(source), source), { retryIncomplete: true })
    if (itemMesh) {
      const rot = Number(entity.nbt?.ItemRotation) || 0
      const qz = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), rot * 45 * DEG)
      const fixedRot = itemMesh.userData.fixedRot || null
      const fixedTrans = itemMesh.userData.fixedTrans || null
      // 原版 ItemFrameRenderer 顺序：T(0,0,0.4375) → Rz(itemRot) → S(0.5) → display 变换
      // （T(trans/16) → R(displayRot) → S(displayScale)）→ T(-0.5) 居中。框体缩放 0.5 会把 display
      // 平移一起缩 0.5（S(0.5)·T(t)=T(0.5t)·S(0.5)），故 display 平移在框局部系里是 0.5·trans，
      // 再被 Rz(itemRot) 旋转；旋转顺序是 Rz(itemRot)·R(displayRot)，不是 displayRot·Rz。
      const local = new THREE.Vector3(0, 0, 0.4375)
      if (fixedTrans) {
        const t = new THREE.Vector3(fixedTrans[0], fixedTrans[1], fixedTrans[2]).multiplyScalar(0.5)
        local.add(t.applyQuaternion(qz))
      }
      itemMesh.position.copy(anchor).add(local.applyQuaternion(q))
      itemMesh.quaternion.copy(q)
      itemMesh.quaternion.multiply(qz)
      if (fixedRot) itemMesh.quaternion.multiply(fixedRot)
      group.add(itemMesh)
    }
  }

  return assets.cacheRevision === revision ? group : null
}

// 方块物品解析用的默认属性。
// 按展示框里游戏内的实际朝向（对游戏实测）：facing 类默认 north（熔炉/发射器/投掷器/木桶/箱子等，
// 正面朝观察者），例外：观察者=south、避雷针/末地烛/活塞=up（活塞头朝上）、漏斗=down、
// 楼梯/铁砧=east（侧面朝相机）；合成器用 orientation=north_up。轴类 axis=y、楼梯 half=bottom/shape=straight 等。
// multipart 方块（墙/栅栏/玻璃板/铁栏杆等）需还原「孤立默认状态」——核心立柱可见、四周无连接。
async function defaultItemProps(name, assets) {
  const bs = await assets.getJSON('blockstates/' + name + '.json')
  if (!bs) return {}
  if (!bs.multipart) {
    const firstKey = Object.keys(bs.variants || {})[0] || ''
    const props = {}
    for (const kv of firstKey.split(',')) {
      const [k, v] = kv.split('=')
      if (!k) continue
      if (k === 'facing') props[k] =
        name === 'observer' ? 'south' :
        name.endsWith('lightning_rod') || name === 'end_rod' || name === 'piston' || name === 'sticky_piston' ? 'up' :
        name === 'hopper' ? 'down' :
        name.endsWith('_stairs') || name === 'anvil' ? 'east' :
        'north'
      else if (k === 'orientation') props[k] = 'north_up' // 合成器（1.21 orientation 属性）默认 north_up
      else if (k === 'axis') props[k] = 'y'
      else if (k === 'half') props[k] = 'bottom'
      else if (k === 'shape') props[k] = 'straight'
      else if (k === 'type') props[k] = 'bottom'
      else if (k === 'waterlogged' || k === 'powered' || k === 'lit' || k === 'open' || k === 'locked' || k === 'inverted') props[k] = 'false'
      else props[k] = v || 'false'
    }
    return props
  }
  const props = {}
  for (const part of bs.multipart) {
    const when = part.when
    if (!when || typeof when !== 'object') continue
    for (const k of Object.keys(when)) {
      if (k === 'OR' || props[k] !== undefined) continue
      const v = when[k]
      const first = Array.isArray(v) ? String(v[0]) : String(v).split('|')[0]
      if (k === 'up') props[k] = 'true' // 墙的中心立柱
      else if (first === 'low' || first === 'tall' || first === 'none') props[k] = 'none' // 墙的侧面
      else if (first === 'true' || first === 'false') props[k] = 'false' // 布尔连接（孤立状态默认无连接）
      else if (k === 'facing') props[k] = 'north'
      else props[k] = 'none'
    }
  }
  return props
}

// 方块渲染会逐实例补充陶罐侧面；物品路径也必须补齐，不能只复用罐颈与顶底。
async function addPotItemSides(base, item, assets) {
  const components = item.components || {}
  const blockEntity = components['minecraft:block_entity_data'] || components.block_entity_data || item.tag?.BlockEntityTag
  const sherds = parsePotSherds(components['minecraft:pot_decorations'] ?? components.pot_decorations ?? blockEntity?.sherds)
  const blank = 'entity/decorated_pot/decorated_pot_side'
  // DecoratedPotRenderer 的原始物品坐标：front=+z，四面高16px、宽14px。
  const sides = [['front', 'south'], ['back', 'north'], ['left', 'west'], ['right', 'east']]
  const faces = Object.fromEntries(await Promise.all(sides.map(async ([side, face]) => {
    const id = typeof sherds[side] === 'string' ? shortName(sherds[side]) : ''
    const pattern = id.endsWith('_pottery_sherd') ? 'entity/decorated_pot/' + id.replace(/_pottery_sherd$/, '_pottery_pattern') : null
    const texture = pattern && await assets.getTexture(pattern) ? pattern : blank
    return [face, { texture, uv: [1, 0, 15, 16] }]
  })))
  const body = bakeModel({ elements: [{ from: [1, 0, 1], to: [15, 16, 15], faces }] })
  return { ...base, quads: [...(base?.quads || []), ...body.quads] }
}

async function buildSpecialSkullItem(definition, assets) {
  const special = definition?.special
  if (special?.type !== 'minecraft:head' || !['dragon', 'piglin'].includes(special.kind)) return null
  const dragon = special.kind === 'dragon'
  const texture = special.texture ? 'entity/' + shortName(special.texture) : dragon ? 'entity/enderdragon/dragon' : 'entity/piglin/piglin'
  const map = await assets.getTexture(texture)
  if (!map) return null
  const model = structuredClone(EQUIPMENT_MODELS[dragon ? 'DragonHead' : 'PiglinHead'])
  const animation = Number(special.animation) || 0
  // SkullSpecialRenderer uses a fixed animation value (default 0), even in a frame.
  // setupAnim opens the dragon's jaw by .2 radians and splays piglin ears by ±.7.
  if (dragon) model.parts.head.children.jaw.rot[0] = (Math.sin(animation * Math.PI * .2) + 1) * .2
  else {
    model.parts.head.children.left_ear.rot[2] = -(Math.cos(animation * Math.PI * .2 * 1.2) + 2.5) * .2
    model.parts.head.children.right_ear.rot[2] = (Math.cos(animation * Math.PI * .2) + 2.5) * .2
  }
  const mesh = createEntityModelMesh(model, new THREE.MeshLambertMaterial({ map, alphaTest: .5, flatShading: true }))
  // ItemTransform centering precedes the item's local T·L·S·R transformation.
  // Undo compileModel's feet-at-zero conversion to recover vanilla ModelPart axes.
  const local = definition.transform || {}
  const matrix = new THREE.Matrix4().makeTranslation(-.5, -.5, -.5)
    .multiply(new THREE.Matrix4().makeTranslation(...(local.translation || [0, 0, 0])))
  if (local.left_rotation) matrix.multiply(new THREE.Matrix4().makeRotationFromQuaternion(new THREE.Quaternion().fromArray(local.left_rotation)))
  matrix.multiply(new THREE.Matrix4().makeScale(...(local.scale || [1, 1, 1])))
  if (local.right_rotation) matrix.multiply(new THREE.Matrix4().makeRotationFromQuaternion(new THREE.Quaternion().fromArray(local.right_rotation)))
  // DragonHeadModel's PartPose.offset(0,-7.986666,0).scaled(.75) scales BOTH
  // the head pivot and all descendants; the generated recipe retains the unscaled pivot.
  if (dragon) matrix.multiply(new THREE.Matrix4().makeScale(.75, .75, .75))
  matrix.multiply(new THREE.Matrix4().makeTranslation(0, 1.5, 0)).multiply(new THREE.Matrix4().makeScale(1, -1, -1))
  mesh.geometry.applyMatrix4(matrix)
  return mesh
}

// 框内物品网格：先按物品模型判定——含 layer0 的 2D 物品（小麦/铁轨/箭/剑等）渲染成平面贴图；
// 否则按方块模型渲染（游戏内方块图标即方块模型）。
async function buildFrameItem(item, resolver, assets, context = 'fixed') {
  const name = shortName(item.id)
  const holder = new THREE.Group()

  // 2D 物品：models/item/NAME.json 含 layer0（fixed 缩放 1，叠加框体 0.5 后总 0.5 = 8px）
  const [modelJSON, itemDef] = await Promise.all([
    assets.getJSON('models/item/' + name + '.json'),
    assets.getJSON('items/' + name + '.json'),
  ])
  let itemModel = modelJSON
  const modelDefs = resolveItemModelDef(itemDef?.model, [], context, item)
  if (context === 'gui') itemModel = await resolver.loadModel(modelDefs[0]?.path || 'item/' + name) || itemModel
  // Modern definitions may select a differently named sprite (light_00..15, for example).
  // Keep directly supplied resource-pack sprites, and preserve 3D element models.
  if (!itemModel?.textures?.layer0 && modelDefs.length === 1) {
    const selected = await resolver.loadModel(modelDefs[0].path)
    if (!selected?.elements?.length && selected?.textures?.layer0) itemModel = selected
  }
  const layer0 = context === 'gui' && itemModel?.elements?.length ? null : itemModel?.textures?.layer0
  if (context === 'gui' && layer0) {
    for (let layer = 0; layer < 5; layer++) {
      const sprite = resolveTexture(itemModel.textures['layer' + layer], itemModel.textures)
      if (!sprite) continue
      const map = await assets.getTexture(sprite.texKey)
      if (!map) continue
      const translucent = isTranslucentQuad(name, sprite)
      const material = new THREE.MeshBasicMaterial({ map, color: guiItemTint(modelDefs[0]?.tints?.[layer]), alphaTest: translucent ? TRANSLUCENT_ALPHA_TEST : .5, transparent: translucent, side: THREE.DoubleSide, forceSinglePass: true })
      const mesh = new THREE.Mesh(quadGeometry(1, 1), material)
      mesh.position.z = layer * .001
      holder.add(mesh)
    }
    return holder.children.length ? holder : null
  }
  if (layer0) {
    const sprite = resolveTexture(layer0, itemModel.textures)
    const tex = sprite && await assets.getTexture(sprite.texKey)
    if (tex) {
      const translucent = isTranslucentQuad(name, sprite)
      const mat = new THREE.MeshLambertMaterial({ map: tex, alphaTest: translucent ? TRANSLUCENT_ALPHA_TEST : .5, transparent: translucent, side: THREE.DoubleSide, forceSinglePass: true, flatShading: true })
      holder.add(new THREE.Mesh(quadGeometry(1, 1), mat))
      // 药水/药水箭等有两层贴图：layer1 是着色层（药水液体），叠一层并用药水颜色染色。
      // 液体画在玻璃（layer0）上层，玻璃透明处透出液体。
      const layer1 = itemModel?.textures?.layer1
      if (layer1) {
        const tex1Key = String(layer1).replace(/^minecraft:/, '')
        const tex1 = await assets.getTexture(tex1Key)
        if (tex1) {
          const pc = Number(item?.tag?.CustomPotionColor)
          const color = Number.isFinite(pc) && pc !== 0
            ? new THREE.Color((pc >>> 0) & 0xffffff)
            : new THREE.Color(0x385dc6) // 默认水/普通药水蓝色
          const mat1 = new THREE.MeshLambertMaterial({ map: tex1, color, alphaTest: 0.5, side: THREE.DoubleSide, flatShading: true })
          const q1 = new THREE.Mesh(quadGeometry(1, 1), mat1)
          q1.position.z = 0.001 // 稍靠前，避免与 layer0 z-fighting
          holder.add(q1)
        }
      }
      holder.scale.setScalar(0.5)
      holder.userData.fixedRot = Q_FLIP
      return holder
    }
  }

  // 时钟/指南针/追溯指针：特殊物品（无 JSON 模型，纹理是逐帧的 *_00..NN）。
  // 静态预览里渲染第一帧（时钟 00=正午、指南针/追溯指针 00=初始朝向）。
  if (name === 'clock' || name === 'compass' || name === 'recovery_compass') {
    const tex = await assets.getTexture('item/' + name + '_00')
    if (tex) {
      const mat = new THREE.MeshLambertMaterial({ map: tex, alphaTest: 0.5, side: THREE.DoubleSide, flatShading: true })
      holder.add(new THREE.Mesh(quadGeometry(1, 1), mat))
      holder.scale.setScalar(0.5)
      holder.userData.fixedRot = Q_FLIP
      return holder
    }
  }

  // 方块物品：展示框自身缩放 0.5，再应用物品模型继承的 display.fixed。
  // 26.3 的物品模型定义在 items/NAME.json，指向具体的方块模型（如 block/piston_inventory、
  // block/anvil），其几何朝向与 display.fixed 变换是烘焙好的——和 blockstate 的 registerDefaultState
  // 无关。这里直接解析该模型并应用 display.fixed（旋转+平移）；composite（床=头+脚）拆成多个
  // 子模型分别烘焙后按子模型 translation 偏移合并、整体居中。
  let baked = null
  let fixed = null
  let usesItemModel = false
  if (modelDefs.length) {
    const parts = []
    for (const md of modelDefs) {
      const model = await resolver.loadModel(md.path)
      if (!fixed && model?.display?.fixed) fixed = model.display.fixed
      // special.base 只提供贴图/显示参数；即使含 elements，也不应替代特殊渲染器。
      if (!md.special && model?.elements) {
        const b = bakeModel(model, { x: 0, y: 0 })
        if (context === 'gui') for (const q of b.quads) q.color = guiItemTint(md.tints[q.tintIndex])
        if (b && b.quads && b.quads.length) {
          const tr = md.transform?.translation || [0, 0, 0]
          parts.push({ quads: b.quads, ox: Number(tr[0]) || 0, oy: Number(tr[1]) || 0, oz: Number(tr[2]) || 0 })
        }
      }
    }
    if (parts.length) {
      const quads = []
      // 原版 ItemTransform.apply 对每个子模型（composite 里的每个 minecraft:model）都独立做
      // translate(-0.5,-0.5,-0.5) 整方块居中，再叠加 composite 的 transformation.translation（床 foot 的
      // [0,0,1]）。因此床是 head 居中在原点、foot 再 +1z（整体中心在 z=+0.5），而不是把 head+foot
      // 合并成一个包围盒后整体居中（那会把床往 head 方向错移半格）。这里逐子模型：
      // offset = 复合平移 + (-0.5,-0.5,-0.5)，不再二次居中。
      for (const p of parts) for (const q of p.quads) quads.push({ ...q, verts: q.verts.map((v) => [v[0] + p.ox - 0.5, v[1] + p.oy - 0.5, v[2] + p.oz - 0.5]) })
      baked = { quads, center: [0, 0, 0] }
      usesItemModel = true
    }
  }
  if (!fixed) fixed = (await resolver.loadModel('item/' + name))?.display?.fixed
  if (!baked && modelDefs.length === 1) {
    const skull = await buildSpecialSkullItem(modelDefs[0], assets)
    if (skull) {
      holder.add(skull)
      return applyFrameItemDisplay(holder, fixed)
    }
  }
  if (!baked || !baked.quads || !baked.quads.length) {
    if (name.endsWith('_banner')) {
      // BannerModelRenderer.renderAsItem 使用立地旗模型，rotation=0；旗面不能遗漏，
      // 也不能把方块实体的 rotation 默认值再次叠加到 display.fixed 的 180° 上。
      const body = await resolver.resolve('minecraft:' + name, { rotation: '0' })
      const canvas = bakeModel({ textures: { all: 'entity/banner/base' }, elements: [
        cuboidElement([4 / 3, 8 / 3, 26 / 3], [44 / 3, 88 / 3, 28 / 3], 0, 0),
      ] }, {}, 64)
      // 原版旗面 UV 属于未缩放的 20×40×1 模型，几何才缩放 2/3。
      const flag = bakeModel({ textures: { all: 'entity/banner/base' }, elements: [cuboidElement([-10, -40, 1], [10, 0, 2], 0, 0)] }, {}, 64)
      canvas.quads.forEach((q, i) => { q.uvs = flag.quads[i].uvs })
      baked = { quads: [...body.quads, ...canvas.quads] }
      const base = await resolver.loadModel('item/template_banner')
      fixed ||= base?.display?.fixed
    }
  }
  if (!baked || !baked.quads || !baked.quads.length) {
    // 原版铜傀儡雕像由特殊渲染器绘制；资源包若提供普通物品模型，应优先使用上面解析的模型。
    // 实体网格是 Y 向上、脚底为零；先还原特殊模型在 display.fixed 之前的坐标。
    if (name.endsWith('copper_golem_statue')) {
      const tex = await assets.getTexture('entity/copper_golem/copper_golem' + (name.includes('exposed') ? '_exposed' : name.includes('weathered') ? '_weathered' : name.includes('oxidized') ? '_oxidized' : ''))
      if (tex) {
        const special = modelDefs.find(md => md.special)?.special
        const golem = buildCopperGolemStatueMesh(tex, special?.pose)
        if (golem) {
          // StatueModel 的根节点 Rz(PI)，叠加 items 中的 T(.5,1.5,.5)·S(1,-1,-1)
          // 和 ItemTransform 的 T(-.5)，得到 (-x,1-y,z)。平移不能提前与 fixed 缩放合并。
          golem.rotation.z = Math.PI
          golem.position.y = 1
          holder.add(golem)
          fixed ||= (await resolver.loadModel('item/template_copper_golem_statue'))?.display?.fixed
          return applyFrameItemDisplay(holder, fixed)
        }
      }
    }
    // 特殊方块（箱子/头颅/旗帜/潜影盒/装饰罐等 BER，无 JSON 几何）走 SPECIAL_MODELS
    const props = await defaultItemProps(name, assets)
    // 物品渲染器使用未旋转的单箱/向上的潜影盒，不继承已放置方块的 facing。
    // 箱子若先按 north 旋转，再应用 fixed 的 180°，锁扣会转到背面。
    if (name === 'chest' || name.endsWith('_chest')) Object.assign(props, { facing: 'south', type: 'single' })
    if (name === 'shulker_box' || name.endsWith('_shulker_box')) props.facing = 'up'
    if (name === 'decorated_pot') props.facing = 'south'
    baked = await resolver.resolve('minecraft:' + name, props)
    if (name === 'decorated_pot') baked = await addPotItemSides(baked, item, assets)
    if (baked?.quads?.length && (name.endsWith('_head') || name.endsWith('_skull'))) {
      // 方块用的头颅几何已上移 4px（龙首 8px）；还原后再由模板的 fixed translation 定位。
      const y = name === 'dragon_head' || name === 'dragon_wall_head' ? -1 : -.75
      baked = { ...baked, center: [-.5, y, -.5] }
    }
    if (baked?.quads?.length && (name === 'shulker_box' || name.endsWith('_shulker_box'))) {
      // 原版特殊物品对潜影盒做 0.9995 的居中收缩，避免表面重叠。
      baked = { ...baked, quads: baked.quads.map(q => ({ ...q, verts: q.verts.map(v => v.map(n => (n - .5) * .9995 + .5)) })) }
    }
  }
  if (baked && baked.quads && baked.quads.length) {
    if (context === 'gui' && !usesItemModel) {
      for (const q of baked.quads) if (q.tintIndex >= 0) q.color = 0x7cbd6b
    }
    const materialQuads = new Map(baked.quads.map(q => [quadMaterialKey(q.texKey, q.shade, q.forceTranslucent), q]))
    const mats = new Map()
    // 旗帜旗面（entity/banner/base 灰度遮罩）按底色上色
    const bannerColor = name.endsWith('_banner') || name.endsWith('_wall_banner')
      ? DYE_COLORS[name.replace(/_wall_banner$/, '').replace(/_banner$/, '')]
      : null
    await Promise.all(
      [...materialQuads].map(async ([key, q]) => {
        const tk = q.texKey
        const tex = await assets.getTexture(tk)
        if (tex) {
          // BasicItemModel 的 entityCutout/itemTranslucentCull 都会剔除背面。
          // XK 用 from > to 的反向外壳描边；双面渲染会把黄色描边变成遮住本体的实心壳。
          const Material = q.shade === false ? THREE.MeshBasicMaterial : THREE.MeshLambertMaterial
          const translucent = isTranslucentQuad(name, q)
          const mat = new Material({ map: tex, alphaTest: translucent ? TRANSLUCENT_ALPHA_TEST : .5, transparent: translucent, side: translucent || usesItemModel ? THREE.FrontSide : THREE.DoubleSide, vertexColors: context === 'gui', ...(q.shade === false ? {} : { flatShading: true }) })
          if (bannerColor && tk === 'entity/banner/base') mat.color = new THREE.Color(bannerColor)
          mats.set(key, mat)
        }
      }),
    )
    const center = baked.center || [-0.5, -0.5, -0.5]
    const parts = quadsToMesh(baked.quads, center, (tk, shade, force) => mats.get(quadMaterialKey(tk, shade, force)), context === 'gui')
    const meshes = parts.children.filter(mesh => mesh.material.transparent)
    if (meshes.length) {
      parts.remove(...meshes)
      parts.add(...mergeTranslucentBlocks(meshes, { disposeMaterials: true }))
    }
    holder.add(parts)
    return applyFrameItemDisplay(holder, fixed)
  }

  // 兜底：贴图平面
  const tex =
    (await assets.getTexture('item/' + name)) ||
    (await assets.getTexture('block/' + name)) ||
    (await assets.getTexture('entity/' + name))
  if (tex) {
    const mat = new THREE.MeshLambertMaterial({ map: tex, alphaTest: 0.5, side: THREE.DoubleSide, flatShading: true })
    holder.add(new THREE.Mesh(quadGeometry(1, 1), mat))
    holder.scale.setScalar(0.5)
    holder.userData.fixedRot = Q_FLIP
    return holder
  }
  return null
}

// ItemFrameRenderer 的 0.5 在 display 变换外层；缺省 display 缩放为 1。
// 旋转和平移由框体（或物品预览）施加，保证 ItemRotation 也会旋转平移向量。
function applyFrameItemDisplay(holder, fixed = {}) {
  holder.scale.fromArray(fixed.scale || [1, 1, 1]).multiplyScalar(.5)
  holder.userData.fixedRot = fixedRotQuaternion(fixed.rotation)
  holder.userData.fixedTrans = (fixed.translation || [0, 0, 0]).map(v => v / 16)
  return holder
}

// 装备读取 thirdperson/head 变换；几何和资源包解析复用物品路径。
export async function buildEquippedItem(item, assets, context = 'thirdperson_righthand') {
  const resolver = new BlockModelResolver(assets), name = shortName(item.id)
  const definition = await assets.getJSON('items/' + name + '.json')
  const defs = resolveItemModelDef(definition?.model, [], context, item)
  // 原版三叉戟在手中使用专用立体模型，背包/展示框仍使用平面图标。
  const trident = name === 'trident' && (!defs.length || defs[0].special?.type === 'minecraft:trident')
  let object
  if (trident) {
    const map = await assets.getTexture('entity/trident/trident')
    const mesh = quadsToEntityMesh(compileModel(EQUIPMENT_MODELS.Trident), new THREE.MeshLambertMaterial({ map }))
    // ItemTransform 在 display 之后施加 T(-.5,-.5,-.5)；额外 -1.5 抵消实体编译器的脚底基准。
    mesh.geometry.translate(-.5, -2, -.5); mesh.geometry.computeVertexNormals()
    object = new THREE.Group(); object.add(mesh)
  } else object = await buildFrameItem(item, resolver, assets, context)
  if (!object) return null
  const model = await resolver.loadModel(defs[0]?.path || 'item/' + (trident ? 'trident_in_hand' : name))
  const transform = model?.display?.[context] || (context === 'thirdperson_lefthand' ? model?.display?.thirdperson_righthand : null) || {}
  const rotation = [...(transform.rotation || [0, 0, 0])], translation = [...(transform.translation || [0, 0, 0])]
  if (context === 'thirdperson_lefthand') { rotation[1] *= -1; rotation[2] *= -1; translation[0] *= -1 }
  object.scale.fromArray(transform.scale || [1, 1, 1])
  object.quaternion.copy(fixedRotQuaternion(rotation)); object.position.fromArray(translation).multiplyScalar(1 / 16)
  if (name.startsWith('leather_') || name === 'wolf_armor') {
    const color = equipmentDye(item)
    if (object.children[0]?.material && color != null) object.children[0].material.color.setHex(color)
    if (object.children[1]?.material) object.children[1].material.color.setHex(0xffffff)
  }
  // 原版 generated 物品有 1 像素厚的边缘；手持时不能退化成侧面看不见的纸片。
  for (const mesh of [...object.children]) if (mesh.isMesh && mesh.geometry.attributes.position.count === 4) extrudeHeldSprite(mesh)
  return object
}

function extrudeHeldSprite(mesh) {
  const img = mesh.material.map?.image
  if (!img || typeof document === 'undefined') return
  const canvas = document.createElement('canvas'); canvas.width = img.width; canvas.height = img.height
  const ctx = canvas.getContext('2d', { willReadFrequently: true }); ctx.drawImage(img, 0, 0)
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height), w = canvas.width, h = canvas.height
  const opaque = (x, y) => x >= 0 && x < w && y >= 0 && y < h && data[(y * w + x) * 4 + 3] >= 128
  const points = [], uv = [], indices = []
  const face = (corners, x, y) => { const i = points.length / 3; corners.forEach(v => { points.push(...v); uv.push((x + .5) / w, (y + .5) / h) }); indices.push(i, i + 1, i + 2, i, i + 2, i + 3) }
  const z = 1 / 32
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (opaque(x, y)) {
    const l = x / w - .5, r = (x + 1) / w - .5, t = .5 - y / h, b = .5 - (y + 1) / h
    if (!opaque(x - 1, y)) face([[l, b, -z], [l, b, z], [l, t, z], [l, t, -z]], x, y)
    if (!opaque(x + 1, y)) face([[r, b, z], [r, b, -z], [r, t, -z], [r, t, z]], x, y)
    if (!opaque(x, y - 1)) face([[l, t, z], [r, t, z], [r, t, -z], [l, t, -z]], x, y)
    if (!opaque(x, y + 1)) face([[l, b, -z], [r, b, -z], [r, b, z], [l, b, z]], x, y)
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3)); geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2)); geometry.setIndex(indices); geometry.computeVertexNormals()
  const edges = new THREE.Mesh(geometry, mesh.material), back = new THREE.Mesh(mesh.geometry.clone(), mesh.material)
  mesh.position.z += z; back.position.z = -2 * z; edges.position.z = -z
  mesh.add(edges, back)
}

export async function buildItemPreview(item, assets) {
  const model = await buildFrameItem(item, new BlockModelResolver(assets), assets)
  if (!model) return null
  const root = new THREE.Group()
  root.rotation.y = Math.PI
  if (model.userData.fixedRot) model.quaternion.copy(model.userData.fixedRot)
  if (model.userData.fixedTrans) model.position.fromArray(model.userData.fixedTrans).multiplyScalar(.5)
  root.add(model)
  return root
}

// Inventory thumbnails use GUI transforms, without item-frame scaling or sprite extrusion.
function guiItemTint(tint) {
  if (tint?.type === 'minecraft:constant' && Number.isFinite(tint.value)) return tint.value & 0xffffff
  // Use the same default grass tint as the schematic renderer (no biome data).
  if (tint?.type === 'minecraft:grass') return 0x7cbd6b
  return Number.isFinite(tint?.default) ? tint.default & 0xffffff : 0xffffff
}

export async function buildGuiItem(item, assets) {
  const resolver = new BlockModelResolver(assets), name = shortName(item.id)
  const definition = await assets.getJSON('items/' + name + '.json')
  const defs = resolveItemModelDef(definition?.model, [], 'gui', item)
  const object = await buildFrameItem(item, resolver, assets, 'gui')
  if (!object) return null
  const model = await resolver.loadModel(defs[0]?.path || 'item/' + name)
  const transform = model?.display?.gui || (model ? {} : { rotation: [30, 225, 0], scale: [.625, .625, .625] })
  object.scale.fromArray(transform.scale || [1, 1, 1])
  object.quaternion.copy(fixedRotQuaternion(transform.rotation))
  object.position.fromArray(transform.translation || [0, 0, 0]).multiplyScalar(1 / 16)
  object.traverse(o => { if (o.isMesh) o.geometry.computeVertexNormals() })
  return object
}

// 盔甲架的一个立方体部件：按原版 ModelPart.Cuboid 的 auto-UV 布局生成各面贴图。
// from/to 用「模型像素」坐标（1 像素 = 1/16 方块，世界 Y 向上，脚底 y=0）；
// texU/texV 为该部件在 64×64 贴图里的 UV 原点。原版实体模型 Y 轴向下，
// 故 up/down 面的 UV 互换（世界 up = 实体 down）。
function cuboidElement(from, to, texU, texV) {
  const dx = to[0] - from[0]
  const dy = to[1] - from[1]
  const dz = to[2] - from[2]
  const f = (u0, v0, u1, v1) => ({ uv: [u0, v0, u1, v1], texture: '#all' })
  return {
    from,
    to,
    faces: {
      up: f(texU + dz + dx, texV, texU + dz, texV + dz), // 实体 down
      down: f(texU + dz + dx, texV + dz, texU + dz + 2 * dx, texV), // 实体 up
      west: f(texU + dz, texV + dz + dy, texU, texV + dz),
      north: f(texU + dz + dx, texV + dz + dy, texU + dz, texV + dz),
      east: f(texU + dz + dx + dz, texV + dz + dy, texU + dz + dx, texV + dz),
      south: f(texU + dz + dx + dz + dx, texV + dz + dy, texU + dz + dx + dz, texV + dz),
    },
  }
}

// 盔甲架使用原版骨骼、默认姿态和 NBT Pose；装备与木架共用姿态。
async function buildArmorStand(entity, assets) {
  const nbt = entity.nbt || {}, model = structuredClone(EQUIPMENT_MODELS.ArmorStand)
  const group = new THREE.Group()
  const place = createMobPlacement(group, 'armor_stand', entity, { scale: 1, modelScale: 1 })
  if (!nbt.ShowArms) { model.parts.left_arm.cuboids = []; model.parts.right_arm.cuboids = [] }
  if (nbt.NoBasePlate) model.parts.base_plate.cuboids = []
  const tex = await assets.getTexture('entity/armorstand/armorstand')
  const body = createEntityRig(model, new THREE.MeshLambertMaterial({ map: tex, alphaTest: .1, side: THREE.DoubleSide }))
  body.geometry.computeVertexNormals(); body.name = 'body'; body.userData.model = model
  body.userData.updateAnimation = () => { applyArmorStandPose(body, nbt, entity.rotation?.[0]); place(body) }
  body.userData.updateAnimation(0)
  group.add(body)
  group.position.fromArray(entity.pos)
  if (nbt.Invisible) body.material.visible = false
  await attachEquipment(group, body, entity, assets, buildEquippedItem)
  return group
}

// 矿车：逻辑实体位置与模型变换分开，坡轨修正不能移动碰撞箱或乘客。
async function buildMinecart(entity, id, assets, data) {
  const group = new THREE.Group()
  group.position.fromArray(entity.pos)
  const visual = new THREE.Group(), pose = minecartRenderPose(entity, data)
  visual.name = 'minecart-model'
  visual.position.fromArray(pose.offset)
  visual.rotation.set(0, pose.yaw, pose.pitch, 'YXZ')
  group.add(visual)

  const model = ENTITY_MODELS.MinecartEntityModel
  const tex = await assets.getTexture('entity/minecart/minecart')
  const bodyMat = tex
    ? new THREE.MeshLambertMaterial({ map: tex, alphaTest: 0.5, side: THREE.DoubleSide, flatShading: true })
    : new THREE.MeshLambertMaterial({ color: 0x7a7a7a })
  const body = createEntityModelMesh(model, bodyMat)
  // compileModel 将 Y/Z 翻转且抬高 24/16；还原到原版 scale(-1,-1,1) 的模型坐标。
  // 0.375 的渲染抬高已放到旋转前，不能合并进这里的局部偏移。
  body.name = 'minecart-body'
  body.position.y = -24 / 16
  body.rotation.y = Math.PI
  visual.add(body)

  // 内容方块（漏斗/箱子/熔炉/TNT/命令方块/刷怪笼）。原版缩放 DISPLAY_BLOCK_SCALE=0.75，
  // 并按 displayOffset 上下偏移（chest=8 最高、hopper=1 最低、其余默认 6），
  // 缩放后 translate(-0.5,(offset-8)/16,0.5)，再绕 Y 转 90°。
  const resolver = new BlockModelResolver(assets)
  let contentName = null
  let contentProps = {}
  let contentOffset = 6
  if (id === 'hopper_minecart') { contentName = 'minecraft:hopper'; contentProps = { facing: 'down', enabled: 'true' }; contentOffset = 1 }
  else if (id === 'chest_minecart') { contentName = 'minecraft:chest'; contentProps = { type: 'single', facing: 'north' }; contentOffset = 8 }
  else if (id === 'furnace_minecart') { contentName = 'minecraft:furnace'; contentProps = { facing: 'north', lit: 'false' } }
  else if (id === 'tnt_minecart') { contentName = 'minecraft:tnt'; contentProps = {} }
  else if (id === 'command_block_minecart') { contentName = 'minecraft:command_block'; contentProps = { conditional: 'false', facing: 'up' } }
  else if (id === 'spawner_minecart') { contentName = 'minecraft:spawner'; contentProps = {} }
  if (contentName) {
    const baked = await resolver.resolve(contentName, contentProps)
    if (baked && baked.quads && baked.quads.length) {
      const texKeys = [...new Set(baked.quads.map((q) => q.texKey))]
      const mats = new Map()
      await Promise.all(
        texKeys.map(async (tk) => {
          const tex = await assets.getTexture(tk)
          if (tex) mats.set(tk, new THREE.MeshLambertMaterial({ map: tex, alphaTest: 0.5, flatShading: true }))
        }),
      )
      const content = quadsToMesh(baked.quads, [-0.5, -0.5, -0.5], (tk) => mats.get(tk))
      content.name = 'minecart-contents'
      content.scale.setScalar(0.75)
      content.rotation.y = Math.PI / 2
      content.position.y = 0.75 * (0.5 + (contentOffset - 8) / 16)
      visual.add(content)
    }
  }

  return group
}

// ---------------------------------------------------------------------------
// 生物实体：用 vanilla 实体模型 + 真实皮肤贴图渲染。
// 模型数据由 scripts/parse-entity-models.mjs 从原版反编译源码自动生成。
// 复刻 vanilla ModelPart.Cuboid 的 UV 布局与 ModelPart 的变换约定。

// 铜傀儡雕像：BER 的四套原版姿势，按游戏尺寸绘制，模型原点位于方块底部。
// 返回的 mesh 前向为 +z；朝向与氧化程度由实例提供。
export function buildCopperGolemStatueMesh(tex, pose = 'standing') {
  const model = EXTRA_MODELS['CopperStatue_' + pose] || EXTRA_MODELS.CopperStatue_standing
  if (!model || !tex) return null
  const mat = new THREE.MeshLambertMaterial({ map: tex, alphaTest: 0.5, side: THREE.DoubleSide, flatShading: true })
  const mesh = createEntityModelMesh(model, mat)
  return mesh
}

// 生物层的材质/动画统一入口，主体与所有 feature layer 共享游戏时间。
async function buildMob(entity, id, assets, data) {
  const appearance = getMobAppearance(entity, id, data)
  // Independent feature textures can load together. Attach them afterwards in
  // their original order so material/layer ordering does not depend on I/O.
  const textures = appearance?.model ? await Promise.all([
    assets.getTexture(appearance.texture),
    ...appearance.layers.map(layer => assets.getTexture(layer.texture)),
  ]) : []
  const tex = textures[0]
  if (!appearance?.model || !tex) return buildMobFallback(entity, id)
  const { model, tint, layers, state } = appearance
  const group = new THREE.Group()
  const place = createMobPlacement(group, id, state, appearance, data)
  const startTime = performance.now()
  const animated = IDLE_ANIMATED_MOBS.has(id)
  const attach = (definition, sourceTexture) => {
    const mode = definition.mode || 'cutout'
    const glowing = ['eyes', 'emissive', 'swirl', 'wind'].includes(mode) || (definition.name === 'body' && ['glow_squid', 'vex', 'allay'].includes(id))
    const transparent = mode !== 'cutout'
    const map = definition.offset ? sourceTexture.clone() : sourceTexture
    if (definition.offset) { map.wrapS = map.wrapT = THREE.RepeatWrapping; map.needsUpdate = true }
    const Material = glowing ? THREE.MeshBasicMaterial : THREE.MeshLambertMaterial
    const material = new Material({
      map, color: definition.tint ?? 0xffffff,
      alphaTest: transparent ? 0.1 : 0.5,
      side: THREE.DoubleSide, transparent, forceSinglePass: true,
      depthWrite: !['eyes', 'emissive'].includes(mode),
      blending: ['swirl', 'eyes'].includes(mode) ? THREE.AdditiveBlending : THREE.NormalBlending,
      polygonOffset: definition.name !== 'body' && !['wind', 'swirl', 'translucent'].includes(mode),
      polygonOffsetFactor: -1, polygonOffsetUnits: -1,
      ...(!glowing ? { flatShading: true } : {}),
    })
    // EnergySwirlOverlayFeatureRenderer 的 vertex RGB=(0.5,0.5,0.5)。
    if (mode === 'swirl') material.color.setRGB(0.5, 0.5, 0.5)
    const mesh = createEntityRig(definition.model, material)
    mesh.name = definition.name
    mesh.renderOrder = definition.renderOrder || 0
    const sort = ['wind', 'translucent', 'swirl'].includes(mode) ? sortTransparentFaces(mesh) : null
    const update = age => {
      mesh.userData.resetPose()
      applyIdlePose(mesh.userData.parts, id, state, age)
      applyBabyPose(mesh, id, state.nbt || {})
      place(mesh, age)
      if (definition.offset) map.offset.fromArray(definition.offset(age))
      if (definition.opacity) material.opacity = definition.opacity(age)
      if (definition.animatedTint) material.color.setHex(definition.animatedTint(age))
    }
    mesh.userData.updateAnimation = update
    update(0)
    mesh.onBeforeRender = (_renderer, _scene, camera) => {
      if (animated || definition.offset || definition.opacity || definition.animatedTint) {
        // 检查页可提供统一的动画时间，以便暂停后仍能旋转模型、切换状态。
        mesh.userData.updateAnimation(mesh.userData.animationAge ?? (performance.now() - startTime) / 50)
        mesh.updateMatrixWorld(true)
        mesh.skeleton.update()
      }
      if (sort) sort(camera)
    }
    group.add(mesh)
    return mesh
  }
  const body = attach({ name: 'body', model, tint, mode: appearance.mode }, tex)
  body.userData.model = model
  for (const [index, layer] of layers.entries()) {
    const layerTex = textures[index + 1]
    if (layerTex) attach(layer, layerTex)
  }
  await attachMobBlocks(body, id, state, assets)
  await attachEquipment(group, body, entity, assets, buildEquippedItem)
  group.position.fromArray(entity.pos)
  group.userData.mobId = id
  group.userData.appearance = appearance
  return group
}

// 原版 MooshroomMushroom / SnowGolemPumpkin feature。复用方块解析器，资源包同样生效。
async function attachMobBlocks(body, id, state, assets) {
  const n = state.nbt || {}
  if (id === 'sulfur_cube' && state.containedBlock && typeof assets.getJSON === 'function') {
    const stack = state.containedBlock, resolver = new BlockModelResolver(assets)
    const properties = stack.components?.['minecraft:block_state'] || stack.components?.block_state || {}
    const baked = await resolver.resolve(stack.id, properties)
    if (!baked?.quads?.length) return
    const materials = new Map()
    for (const key of new Set(baked.quads.map(q => q.texKey))) {
      const map = await assets.getTexture(key)
      if (map) materials.set(key, new THREE.MeshLambertMaterial({ map, alphaTest: .5, flatShading: true, side: THREE.DoubleSide }))
    }
    const block = quadsToMesh(baked.quads, [-.5, -.5, -.5], key => materials.get(key))
    block.name = 'sulfur_contained_block'
    const small = state.babyModel
    block.scale.setScalar(small ? .5 : 1)
    block.position.y = 1.501 - (small ? 1.24 : .98) + 1 / 16 + .018 * (small ? .5 : 1)
    body.add(block)
    return
  }
  const mushroom = id === 'mooshroom' && !(Number(n.Age) < 0 || n.IsBaby)
  const pumpkin = id === 'snow_golem' && (n.Pumpkin == null || !!n.Pumpkin)
  if ((!mushroom && !pumpkin) || typeof assets.getJSON !== 'function') return
  const resolver = new BlockModelResolver(assets)
  const block = pumpkin ? 'carved_pumpkin' : n.Type === 'brown' ? 'brown_mushroom' : 'red_mushroom'
  const baked = await resolver.resolve('minecraft:' + block, pumpkin ? { facing: 'north' } : {})
  if (!baked?.quads?.length) return
  const mats = new Map()
  await Promise.all([...new Set(baked.quads.map(q => q.texKey))].map(async key => {
    const map = await assets.getTexture(key)
    if (map) mats.set(key, new THREE.MeshLambertMaterial({ map, alphaTest: 0.5, side: THREE.DoubleSide, flatShading: true }))
  }))
  const add = (parent, position, rotation, scale, second = false) => {
    const pivot = new THREE.Group()
    pivot.name = block
    pivot.position.fromArray(position); pivot.rotation.y = rotation * DEG
    const object = quadsToMesh(baked.quads, [-0.5, -0.5, -0.5], key => mats.get(key))
    object.scale.fromArray(scale)
    if (second) { object.position.set(1.6, 0, -9.6); object.rotation.y = -48 * DEG }
    pivot.add(object); parent.add(pivot)
  }
  if (pumpkin) add(body.userData.parts.head, [0, -5.5, 0], 180, [10, -10, -10])
  else {
    add(body.skeleton.bones[0], [3.2, -5.6, 8], -48, [-16, -16, 16])
    add(body.skeleton.bones[0], [3.2, -5.6, 8], 42, [-16, -16, 16], true)
    add(body.userData.parts.head, [0, -11.2, -3.2], -78, [-16, -16, 16])
  }
}

// 兜底：未知生物用纯色通用四足形状
const MOB_COLORS = {
  pig: 0xf2a9a5, cow: 0x5a3a24, sheep: 0xe6e2d8, chicken: 0xf0efe6,
  horse: 0x8a5a2b, donkey: 0x7a6a55, mule: 0x5a4a38, llama: 0xb89a72,
  villager: 0x8a6a4a, wandering_trader: 0x4a6a8a, zombie: 0x5f8f5f,
  skeleton: 0xc8c4bc, creeper: 0x5fbf5f, spider: 0x2a2a2a,
  enderman: 0x1a1a2a, iron_golem: 0xb0a8a0, snow_golem: 0xf0f0f0,
  wolf: 0x8a8a8a, cat: 0xd8b078, rabbit: 0xd8c8b0, fox: 0xd97a2b,
  panda: 0x1a1a1a, polar_bear: 0xf0f0e8, bee: 0xf0c820, frog: 0x5a8a4a,
  goat: 0xe0d0c0, axolotl: 0xf0a0b0, turtle: 0x5a8a5a, dolphin: 0x8a9aa0,
}
function buildMobFallback(entity, id) {
  const group = new THREE.Group()
  const [x, y, z] = entity.pos
  const yaw = Number(entity.rotation?.[0]) || 0
  const mat = new THREE.MeshLambertMaterial({ color: MOB_COLORS[id] || 0xa0806a })
  const add = (cx, cy, cz, w, h, d) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat)
    m.position.set(cx, cy, cz)
    group.add(m)
  }
  add(0, 0.5, 0, 0.6, 0.4, 0.9)
  add(0, 0.6, 0.55, 0.4, 0.35, 0.35)
  for (const [lx, lz] of [[-0.22, -0.3], [-0.22, 0.3], [0.22, -0.3], [0.22, 0.3]]) add(lx, 0.175, lz, 0.15, 0.35, 0.15)
  group.position.set(x, y, z)
  group.rotation.y = -(yaw * Math.PI) / 180
  return group
}

// 船：原版模型与船皮贴图，桨应用 AbstractBoatEntityModel.setPaddleAngles 的静止相位。
async function buildBoat(entity, id, assets) {
  const group = new THREE.Group()
  const [x, y, z] = entity.pos
  const yaw = Number(entity.rotation?.[0]) || 0
  // 类型从实体 id 推断（1.19+ 每种船/筏是独立实体类型，NBT 里不存 Type）：
  // oak_boat / oak_chest_boat / bamboo_raft / bamboo_chest_raft -> 木材类型
  const type =
    id.replace(/_chest_boat$/, '').replace(/_chest_raft$/, '').replace(/_boat$/, '').replace(/_raft$/, '') ||
    String(entity.nbt?.Type || 'oak').replace(/^minecraft:/, '')
  const isChest = id.includes('_chest_')
  const isRaft = id.includes('_raft')

  // 船体：BoatEntityModel（船底 + 四壁 + 双桨）/ RaftModel（平底木筏 + 双桨）+ 船皮贴图
  const model = structuredClone(isRaft ? EXTRA_MODELS.RaftModel : ENTITY_MODELS.BoatEntityModel)
  // 未划船时 paddleAngle=0；setAngles 仍会覆盖绑定姿态的 pitch/yaw，roll 保留 π/16。
  // 只编译绑定姿态会让双桨横着伸出、桨叶像竖板；普通船和竹筏使用同一公式。
  const paddlePitch = (-Math.PI / 3 + -Math.PI / 12) / 2
  const paddleYaw = Math.sin(1) * Math.PI / 4
  for (const [name, right] of [['left_paddle', false], ['right_paddle', true]]) {
    model.parts[name].rot[0] = paddlePitch
    model.parts[name].rot[1] = right ? Math.PI - paddleYaw : paddleYaw
  }
  if (isChest) {
    // 原版 BoatModel / RaftModel 的箱子属于船模型，使用专用 128×128 贴图。
    // 木筏甲板比普通船的内底高 5.1 像素，三个箱子部件也随之抬高。
    model.h = 128
    for (const [name, pivot, size, v] of [
      ['chest_bottom', [-2, -5, -6], [12, 8, 12], 76],
      ['chest_lid', [-2, -9, -6], [12, 4, 12], 59],
      ['chest_lock', [-1, -6, -1], [2, 4, 1], 59],
    ]) {
      if (isRaft) pivot[1] -= 5.1
      model.parts[name] = {
        pivot, rot: [0, -Math.PI / 2, 0],
        cuboids: [{ u: 0, v, x: 0, y: 0, z: 0, dx: size[0], dy: size[1], dz: size[2] }],
        children: {},
      }
    }
  }
  const tex = await assets.getTexture(`entity/${isChest ? 'chest_boat' : 'boat'}/${type}`)
  const hullMat = tex
    ? new THREE.MeshLambertMaterial({ map: tex, alphaTest: 0.5, side: THREE.DoubleSide, flatShading: true })
    : new THREE.MeshLambertMaterial({ color: 0x8a6a45 })
  const hull = createEntityModelMesh(model, hullMat)
  // AbstractBoatRenderer 在实体 Pos 上方 0.375 格绘制模型原点。
  // compileModel 已包含 +24/16 的 Y 基准，因此只需抵消该基准，再加原版位移。
  // 不能按船体几何中心估算吃水线，否则普通船和竹筏都会额外下沉 0.28125 格。
  hull.position.set(0, 0.375 - 24 / 16, 0)
  group.add(hull)

  group.position.set(x, y, z)
  // 船模型长度沿 X（front 在 +x），实体 yaw 0=南(+z)，故绕 Y 转 -(yaw+90°)
  group.rotation.y = -((yaw + 90) * Math.PI) / 180
  return group
}
