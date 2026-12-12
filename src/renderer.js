// Three.js 渲染器：把解析出的方块数据渲染成合并的几何体。
// 隐藏面剔除、按贴图分组等纯逻辑在 geometry.js 中，这里只负责 WebGL 部分。
// 同时负责：相机（轨道 + WASD 移动）、坐标轴与尺寸标注。

import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { fluidOfEntry, fluidHeight } from './geometry.js'
import { buildEntityMesh, buildCopperGolemStatueMesh, repairItemFrameBodies } from './entities.js'
import { bakeModel } from './modelBaker.js'
import { addBlockEffects, portalMaterial, animateObject } from './blockEffects.js'
import { addMovingPistons } from './movingPistons.js'
import { setEntityHitboxesVisible } from './entityHitboxes.js'
import { isAssetTexture } from './assets.js'
import { batchItemFrames, updateFrameBatches, freezeStaticObject } from './frameBatches.js'
import { collectSceneResources } from './sceneResources.js'
import { createBlockChunkIndex, buildBlockChunk, planBlockChunkUpdate } from './blockChunks.js'
import { CompactFaceMesh } from './compactFaceMesh.js'
import { enableSpatialFaces } from './spatialFaces.js'
import { installSignDrawBatches } from './signDrawBatches.js'
import { throwIfAborted, withAbort } from './loadingTask.js'
import { GeometryReceiver } from './geometryReceiver.js'
import { GPUUpload } from './gpuUpload.js'
import { mergeTranslucentBlocks, TRANSLUCENT_ALPHA_TEST } from './translucentBlocks.js'
import { markBlockObject, setBlockFaceKeys } from './selectionSources.js'
import { createHeadTextureLoader } from './headTextures.js'

function disposePrivateTexture(texture) {
  if (texture && !isAssetTexture(texture)) texture.dispose()
}

function disposeBlockObjects(group, disposeTextures = false, disposeMaterials = true, disposed = new Set()) {
  const disposeOnce = resource => {
    if (!resource || disposed.has(resource)) return
    disposed.add(resource)
    resource.dispose()
  }
  for (const child of [...group.children]) {
    group.remove(child)
    child.traverse(object => {
      disposeOnce(object.geometry)
      for (const material of [object.material].flat()) {
        if (!material) continue
        if (!disposeMaterials && !material.userData.privateBlockMaterial) continue
        if (disposeTextures && !isAssetTexture(material.map)) disposeOnce(material.map)
        disposeOnce(material)
      }
    })
  }
  return disposed
}

const MOVE_KEYS = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'ShiftLeft', 'ShiftRight']
const LAYER_GROUPS = ['entitiesGroup', 'signsGroup', 'headsGroup', 'bannersGroup', 'statuesGroup', 'potsGroup']
const PERSPECTIVE_FOV = 60

// 墙上告示牌的 facing -> 方向向量（文字朝向）
const SIGN_FACING = { north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0] }

// 染料颜色（DyeColor -> 十六进制）：告示牌文字、旗帜底色/图案共用
const DYE_COLORS = {
  white: '#ffffff', orange: '#ff681f', magenta: '#c74ebd', light_blue: '#3ab3da',
  yellow: '#fed83d', lime: '#80c71f', pink: '#f38baa', gray: '#474f52',
  light_gray: '#9d9d97', cyan: '#169c9c', purple: '#8932b8', blue: '#3c44aa',
  brown: '#835432', green: '#5e7c16', red: '#b02e26', black: '#000000',
}

// 墙上旗帜 facing -> 旗面朝向角（three.js 的 rotation.y，逆时针为正）
const BANNER_FACING_Y = { north: 180, south: 0, east: 90, west: -90 }

// 陶片物品 ID -> 陶片图案贴图。minecraft:skull_pottery_sherd -> entity/decorated_pot/skull_pottery_pattern；
// 无陶片（如 minecraft:brick，或空）返回 null，用空白侧贴图 decorated_pot_side。
function potPatternTexture(sherdId) {
  const id = (sherdId || '').replace(/^minecraft:/, '')
  if (!id.endsWith('_pottery_sherd')) return null
  return 'entity/decorated_pot/' + id.replace(/_pottery_sherd$/, '_pottery_pattern')
}

// 旗帜旗面几何，UV v=0 在上（MC 约定，配合 flipY=false 贴图）。
// 原版 BannerFlagModel 的旗面 cuboid 是 20×40×1、texOffs(0,0)、贴图 64×64，即只采样
// 贴图左上角 u=0..20、v=0..40 的旗面区域（贴图右侧 22px 是旗面侧边的阴影，不属于正面）。
// 尺寸上原版 BannerRenderer 有 MODEL_SCALE=(2/3,−2/3,−2/3)：20×40 模型单位 ×2/3 ÷16
// = 20/24 × 40/24 格 ≈ 0.833×1.667 格（不是 1.25×2.5）。
function bannerFlagGeometry() {
  const geo = new THREE.BufferGeometry()
  const hw = 5 / 12 // 20/24 的一半
  const hh = 5 / 6 // 40/24 的一半
  const U = 20 / 64
  const V = 40 / 64
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    -hw, hh, 0, hw, hh, 0, -hw, -hh, 0, hw, -hh, 0,
  ]), 3))
  geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([
    0, 0, U, 0, 0, V, U, V,
  ]), 2))
  geo.setIndex([0, 2, 1, 1, 2, 3]) // 法线 +z
  return geo
}
const BANNER_FLAG_GEO = bannerFlagGeometry()

// 装饰罐四个侧面（原版 DecoratedPotRenderer.createSidesLayer）。
// 罐体 14×16（x/z 1..15、y 0..16），四个面贴在罐体外侧；贴图 16×16，只采样 u=1..15 的
// 14px 内容（左右各留 1px 边框），图案正立（v=0 在上）。原版里这四个面由同一个「北面」
// 立方体 (0,0,0)-(14,16,0) 经不同 PartPose 旋转/平移得到，这里按推导出的世界坐标与 UV
// 直接构造，法线显式朝外（配合 side=DoubleSide 与 flatShading）。
const POT_SIDE_GEO = (() => {
  const hx = 7 / 16 // 半宽（14px / 2）
  const hy = 0.5 // 半高（16px / 2）
  const s = 1 / 16 // 1px（贴图内容 u 从 1px 到 15px）
  const mk = (corners, nx, ny, nz) => {
    // corners: 4 项 [x, y, z, u, v]，坐标为「以方块中心为原点」（x/z 中心 0、y 中心 0）
    const pos = new Float32Array(12)
    const uv = new Float32Array(8)
    const nrm = new Float32Array(12)
    for (let i = 0; i < 4; i++) {
      const c = corners[i]
      pos[i * 3] = c[0]; pos[i * 3 + 1] = c[1]; pos[i * 3 + 2] = c[2]
      uv[i * 2] = c[3]; uv[i * 2 + 1] = c[4]
      nrm[i * 3] = nx; nrm[i * 3 + 1] = ny; nrm[i * 3 + 2] = nz
    }
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2))
    g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3))
    g.setIndex([0, 1, 2, 2, 1, 3])
    return g
  }
  return [
    mk([[-hx, hy, hx, 1 * s, 0], [hx, hy, hx, 15 * s, 0], [-hx, -hy, hx, 1 * s, 1], [hx, -hy, hx, 15 * s, 1]], 0, 0, 1), // front（+z）
    mk([[hx, hy, -hx, 1 * s, 0], [-hx, hy, -hx, 15 * s, 0], [hx, -hy, -hx, 1 * s, 1], [-hx, -hy, -hx, 15 * s, 1]], 0, 0, -1), // back（-z）
    mk([[-hx, hy, hx, 15 * s, 0], [-hx, hy, -hx, 1 * s, 0], [-hx, -hy, hx, 15 * s, 1], [-hx, -hy, -hx, 1 * s, 1]], -1, 0, 0), // left（-x）
    mk([[hx, hy, -hx, 15 * s, 0], [hx, hy, hx, 1 * s, 0], [hx, -hy, -hx, 15 * s, 1], [hx, -hy, hx, 1 * s, 1]], 1, 0, 0), // right（+x）
  ]
})()

// 玩家头颅模型（皮肤 64×64 布局）。与 vanilla HeadModel 一致：底层头 + 帽子层
// （第二层，UV 在皮肤头部区域的第二列 +32，比底层稍大 0.25 像素）。帽子层透明处
// 由 alphaTest 裁掉，无帽子的皮肤自然只显示底层。
const HEAD_MODEL = {
  textures: { all: 'head' },
  elements: [
    { // 底层头
      from: [4, 4, 4], to: [12, 12, 12],
      faces: {
        up: { uv: [8, 0, 16, 8], texture: '#all' },
        down: { uv: [16, 0, 24, 8], texture: '#all' },
        east: { uv: [0, 8, 8, 16], texture: '#all' },
        south: { uv: [8, 8, 16, 16], texture: '#all' },
        west: { uv: [16, 8, 24, 16], texture: '#all' },
        north: { uv: [24, 8, 32, 16], texture: '#all' },
      },
    },
    { // 帽子层（第二层，稍大 0.25）
      from: [3.75, 3.75, 3.75], to: [12.25, 12.25, 12.25],
      faces: {
        up: { uv: [40, 0, 48, 8], texture: '#all' },
        down: { uv: [48, 0, 56, 8], texture: '#all' },
        east: { uv: [32, 8, 40, 16], texture: '#all' },
        south: { uv: [40, 8, 48, 16], texture: '#all' },
        west: { uv: [48, 8, 56, 16], texture: '#all' },
        north: { uv: [56, 8, 64, 16], texture: '#all' },
      },
    },
  ],
}
const HEAD_FACING_Y = { north: 180, south: 0, east: -90, west: 90 }

// 把 bakeModel 的一组 quad 转成单一材质 BufferGeometry
function quadsToHeadGeometry(quads) {
  const n = quads.length
  const positions = new Float32Array(n * 12)
  const uvs = new Float32Array(n * 8)
  const normals = new Float32Array(n * 12)
  const indices = new Uint32Array(n * 6)
  for (let i = 0; i < n; i++) {
    const q = quads[i]
    for (let k = 0; k < 4; k++) {
      positions[i * 12 + k * 3] = q.verts[k][0]
      positions[i * 12 + k * 3 + 1] = q.verts[k][1]
      positions[i * 12 + k * 3 + 2] = q.verts[k][2]
      uvs[i * 8 + k * 2] = q.uvs[k][0]
      uvs[i * 8 + k * 2 + 1] = q.uvs[k][1]
      normals[i * 12 + k * 3] = q.normal[0]
      normals[i * 12 + k * 3 + 1] = q.normal[1]
      normals[i * 12 + k * 3 + 2] = q.normal[2]
    }
    // 与方块渲染（geometry.js writeFace）相同三角化：0,1,2 + 2,1,3
    indices[i * 6] = i * 4
    indices[i * 6 + 1] = i * 4 + 1
    indices[i * 6 + 2] = i * 4 + 2
    indices[i * 6 + 3] = i * 4 + 2
    indices[i * 6 + 4] = i * 4 + 1
    indices[i * 6 + 5] = i * 4 + 3
  }
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3))
  geo.setIndex(new THREE.BufferAttribute(indices, 1))
  return geo
}

// 红石粉按信号强度染色（复刻原版 RedstoneWireBlock 的渐变：越高越亮，越低越深）
function redstoneTint(power) {
  const f = Math.min(15, Math.max(0, power)) / 15
  const r = f * 0.6 + (f > 0 ? 0.4 : 0.3)
  const g = Math.min(1, Math.max(0, f * f * 0.7 - 0.5))
  const b = Math.min(1, Math.max(0, f * f * 0.6 - 0.7))
  return [r, g, b]
}

// 树叶/藤蔓染色（复刻原版 BlockColors / FoliageColor）：
// 树叶贴图是灰度图，颜色由 tintindex 触发、按树种染色。无生物群系信息时用
// 默认 foliage 绿；云杉/白桦用固定色（这两色从 1.x 起就没变过）。
// 只有用「leaves」父模型（含 tintindex:0）的树叶才染色；杜鹃/白杨等树叶
// 模型是 cube_all（无 tintindex、贴图自带颜色），不能染，否则会二次变色。
const TINTED_LEAVES = new Set([
  'oak_leaves', 'spruce_leaves', 'birch_leaves', 'jungle_leaves', 'acacia_leaves',
  'dark_oak_leaves', 'mangrove_leaves', 'cherry_leaves', 'pale_oak_leaves',
  'vine', // 藤蔓用 foliage 色（原版 FoliageColor）
])
function foliageTint(texKey) {
  const name = texKey.split('/').pop()
  if (!TINTED_LEAVES.has(name)) return null
  if (name === 'spruce_leaves') return 0x619961
  if (name === 'birch_leaves') return 0x80a755
  return 0x48b518
}

// 草类染色（复刻原版 BlockColors / GrassColor）：草方块顶、草/蕨、睡莲、瓜藤等
// 贴图同样是被 tintindex 触发的灰度图，之前只染了树叶没染草，导致草块/草丛显示成灰褐色。
const TINTED_GRASS = new Set([
  'grass_block_top', 'grass_block_side_overlay', 'short_grass',
  'tall_grass_top', 'tall_grass_bottom', 'fern',
  'large_fern_top', 'large_fern_bottom', 'lily_pad',
  'melon_stem', 'pumpkin_stem', 'attached_melon_stem', 'attached_pumpkin_stem',
])
function grassTint(texKey) {
  const name = texKey.split('/').pop()
  if (!TINTED_GRASS.has(name)) return null
  return 0x7cbd6b // 默认草原草绿（无生物群系信息）
}

// 一条坐标轴线：从 origin 沿 (dx,dy,dz) 延伸
function makeAxisLine(origin, dx, dy, dz, color) {
  const geo = new THREE.BufferGeometry().setFromPoints([
    origin,
    new THREE.Vector3(origin.x + dx, origin.y + dy, origin.z + dz),
  ])
  return new THREE.Line(geo, new THREE.LineBasicMaterial({ color }))
}

export class Renderer {
  // 检查页与主预览器共用网格、流体染色和方块实体路径，但不为每张卡片创建 WebGL 上下文。
  // 这里只初始化网格构建方法需要的容器；相机、控件、画布和事件仍由检查页统一管理。
  static async buildBlockPreview(data, assets) {
    const end = assets.beginTextureLoad?.()
    const builder = Object.create(Renderer.prototype)
    // The caller may attach/move this preview later (for example a moving piston).
    builder._freezeStatic = false
    const root = new THREE.Group()
    for (const key of ['group', 'headsGroup', 'bannersGroup', 'statuesGroup', 'potsGroup']) {
      builder[key] = new THREE.Group()
      root.add(builder[key])
    }
    try {
      await builder._buildBlockMeshes(data, assets)
      await builder.renderPlayerHeads(data.heads, assets)
      await builder.renderBanners(data.banners, assets)
      await builder.renderStatues(data.statues, assets)
      await builder.renderDecoratedPots(data.pots, assets)
      // 主预览器共用的旗面/陶罐几何不能被检查卡片的释放操作销毁。
      root.traverse(o => {
        if (o.geometry === BANNER_FLAG_GEO || POT_SIDE_GEO.includes(o.geometry)) o.geometry = o.geometry.clone()
      })
      return root
    } catch (error) {
      disposeBlockObjects(root, false, true, new Set([BANNER_FLAG_GEO, ...POT_SIDE_GEO]))
      throw error
    } finally {
      end?.()
    }
  }

  constructor(container, { orbitOnly = false, pixelRatio = 2, alpha = false, selectable = false } = {}) {
    this.container = container
    this.orbitOnly = orbitOnly
    this.selectable = selectable
    this._active = true
    this._animationFrame = null
    this._animationTimer = null
    this._resourcesDirty = true
    this._needsRender = true
    this.scene = new THREE.Scene()
    this.scene.background = new THREE.Color(0x2a2a2a) // 默认深灰背景
    this._bgColor = 0x2a2a2a
    // 水下雾：复刻原版 WaterFogEnvironment —— 雾色 #050533（深蓝黑）、起始距离 -8 格、终止 96 格。
    // three.js 的 Fog 用 smoothstep 插值（原版是线性），近距离会更淡，故把终止距离缩短到 48 格补偿，
    // 让近处也明显泛蓝、更接近原版观感。
    this._waterFogColor = new THREE.Color(0x050533)
    this._waterFog = new THREE.Fog(this._waterFogColor, -8, 48)
    this._waterSurface = null // Map<方块整数 key -> 该方块内水面世界Y>，用于判断相机是否在水面之下
    this._fogEnabled = true // 水下雾开关
    this._bounds = null

    this.camera = new THREE.PerspectiveCamera(PERSPECTIVE_FOV, 1, 0.1, 1000)
    this.camera.position.set(20, 16, 20)

    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true, alpha })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, pixelRatio))
    this.renderer.outputColorSpace = THREE.SRGBColorSpace
    this._gpuUpload = new GPUUpload(this.renderer, {
      onReady: () => this.requestRender(),
      onError: error => this.onRenderError ? this.onRenderError(error) : console.error(error),
    })
    container.appendChild(this.renderer.domElement)

    this.controls = new OrbitControls(this.camera, this.renderer.domElement)
    this.controls.enableDamping = false // 无惯性
    this.controls.screenSpacePanning = true
    this.controls.addEventListener('change', () => this.requestRender())

    this.scene.add(new THREE.AmbientLight(0xffffff, 0.85))
    const dir = new THREE.DirectionalLight(0xffffff, 0.9)
    dir.position.set(0.6, 1, 0.4)
    this.scene.add(dir)

    this.group = new THREE.Group() // 方块网格
    this.scene.add(this.group)

    this.signsGroup = new THREE.Group() // 告示牌（方块实体）
    this.scene.add(this.signsGroup)

    this.headsGroup = new THREE.Group() // 玩家头颅（用玩家皮肤）
    this.scene.add(this.headsGroup)

    this.bannersGroup = new THREE.Group() // 旗帜旗面（底色 + 图案，每个实例单独绘制）
    this.scene.add(this.bannersGroup)

    this.statuesGroup = new THREE.Group() // 铜傀儡雕像（BER 绘制）
    this.scene.add(this.statuesGroup)

    this.potsGroup = new THREE.Group() // 装饰罐侧面（陶片图案逐实例绘制）
    this.scene.add(this.potsGroup)

    this.entitiesGroup = new THREE.Group() // 实体（矿车、物品展示框等）
    this.scene.add(this.entitiesGroup)

    this.overlay = new THREE.Group() // 坐标轴 + 尺寸标注
    this.scene.add(this.overlay)

    this.regionGroup = new THREE.Group() // 区域线框
    this.scene.add(this.regionGroup)
    this._sceneChanged = () => this.requestRender(true)
    for (const group of [this.group, this.signsGroup, this.headsGroup, this.bannersGroup, this.statuesGroup,
      this.potsGroup, this.entitiesGroup, this.overlay, this.regionGroup]) {
      group.addEventListener('childadded', this._sceneChanged)
      group.addEventListener('childremoved', this._sceneChanged)
    }

    // 移动双模式：orbit（环绕结构中心）/ fly（第一人称飞行）
    this.moveMode = 'orbit'
    this.moveSpeed = 1.0
    this.lookSensitivity = 0.007 // 飞行模式转头灵敏度（rad/px）
    this._yaw = 0
    this._pitch = 0
    this.camera.rotation.order = 'YXZ'
    this.onMoveModeChange = null // 由 main.js 设置，用于同步左侧 UI
    this.onSpeedChange = null
    this.onSensitivityChange = null
    this.onFirstMoveKey = null // WASD 首次按下时回调，切到飞行模式

    // 触摸输入（移动端飞行模式：虚拟摇杆 + 上升/下降按钮）
    this._joy = { x: 0, z: 0 } // 摇杆：x 左右、z 前后（-1..1）
    this._touchVertical = 0 // 上升/下降按钮：+1 / -1 / 0
    this._isTouch = false
    this._touchEl = null

    // WASD 移动
    this.keys = new Set()
    this._lastTime = performance.now()
    this._onKeyDown = (e) => this._key(e, true)
    this._onKeyUp = (e) => this._key(e, false)
    if (!orbitOnly) {
      window.addEventListener('keydown', this._onKeyDown)
      window.addEventListener('keyup', this._onKeyUp)
      this._initFlyControls()
      this._initTouchControls()
    }
    // Embedded previews retain the full OrbitControls interaction (rotate/pan/zoom),
    // including one-finger rotation and two-finger dolly/pan, without flight keys.

    this._onResize = () => this._resize()
    window.addEventListener('resize', this._onResize)
    this._onVisibility = () => {
      if (document.hidden) this._cancelFrame()
      else { this._lastTime = performance.now(); this.requestRender(true) }
    }
    document.addEventListener('visibilitychange', this._onVisibility)
    this._resize()
    this.requestRender(true)
  }

  // 飞行模式的鼠标/滚轮控制（原地转头、右键平移、滚轮调速）
  _initFlyControls() {
    const el = this.renderer.domElement
    el.style.touchAction = 'none' // 触摸拖拽交给指针事件，禁止浏览器滚动/缩放手势
    this._flyDragging = null // null | 'look' | 'pan'
    this._flyLast = { x: 0, y: 0 }

    el.addEventListener('pointerdown', (e) => {
      if (this.moveMode !== 'fly') return
      if (e.button === 0) this._flyDragging = 'look'
      else if (e.button === 2) this._flyDragging = 'pan'
      else return
      this._flyLast = { x: e.clientX, y: e.clientY }
      el.setPointerCapture(e.pointerId)
    })
    el.addEventListener('pointermove', (e) => {
      if (this.moveMode !== 'fly' || !this._flyDragging) return
      const dx = e.clientX - this._flyLast.x
      const dy = e.clientY - this._flyLast.y
      this._flyLast = { x: e.clientX, y: e.clientY }
      if (this._flyDragging === 'look') {
        this._yaw -= dx * this.lookSensitivity
        this._pitch -= dy * this.lookSensitivity
        const max = Math.PI / 2 - 0.001
        this._pitch = Math.max(-max, Math.min(max, this._pitch))
        this._applyFlyRotation()
      } else if (this._flyDragging === 'pan') {
        // 屏幕空间平移：相机与 target 同向平移
        const dist = this.camera.position.distanceTo(this.controls.target)
        const s = dist * 0.0016
        const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 0)
        const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 1)
        const offset = new THREE.Vector3().addScaledVector(right, -dx * s).addScaledVector(up, dy * s)
        this.camera.position.add(offset)
        this.controls.target.add(offset)
      }
      this.requestRender()
    })
    const endDrag = () => { this._flyDragging = null }
    el.addEventListener('pointerup', endDrag)
    el.addEventListener('pointercancel', endDrag)

    el.addEventListener('wheel', (e) => {
      if (this.moveMode !== 'fly') return
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15
      this.moveSpeed = Math.min(20, Math.max(0.1, this.moveSpeed * factor))
      this.onSpeedChange?.(this.moveSpeed)
    }, { passive: false })
  }

  _applyFlyRotation() {
    this.camera.rotation.set(this._pitch, this._yaw, 0)
    this.requestRender()
  }

  // 移动端触摸控制：飞行模式下的虚拟摇杆（左下方）+ 上升/下降按钮（右下方）。
  // 仅触摸设备启用；飞行模式时显示，离开飞行模式隐藏。摇杆偏移映射到
  // 前后/左右移动向量，上升/下降按钮映射到垂直移动。
  _initTouchControls() {
    this._isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0
    const root = document.getElementById('touchControls')
    const joystick = document.getElementById('joystick')
    const knob = document.getElementById('joystickKnob')
    const btnUp = document.getElementById('btnUp')
    const btnDown = document.getElementById('btnDown')
    this._touchEl = root
    if (!this._isTouch || !root || !joystick || !knob || !btnUp || !btnDown) return

    // 摇杆：手指偏移映射到 -1..1 的 (x 左右, z 前后)
    const R = 36 // 摇杆头最大偏移（px）= 底座半径 60 - 摇杆头半径 24
    let activeId = null
    let cx = 0
    let cy = 0
    const reset = () => {
      activeId = null
      knob.style.transform = 'translate(0, 0)'
      this._joy.x = 0
      this._joy.z = 0
    }
    joystick.addEventListener('pointerdown', (e) => {
      e.preventDefault()
      activeId = e.pointerId
      const rect = joystick.getBoundingClientRect()
      cx = rect.left + rect.width / 2
      cy = rect.top + rect.height / 2
      joystick.setPointerCapture(e.pointerId)
    })
    joystick.addEventListener('pointermove', (e) => {
      if (e.pointerId !== activeId) return
      let dx = e.clientX - cx
      let dy = e.clientY - cy
      const len = Math.hypot(dx, dy) || 1
      const k = len > R ? R / len : 1
      dx *= k
      dy *= k
      knob.style.transform = `translate(${dx}px, ${dy}px)`
      this._joy.x = dx / R // 右为正
      this._joy.z = -dy / R // 上（屏幕 -y）为前进
      this.requestRender()
    })
    joystick.addEventListener('pointerup', reset)
    joystick.addEventListener('pointercancel', reset)

    // 上升/下降：按住持续生效，松开归零
    const release = () => {
      this._touchVertical = 0
    }
    btnUp.addEventListener('pointerdown', (e) => {
      e.preventDefault()
      this._touchVertical = 1
      this.requestRender()
    })
    btnDown.addEventListener('pointerdown', (e) => {
      e.preventDefault()
      this._touchVertical = -1
      this.requestRender()
    })
    btnUp.addEventListener('pointerup', release)
    btnUp.addEventListener('pointercancel', release)
    btnUp.addEventListener('pointerleave', release)
    btnDown.addEventListener('pointerup', release)
    btnDown.addEventListener('pointercancel', release)
    btnDown.addEventListener('pointerleave', release)

    this._updateTouchControlsVisibility()
  }

  _updateTouchControlsVisibility() {
    if (this._touchEl) {
      this._touchEl.classList.toggle('visible', this._isTouch && this.moveMode === 'fly')
    }
  }

  _key(e, down) {
    // Dialogs and focused form controls own their keys; keyup must still release movement.
    if (down && (document.querySelector('dialog[open]') || e.target?.isContentEditable || ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON', 'A', 'SUMMARY'].includes(e.target?.tagName))) return
    if (MOVE_KEYS.includes(e.code)) {
      e.preventDefault()
      if (down) {
        this.keys.add(e.code)
        // 第一次按 WASD 时自动从环绕切到飞行模式（main.js 里更新左侧 UI）
        if (this.moveMode === 'orbit') this.onFirstMoveKey?.()
      } else {
        this.keys.delete(e.code)
      }
      this.requestRender()
    }
  }

  _resize() {
    const w = this.container.clientWidth || 1
    const h = this.container.clientHeight || 1
    if (this.camera.isOrthographicCamera) {
      const halfHeight = (this.camera.top - this.camera.bottom) / 2
      this.camera.left = -halfHeight * w / h
      this.camera.right = halfHeight * w / h
    } else {
      this.camera.aspect = w / h
    }
    this.camera.updateProjectionMatrix()
    this.renderer.setSize(w, h)
    this.requestRender()
  }

  requestRender(resourcesChanged = false) {
    this._needsRender = true
    if (resourcesChanged) {
      this._resourcesDirty = true
      this._sceneResourceVersion = (this._sceneResourceVersion || 0) + 1
    }
    this._queueFrame()
  }

  // Hold animation/draw work across parsing and nested asynchronous builders.
  // This does not change the active state owned by visibility/export controls.
  beginSceneUpdate() {
    this._sceneBuildDepth = (this._sceneBuildDepth || 0) + 1
    if (this.renderer) this._cancelFrame()
    let ended = false
    return () => {
      if (ended) return
      ended = true
      if (--this._sceneBuildDepth === 0) this.requestRender(true)
    }
  }

  _queueFrame() {
    // Prototype-only mesh builders and tests have no drawing context or RAF loop.
    if (!this.renderer || this._disposed || !this._active || this._sceneBuildDepth || document.hidden || this._animationFrame != null) return
    if (this._sleeping) { this._lastTime = performance.now(); this._sleeping = false }
    clearTimeout(this._animationTimer)
    this._animationTimer = null
    this._animationFrame = requestAnimationFrame(() => this._animate())
  }

  _cancelFrame() {
    cancelAnimationFrame(this._animationFrame)
    clearTimeout(this._animationTimer)
    this._animationFrame = null
    this._animationTimer = null
  }

  _syncSceneResources(assets = this._assets) {
    if (!this.scene || this._disposed) return
    if (this._resourceAssets && this._resourceAssets !== assets) {
      this._resourceAssets.releaseTextureUsage?.(this)
      this._resourceAssets.trimTextures?.()
    }
    this._assets = assets
    this._resourceAssets = assets
    this._sceneResources = collectSceneResources(this.scene)
    assets?.setTextureUsage?.(this, this._sceneResources.retained, this._sceneResources.active)
    this._resourcesDirty = false
    assets?.trimTextures?.()
  }

  _animate() {
    this._animationFrame = null
    clearTimeout(this._animationTimer)
    this._animationTimer = null
    if (!this._active || this._disposed || this._sceneBuildDepth || document.hidden) return
    const now = performance.now()
    const dt = Math.min((now - this._lastTime) / 1000, 0.1)
    this._lastTime = now
    const requested = this._needsRender
    this._needsRender = false
    if (this._resourcesDirty) this._syncSceneResources()
    const moving = this.keys.size > 0 || (this.moveMode === 'fly' && (this._joy.x !== 0 || this._joy.z !== 0 || this._touchVertical !== 0))
    this._applyMovement(dt)
    const textureChanged = this._assets?.updateAnimations(now / 50, this)
    this._updateUnderwaterFog()
    // 飞行模式下不跑 OrbitControls.update()——它会 lookAt(target) 覆盖掉原地转头的旋转
    const controlsChanged = this.moveMode === 'orbit' && this.controls.update()
    const continuous = moving || this._sceneResources?.animated ||
      (this.moveMode === 'orbit' && (this.controls.autoRotate || (this.controls.enableDamping && controlsChanged)))
    if (requested || moving || controlsChanged || textureChanged || continuous) {
      this.onCameraFrame?.()
      this.renderer.render(this.scene, this.camera)
    }
    if (continuous) this.requestRender()
    else if (this._assets?.hasAnimatedTextures?.(this)) {
      // Minecraft atlas animations change only on integer game ticks. A texture
      // with a longer frame duration may tick without uploading or redrawing.
      this._animationTimer = setTimeout(() => this._queueFrame(), Math.max(1, 50 - performance.now() % 50))
    } else this._sleeping = true
  }

  setActive(active) {
    active = !!active
    if (active === this._active) return
    this._active = active
    this._cancelFrame()
    this.keys.clear()
    if (active) { this._lastTime = performance.now(); this.requestRender(true) }
  }

  dispose() {
    this.setActive(false)
    this._disposed = true
    window.removeEventListener('resize', this._onResize)
    window.removeEventListener('keydown', this._onKeyDown)
    window.removeEventListener('keyup', this._onKeyUp)
    document.removeEventListener('visibilitychange', this._onVisibility)
    this.controls.dispose()
    this.clear(true)
    this._resourceAssets?.releaseTextureUsage?.(this)
    this._resourceAssets?.trimTextures?.()
    this._gpuUpload?.dispose()
    this.renderer.dispose()
    this.renderer.forceContextLoss()
    this.renderer.domElement.remove()
  }

  // 相机浸入水中时蒙上原版的水下雾（深蓝黑 #050533）。复刻原版 Camera.getFluidInCamera：
  // 相机所在方块含水、且相机眼高低于该方块内的水面，才算水下。相机在结构边界外视为不在水下。
  _updateUnderwaterFog() {
    if (!this._fogEnabled || !this._waterSurface || !this._bounds) return
    const cam = this.camera.position
    const lx = Math.floor(cam.x) - this._bounds.minX
    const ly = Math.floor(cam.y) - this._bounds.minY
    const lz = Math.floor(cam.z) - this._bounds.minZ
    let underwater = false
    if (
      lx >= 0 && ly >= 0 && lz >= 0 &&
      lx < this._bounds.width && ly < this._bounds.height && lz < this._bounds.depth
    ) {
      const key = lx + lz * this._bounds.width + ly * (this._bounds.width * this._bounds.depth)
      const surfaceY = this._waterSurface.get(key)
      underwater = surfaceY !== undefined && cam.y < surfaceY
    }
    if (underwater) {
      if (this.scene.fog !== this._waterFog) {
        this.scene.fog = this._waterFog
        this.scene.background = this._waterFogColor
      }
    } else if (this.scene.fog) {
      this.scene.fog = null
      this.scene.background = this._bgColor === 'transparent' ? null : new THREE.Color(this._bgColor)
    }
  }

  _applyMovement(dt) {
    // 键盘 + 触摸（摇杆/上升下降）输入合并判断
    const joyX = this._joy.x
    const joyZ = this._joy.z
    const joyActive = this.moveMode === 'fly' && (joyX !== 0 || joyZ !== 0)
    const touchVert = this.moveMode === 'fly' ? this._touchVertical : 0
    if (this.keys.size === 0 && !joyActive && touchVert === 0) return
    const cam = this.camera.position
    const target = this.controls.target
    const dist = cam.distanceTo(target)

    // 飞行模式：沿视线方向移动（固定世界速度 × 倍率）；环绕模式：沿「相机→目标」方向移动（速度随距离）。
    let forward
    let step
    if (this.moveMode === 'fly') {
      forward = new THREE.Vector3()
      this.camera.getWorldDirection(forward)
      forward.y = 0
      if (forward.lengthSq() < 1e-8) return
      forward.normalize()
      step = 8 * this.moveSpeed * dt // 每秒约 8 格 × 倍率
    } else {
      forward = new THREE.Vector3().subVectors(target, cam)
      forward.y = 0
      if (forward.lengthSq() < 1e-8) return
      forward.normalize()
      step = dist * this.moveSpeed * dt
    }
    const right = new THREE.Vector3().crossVectors(forward, new THREE.Vector3(0, 1, 0)).normalize()

    const move = new THREE.Vector3()
    if (this.keys.has('KeyW')) move.add(forward)
    if (this.keys.has('KeyS')) move.sub(forward)
    if (this.keys.has('KeyD')) move.add(right)
    if (this.keys.has('KeyA')) move.sub(right)
    // 触摸摇杆：z 前后（上=前进）、x 左右（右=右移）
    if (joyZ !== 0) move.addScaledVector(forward, joyZ)
    if (joyX !== 0) move.addScaledVector(right, joyX)

    let vertical = 0
    if (this.keys.has('Space')) vertical += 1
    if (this.keys.has('ShiftLeft') || this.keys.has('ShiftRight')) vertical -= 1
    vertical += touchVert
    if (vertical > 0) {
      cam.y += step
      target.y += step
    } else if (vertical < 0) {
      cam.y -= step
      target.y -= step
    }

    if (move.lengthSq() > 0) {
      move.normalize().multiplyScalar(step)
      cam.add(move)
      target.add(move)
    }
  }

  // 共享资源贴图由 AssetProvider 在资源包失效时统一释放。
  // disposeTextures 只影响网格自己创建的贴图；重建场景保留共享贴图，避免反复上传。
  clear(disposeTextures = false) {
    this.clearBlocks(disposeTextures)
    this.clearSigns()
    this.clearHeads()
    this.clearBanners()
    this.clearStatues()
    this.clearPots()
    this.clearEntities()
    this.clearOverlay()
    this.clearRegionWireframes()
    // 清除水下雾状态（下次载入时重新计算水面）
    this._waterSurface = null
    this._bounds = null
    if (this.scene.fog) {
      this.scene.fog = null
      this.scene.background = this._bgColor === 'transparent' ? null : new THREE.Color(this._bgColor)
    }
    this._syncSceneResources()
  }

  clearBlocks(disposeTextures = false) {
    const disposed = disposeBlockObjects(this.group, disposeTextures)
    for (const part of this._blockState?.parts.values() || []) {
      // An interrupted build may not yet have attached its root to the scene.
      if (part.root.children.length) disposeBlockObjects(part.root, false, false, disposed)
    }
    // A failed asynchronous build may have loaded materials before attaching any
    // mesh. Those still belong to this scene and must also be released.
    for (const material of this._blockState?.materials.values() || []) {
      if (!disposed.has(material)) material.dispose()
    }
    this._blockState = null
    this._gpuUpload?.clear()
    // Render lists retain the last drawn meshes until another draw. A rebuild
    // now defers that draw, so release these references before allocating the
    // replacement buffers (multi-gigabyte schematics otherwise coexist twice).
    this.renderer?.renderLists?.dispose()
    this.requestRender(true)
  }

  clearHeads() {
    this._headRenderJob?.stop?.()
    this._headRenderJob = null
    // Orientations share geometry within this build, but never across viewers.
    disposeBlockObjects(this.headsGroup, true)
  }

  clearSigns() {
    this._releaseSignDrawBatches?.()
    this._releaseSignDrawBatches = null
    // Repeated text shares resources within this scene. Release each only once.
    disposeBlockObjects(this.signsGroup, true)
  }

  clearBanners() {
    const disposed = new Set()
    while (this.bannersGroup.children.length) {
      const child = this.bannersGroup.children[this.bannersGroup.children.length - 1]
      this.bannersGroup.remove(child)
      child.traverse((o) => {
        const mats = Array.isArray(o.material) ? o.material : [o.material]
        mats.forEach((m) => {
          if (m) {
            if (!disposed.has(m.map)) { disposePrivateTexture(m.map); disposed.add(m.map) }
            if (!disposed.has(m)) { m.dispose(); disposed.add(m) }
          }
        })
      })
    }
  }

  clearStatues() {
    while (this.statuesGroup.children.length) {
      const child = this.statuesGroup.children[this.statuesGroup.children.length - 1]
      this.statuesGroup.remove(child)
      child.geometry?.dispose()
      const mats = Array.isArray(child.material) ? child.material : [child.material]
      mats.forEach((m) => {
        if (m) {
          disposePrivateTexture(m.map)
          m.dispose()
        }
      })
    }
  }

  clearPots() {
    while (this.potsGroup.children.length) {
      const child = this.potsGroup.children[this.potsGroup.children.length - 1]
      this.potsGroup.remove(child)
      child.traverse((o) => {
        if (o.geometry) o.geometry.dispose()
        const mats = Array.isArray(o.material) ? o.material : [o.material]
        mats.forEach((m) => {
          if (m) {
            disposePrivateTexture(m.map)
            m.dispose()
          }
        })
      })
    }
  }

  clearEntities() {
    const disposed = new Set()
    const disposeOnce = resource => {
      if (!resource || disposed.has(resource)) return
      disposed.add(resource)
      resource.dispose()
    }
    while (this.entitiesGroup.children.length) {
      const child = this.entitiesGroup.children[this.entitiesGroup.children.length - 1]
      this.entitiesGroup.remove(child)
      child.traverse((o) => {
        if (o.isInstancedMesh) disposeOnce(o)
        disposeOnce(o.geometry)
        const mats = Array.isArray(o.material) ? o.material : [o.material]
        mats.forEach((m) => {
          if (m) {
            if (!isAssetTexture(m.map)) disposeOnce(m.map)
            disposeOnce(m)
          }
        })
      })
    }
  }

  clearOverlay() {
    while (this.overlay.children.length) {
      const c = this.overlay.children[this.overlay.children.length - 1]
      this.overlay.remove(c)
      c.geometry?.dispose()
      const mats = Array.isArray(c.material) ? c.material : [c.material]
      mats.forEach((m) => {
        disposePrivateTexture(m?.map)
        m?.dispose()
      })
    }
  }

  clearRegionWireframes() {
    while (this.regionGroup.children.length) {
      const c = this.regionGroup.children[this.regionGroup.children.length - 1]
      this.regionGroup.remove(c)
      c.geometry?.dispose()
      const mats = Array.isArray(c.material) ? c.material : [c.material]
      mats.forEach((m) => m?.dispose())
    }
  }

  // 渲染实体（矿车、物品展示框等）
  async renderEntities(entities, assets, data, onProgress, options = {}) {
    const signal = options.signal
    throwIfAborted(signal)
    this.clearEntities()
    const job = this._entityRenderJob = {}
    const total = entities?.length || 0
    if (!total) { onProgress?.(1, { completed: 0, total: 0, phase: 'done' }); return }
    const revision = assets.cacheRevision
    const stale = () => signal?.aborted || assets.cacheRevision !== revision || this._entityRenderJob !== job
    // Keep the same concurrency ceiling, but immediately reuse each free slot.
    // A slow skin/model must not hold up the next 50 otherwise-ready entities.
    const meshes = new Array(entities.length)
    const disposed = new WeakSet()
    let repairPending = false
    const retainedResources = () => {
      // Frame templates share geometry/materials. A late cancelled result must
      // not release resources already reused by the replacement scene.
      const retained = new Set()
      this.scene?.traverse(object => {
        if (object.geometry) retained.add(object.geometry)
        if (object.skeleton) retained.add(object.skeleton)
        for (const material of [object.material].flat()) if (material) { retained.add(material); retained.add(material.map) }
      })
      return retained
    }
    const disposeMesh = (root, retained = retainedResources()) => {
      if (!root) return
      const dispose = resource => {
        if (!resource || retained.has(resource) || disposed.has(resource)) return
        disposed.add(resource); resource.dispose()
      }
      root.traverse(object => {
        if (object.isInstancedMesh) dispose(object)
        dispose(object.geometry); dispose(object.skeleton)
        for (const material of [object.material].flat()) if (material) {
          if (!isAssetTexture(material.map)) dispose(material.map)
          dispose(material)
        }
      })
    }
    const discard = () => {
      const retained = retainedResources()
      for (let i = 0; i < meshes.length; i++) {
        disposeMesh(meshes[i], retained)
        if (!repairPending) meshes[i] = null
      }
    }
    let next = 0, completed = 0, reported = -1
    let resume = null, yieldAt = performance.now() + 8
    const progress = phase => {
      if (stale()) return
      const percent = Math.floor(completed / total * 100)
      if (phase !== 'models' || percent !== reported) {
        reported = percent
        onProgress?.(phase === 'done' ? 1 : .95 * completed / total, { completed, total, phase })
      }
    }
    progress('models')
    throwIfAborted(signal)
    try {
      const loading = Promise.all(Array.from({ length: Math.min(50, entities.length) }, async () => {
        while (!stale() && next < entities.length) {
          const i = next++, entity = entities[i]
          try {
            const mesh = await buildEntityMesh(entity, assets, data)
            if (stale()) { disposeMesh(mesh); return }
            meshes[i] = mesh
          } catch (err) {
            if (stale()) return
            console.error('实体渲染失败:', entity.id, err)
            meshes[i] = null
          }
          completed++
          if (stale()) return
          progress('models')
          // Cached models can keep all 50 workers in microtasks for a long time.
          // Share one short yield so input and the real progress text can paint.
          if (!resume && performance.now() >= yieldAt) resume = new Promise(resolve => setTimeout(() => {
            yieldAt = performance.now() + 8
            resume = null
            resolve()
          }, 0))
          if (resume) await resume
        }
      }))
      await withAbort(loading, signal)
      throwIfAborted(signal)
      if (stale()) return
      // A temporary failure can outlast the first shared retry while later workers
      // succeed. Complete those earlier bodies before batching; keep their items.
      progress('finishing')
      throwIfAborted(signal)
      repairPending = true
      const repairing = repairItemFrameBodies(meshes).finally(() => { repairPending = false; if (stale()) discard() })
      await withAbort(repairing, signal)
      throwIfAborted(signal)
      if (stale()) return
      const frames = []
      for (let i = 0; i < meshes.length; i++) {
        if (!meshes[i]) continue
        this._addLayerObject(this.entitiesGroup, meshes[i], entities[i].pos[1])
        const id = entities[i].id?.replace(/^minecraft:/, '')
        if ((id === 'item_frame' || id === 'glow_item_frame') && !entities[i].nbt?.Passengers?.length) frames.push(meshes[i])
      }
      batchItemFrames(this.entitiesGroup, frames)
      setEntityHitboxesVisible(this.entitiesGroup, this.showEntityHitboxes)
      progress('done')
    } finally {
      // In-flight model/repair promises also dispose their late results above.
      if (stale()) discard()
    }
  }

  setEntityHitboxesVisible(visible) {
    this.showEntityHitboxes = !!visible
    setEntityHitboxesVisible(this.entitiesGroup, visible)
    this.requestRender(true)
  }

  // 渲染玩家头颅：加载对应玩家的皮肤，画成 8×8×8 头颅。heads: [{x, y, z, rotation?, facing?, skinUrl}]
  async renderPlayerHeads(heads, assets, options = {}) {
    const signal = options.signal
    throwIfAborted(signal)
    this.clearHeads()
    if (!heads || !heads.length) return
    const job = {}, revision = assets.cacheRevision
    this._headRenderJob = job
    const stale = () => signal?.aborted || this._headRenderJob !== job || assets.cacheRevision !== revision
    const geometries = new Map()
    let textures, completed = 0, reportAt = 0, yieldAt = performance.now() + 8
    const progress = () => {
      if (stale() || !options.onProgress) return
      const now = performance.now()
      if (completed !== 0 && completed !== heads.length && now < reportAt) return
      reportAt = now + 50
      options.onProgress(completed / heads.length, { completed, total: heads.length })
    }
    try {
      textures = options.headPreparation?.take(heads, assets) ?? createHeadTextureLoader(heads, assets, { isCurrent: () => !stale() })
      job.stop = textures.stop
      progress()
      for (const head of heads) {
        throwIfAborted(signal)
        if (stale()) return
        // Fetch distinct skins concurrently, then create meshes/materials in the
        // original order so overlapping heads keep the same opaque draw order.
        const skinTex = await withAbort(textures.get(head), signal)
        throwIfAborted(signal)
        if (stale()) return
        if (skinTex) {
          const yDeg = head.facing ? (HEAD_FACING_Y[head.facing] || 0) : (Number(head.rotation) || 0) * 22.5
          let geometry = geometries.get(yDeg)
          if (!geometry) {
            const quads = bakeModel(HEAD_MODEL, { y: yDeg }, [64, 64]).quads
            geometries.set(yDeg, geometry = quadsToHeadGeometry(quads))
          }
          const mat = new THREE.MeshLambertMaterial({ map: skinTex, alphaTest: 0.5, flatShading: true })
          const mesh = new THREE.Mesh(geometry, mat)
          mesh.position.set(head.x, head.y, head.z)
          markBlockObject(mesh, head.x, head.y, head.z)
          this._addLayerObject(this.headsGroup, mesh, head.y, true)
        }
        completed++
        progress()
        // Warm skin caches must still let input, cancellation and progress paint.
        if (performance.now() >= yieldAt) {
          await withAbort(new Promise(resolve => setTimeout(resolve, 0)), signal)
          throwIfAborted(signal)
          if (stale()) return
          yieldAt = performance.now() + 8
        }
      }
      throwIfAborted(signal)
    } finally {
      textures?.stop()
      if (this._headRenderJob === job) this._headRenderJob = null
    }
  }

  // 相同底色/图案共用一份合成贴图；每面旗帜保留自己的位置和动画相位。
  // banners: [{x, y, z, rotation?, facing?, baseColor, patterns: [{pattern, color}]}]
  async renderBanners(banners, assets, options = {}) {
    const signal = options.signal
    throwIfAborted(signal)
    this.clearBanners()
    if (!banners || !banners.length) return
    const materials = new Map()
    let yieldAt = performance.now() + 8
    for (const b of banners) {
      throwIfAborted(signal)
      const key = JSON.stringify([b.baseColor, (b.patterns || []).map(p => [p.pattern, p.color])])
      let mat = materials.get(key)
      if (!mat) {
        const pending = this._makeBannerTexture(b.baseColor, b.patterns, assets, signal).then(texture => {
          if (signal?.aborted) { disposePrivateTexture(texture); throwIfAborted(signal) }
          return texture
        })
        const tex = await withAbort(pending, signal)
        if (signal?.aborted) { disposePrivateTexture(tex); throwIfAborted(signal) }
        if (!tex) continue
        mat = new THREE.MeshLambertMaterial({ map: tex, alphaTest: 0.5, side: THREE.DoubleSide, flatShading: true })
        materials.set(key, mat)
      }
      const mesh = new THREE.Mesh(BANNER_FLAG_GEO, mat)
      const group = new THREE.Group()
      group.add(mesh)
      if (b.facing) {
        // 墙上旗帜：旗面贴墙（距方块中心 0.375 格、即距墙面 0.125 格），朝向 facing（远离墙）。
        // 旗面（半高 5/6）竖直居中于方块（中心 y≈0.021=1/48）。
        mesh.position.z = -0.375
        group.position.set(b.x + 0.5, b.y + 1 / 48, b.z + 0.5)
        group.rotation.y = ((BANNER_FACING_Y[b.facing] ?? 0) * Math.PI) / 180
      } else {
        // 立地旗帜：旗面绕杆旋转（与告示牌同一条 rotation 公式，顺时针 22.5°/级）。
        // 旗面在杆前 0.0625 格；中心在 y=1（与原版 MODEL_SCALE 2/3 后的旗面 y 8/3..88/3 中心 16px 一致）。
        mesh.position.z = 0.0625
        const rot = Number(b.rotation) || 0
        const a = -22.5 * (rot % 4) - 90 * Math.floor(rot / 4)
        group.position.set(b.x + 0.5, b.y + 1.0, b.z + 0.5)
        group.rotation.y = (a * Math.PI) / 180
      }
      this._addLayerObject(this.bannersGroup, group, b.y)
      markBlockObject(group, b.x, b.y, b.z)
      // BannerFlagBlockModel：旗面绕横杆处轻摆，位置相位由方块坐标决定。
      const resting = mesh.position.clone(), pivot = resting.clone().add(new THREE.Vector3(0, 5 / 6, 0))
      animateObject(mesh, age => {
        const phase = ((b.x * 7 + b.y * 9 + b.z * 13 + age) % 100) / 100
        mesh.rotation.x = (-.0125 + .01 * Math.cos(Math.PI * 2 * phase)) * Math.PI
        mesh.position.copy(resting).sub(pivot).applyAxisAngle(new THREE.Vector3(1, 0, 0), mesh.rotation.x).add(pivot)
      })
      if (performance.now() >= yieldAt) {
        await withAbort(new Promise(resolve => setTimeout(resolve, 0)), signal)
        throwIfAborted(signal)
        yieldAt = performance.now() + 8
      }
    }
  }

  // 渲染铜傀儡雕像（BER 绘制，无 JSON 模型）。statues: [{x, y, z, facing, texKey}]
  async renderStatues(statues, assets, options = {}) {
    const signal = options.signal
    throwIfAborted(signal)
    this.clearStatues()
    if (!statues || !statues.length) return
    for (const s of statues) {
      throwIfAborted(signal)
      const tex = await withAbort(assets.getTexture(s.texKey), signal)
      throwIfAborted(signal)
      if (!tex) continue
      const mesh = buildCopperGolemStatueMesh(tex, s.pose)
      if (!mesh) continue
      mesh.position.set(s.x + 0.5, s.y, s.z + 0.5)
      markBlockObject(mesh, s.x, s.y, s.z)
      mesh.rotation.y = ((BANNER_FACING_Y[s.facing] ?? 0) * Math.PI) / 180
      this._addLayerObject(this.statuesGroup, mesh, s.y, true)
    }
  }

  // 渲染装饰罐的四个侧面（每只罐子的陶片图案可能不同）。
  // pots: [{x, y, z, facing, sherds: {front, back, left, right}}]，sherds 各项为陶片物品 ID 或 null。
  async renderDecoratedPots(pots, assets, options = {}) {
    const signal = options.signal
    throwIfAborted(signal)
    this.clearPots()
    if (!pots || !pots.length) return
    const blankTex = await withAbort(assets.getTexture('entity/decorated_pot/decorated_pot_side'), signal)
    throwIfAborted(signal)
    if (!blankTex) return
    const SIDES = ['front', 'back', 'left', 'right']
    for (const pot of pots) {
      throwIfAborted(signal)
      const group = new THREE.Group()
      try {
        for (let i = 0; i < 4; i++) {
          const pattern = potPatternTexture(pot.sherds && pot.sherds[SIDES[i]])
          const tex = pattern ? await withAbort(assets.getTexture(pattern), signal) : blankTex
          throwIfAborted(signal)
          if (!tex) continue
          const mat = new THREE.MeshLambertMaterial({ map: tex, side: THREE.DoubleSide, flatShading: true })
          group.add(new THREE.Mesh(POT_SIDE_GEO[i], mat))
        }
        group.position.set(pot.x + 0.5, pot.y + 0.5, pot.z + 0.5)
        markBlockObject(group, pot.x, pot.y, pot.z)
        group.rotation.y = ((BANNER_FACING_Y[pot.facing] ?? 0) * Math.PI) / 180
        this._addLayerObject(this.potsGroup, group, pot.y, true)
      } catch (error) {
        // Side geometry and source textures are shared; only these unfinished
        // per-pot materials belong to the interrupted operation.
        group.traverse(object => { for (const material of [object.material].flat()) material?.dispose() })
        throw error
      }
    }
  }

  // 把旗帜底色 + 图案合成到一张 64×64 贴图（底色/图案都用 DyeColor 染色）
  async _makeBannerTexture(baseColor, patterns, assets, signal) {
    throwIfAborted(signal)
    const baseTex = await withAbort(assets.getTexture('entity/banner/base'), signal)
    throwIfAborted(signal)
    if (!baseTex || !baseTex.image) return null
    const canvas = document.createElement('canvas')
    canvas.width = 64
    canvas.height = 64
    const ctx = canvas.getContext('2d')
    const tint = document.createElement('canvas')
    tint.width = 64
    tint.height = 64
    const tctx = tint.getContext('2d')

    const drawTinted = (image, hex) => {
      tctx.clearRect(0, 0, 64, 64)
      tctx.drawImage(image, 0, 0, 64, 64)
      // 原版 BannerRenderer.submitPatternLayer：最终色 = 贴图 × DyeColor.getTextureDiffuseColor()。
      // 图案贴图是灰度（RGB=亮度）+ alpha（掩码）。canvas 的 multiply 会把透明区也填成染料色，
      // 所以乘完再用 destination-in 按原贴图的 alpha 把透明区盖回去（保留灰度明暗 + 掩码）。
      tctx.globalCompositeOperation = 'multiply'
      tctx.fillStyle = hex
      tctx.fillRect(0, 0, 64, 64)
      tctx.globalCompositeOperation = 'destination-in'
      tctx.drawImage(image, 0, 0, 64, 64)
      tctx.globalCompositeOperation = 'source-over'
      ctx.drawImage(tint, 0, 0, 64, 64)
    }

    drawTinted(baseTex.image, DYE_COLORS[baseColor] || '#ffffff')
    for (const p of patterns || []) {
      throwIfAborted(signal)
      const name = (p.pattern || '').replace(/^minecraft:/, '')
      const tex = await withAbort(assets.getTexture('entity/banner/' + name), signal)
      throwIfAborted(signal)
      if (!tex || !tex.image) continue
      drawTinted(tex.image, DYE_COLORS[p.color] || '#ffffff')
    }

    const tex = new THREE.CanvasTexture(canvas)
    tex.colorSpace = THREE.SRGBColorSpace
    tex.magFilter = THREE.NearestFilter
    tex.minFilter = THREE.NearestFilter
    tex.generateMipmaps = false
    tex.flipY = false
    tex.needsUpdate = true
    return tex
  }

  // 动态设置背景色
  setBackgroundColor(color) {
    this._bgColor = color
    this.scene.background = color === 'transparent' ? null : new THREE.Color(color)
    this.renderer.setClearAlpha(color === 'transparent' ? 0 : 1)
    this.requestRender()
  }

  getProjectionMode() {
    return this.camera.isOrthographicCamera ? 'orthographic' : 'perspective'
  }

  setProjectionMode(mode) {
    if (!['perspective', 'orthographic'].includes(mode) || mode === this.getProjectionMode()) return
    const previous = this.camera
    const aspect = (this.container.clientWidth || 1) / (this.container.clientHeight || 1)
    const forward = previous.getWorldDirection(new THREE.Vector3())
    const offset = this.controls.target.clone().sub(previous.position)
    // Match scale at the target plane. In flight the target may be off-axis or behind us.
    const depth = offset.dot(forward)
    const distance = Math.max(previous.near * 2, depth > 0 ? depth : offset.length())
    let camera
    if (mode === 'orthographic') {
      const halfHeight = distance * Math.tan(THREE.MathUtils.degToRad(previous.getEffectiveFOV() / 2))
      camera = new THREE.OrthographicCamera(-halfHeight * aspect, halfHeight * aspect, halfHeight, -halfHeight, previous.near, previous.far)
      camera.position.copy(previous.position)
    } else {
      camera = new THREE.PerspectiveCamera(PERSPECTIVE_FOV, aspect, previous.near, previous.far)
      const halfHeight = (previous.top - previous.bottom) / (2 * previous.zoom)
      const newDistance = halfHeight / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))
      camera.position.copy(previous.position).addScaledVector(forward, distance - newDistance)
      camera.far = Math.max(previous.far, previous.far + newDistance - distance)
      camera.updateProjectionMatrix()
    }
    camera.up.copy(previous.up)
    camera.rotation.order = 'YXZ'
    camera.quaternion.copy(previous.quaternion)
    this.camera = camera
    this.controls.object = camera
    // Updating OrbitControls in flight would turn the camera back towards its old target.
    if (this.moveMode === 'orbit') this.controls.update()
    camera.updateMatrixWorld(true)
    this.requestRender()
  }

  // —— 移动模式 ——
  setMoveMode(mode) {
    if (this.orbitOnly && mode !== 'orbit') return
    if (mode !== 'orbit' && mode !== 'fly') return
    this.moveMode = mode
    this.controls.enabled = mode === 'orbit'
    // OrbitControls.disconnect() 会把 touchAction 还原成 ''，飞行模式的触摸转头需要 none 才能接管手势
    this.renderer.domElement.style.touchAction = 'none'
    if (mode === 'fly') {
      // 进入飞行模式：从当前相机朝向初始化 yaw/pitch
      const e = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'YXZ')
      this._yaw = e.y
      this._pitch = e.x
    } else {
      // 离开飞行模式：复位触摸输入
      this._joy.x = 0
      this._joy.z = 0
      this._touchVertical = 0
    }
    this._updateTouchControlsVisibility()
    this.onMoveModeChange?.(mode)
    this.requestRender()
  }

  getMoveMode() {
    return this.moveMode
  }

  setMoveSpeed(speed) {
    this.moveSpeed = Math.min(20, Math.max(0.1, Number(speed) || 1))
    this.onSpeedChange?.(this.moveSpeed)
  }

  setLookSensitivity(v) {
    this.lookSensitivity = Math.min(0.05, Math.max(0.005, Number(v) || 0.007))
    this.onSensitivityChange?.(this.lookSensitivity)
  }

  // —— 显示开关 ——
  // Use the saved anchor, not the model's centre or animated bounds. Frames can
  // contain world-space vertices, and banners deliberately extend below/above
  // their block. A vehicle and its passengers follow the vehicle's saved layer.
  _addLayerObject(group, object, y, isStatic = false) {
    object.userData.schematicLayer = Math.floor(y)
    object.userData.layerBaseVisible = object.visible
    this._applyLayerVisibility(object)
    group.add(object)
    if (isStatic && this._freezeStatic !== false) freezeStaticObject(object)
  }

  _applyLayerVisibility(object) {
    if (object.userData.isFrameBatch) return
    const y = object.userData.schematicLayer
    const mode = this._layerMode || 'all', layer = this._layerY
    const visible = mode === 'single' ? y === layer : mode === 'below' ? y <= layer : mode === 'above' ? y >= layer : true
    object.visible = object.userData.layerBaseVisible && visible
  }

  setLayerVisibility(mode, layerY) {
    this._layerMode = mode
    this._layerY = layerY
    for (const key of LAYER_GROUPS) {
      for (const object of this[key].children) this._applyLayerVisibility(object)
    }
    updateFrameBatches(this.entitiesGroup)
    this.requestRender(true)
  }

  setEntitiesVisible(v) { this.entitiesGroup.visible = !!v; this.requestRender(true) }
  setWireframesVisible(v) { this.regionGroup.visible = !!v; this.requestRender(true) }
  setDimensionsVisible(v) { this.overlay.visible = !!v; this.requestRender(true) }
  setUnderwaterFogEnabled(v) {
    this._fogEnabled = !!v
    if (!this._fogEnabled && this.scene.fog) {
      this.scene.fog = null
      this.scene.background = this._bgColor === 'transparent' ? null : new THREE.Color(this._bgColor)
    }
    this.requestRender()
  }

  // 渲染告示牌文字：告示牌本身（柱/板）已由方块模型渲染，这里只在板面上加文字。
  // signs: [{x, y, z, rotation?, facing?, lines: [4 行文字]}]
  //   - 立地告示牌用 rotation(0-15)，墙上告示牌用 facing(north/south/east/west)
  async renderSigns(signs, assets, options = {}) {
    const signal = options.signal
    throwIfAborted(signal)
    this.clearSigns()
    if (!signs.length) return
    // Storage schematics can contain tens of thousands of identical labels.
    // Keep their full-resolution canvas, but draw/upload it only once per text
    // and colour. Scene-local ownership keeps previews and rebuilds independent.
    const materials = new Map()
    const geometry = new THREE.PlaneGeometry(0.85, 0.4)
    let yieldAt = performance.now() + 8
    for (const sign of signs) {
      throwIfAborted(signal)
      let front, boardCenter
      if (sign.facing) {
        // 墙上告示牌：板贴在 facing 反方向的墙上，文字朝 facing
        const d = SIGN_FACING[sign.facing] || [0, 0, 1]
        front = new THREE.Vector3(d[0], 0, d[2])
        boardCenter = new THREE.Vector3(sign.x + 0.5 - d[0] * 0.44, sign.y + 0.52, sign.z + 0.5 - d[2] * 0.44)
      } else {
        // 立地告示牌：rotation 0=南(+z)，每 +1 顺时针 22.5°；
        // 面板正面法线在模型里是 +z，经 rot(0..-67.5°)+variant y(0/90/180/270) 旋转，
        // 与方块渲染同一条旋转公式，文字正好落在方块模型的面板正面。
        const rotation = Number(sign.rotation) || 0
        const a = ((-22.5 * (rotation % 4) - 90 * Math.floor(rotation / 4)) * Math.PI) / 180
        front = new THREE.Vector3(Math.sin(a), 0, Math.cos(a))
        // 挂告示牌板在方块下方（y≈0.31），立告示牌板在上方（y≈0.83）
        boardCenter = new THREE.Vector3(sign.x + 0.5, sign.y + (sign.hanging ? 0.31 : 0.83), sign.z + 0.5)
      }

      const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), front)
      const lines = Array.from({ length: 4 }, (_, i) => String(sign.lines[i] || ''))
      const key = JSON.stringify([DYE_COLORS[sign.color] || '#1a1a1a', lines])
      let textMat = materials.get(key)
      if (!textMat) {
        // A flat label has no front/back surfaces to blend in separate passes.
        // Keep both sides visible without submitting every sign twice per frame.
        textMat = new THREE.MeshBasicMaterial({
          map: this._makeSignTexture(lines, sign.color), transparent: true,
          side: THREE.DoubleSide, forceSinglePass: true,
        })
        materials.set(key, textMat)
      }
      const textPlane = new THREE.Mesh(geometry, textMat)
      textPlane.position.copy(boardCenter).addScaledVector(front, 0.05)
      textPlane.setRotationFromQuaternion(quat)
      markBlockObject(textPlane, sign.x, sign.y, sign.z)
      this._addLayerObject(this.signsGroup, textPlane, sign.y, true)
      if (performance.now() >= yieldAt) {
        await withAbort(new Promise(resolve => setTimeout(resolve, 0)), signal)
        throwIfAborted(signal)
        yieldAt = performance.now() + 8
      }
    }
    this._releaseSignDrawBatches = installSignDrawBatches(this.scene, this.signsGroup, this.renderer)
  }

  _makeSignTexture(lines, color) {
    const canvas = document.createElement('canvas')
    canvas.width = 512
    canvas.height = 128
    const ctx = canvas.getContext('2d')
    ctx.clearRect(0, 0, 512, 128) // 透明背景，让木板透出来
    ctx.fillStyle = DYE_COLORS[color] || '#1a1a1a' // 默认近黑色；指定 dye 颜色时用对应色
    ctx.font = '30px "PixelFont", "Microsoft YaHei", sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    for (let i = 0; i < 4; i++) {
      ctx.fillText(String(lines[i] || ''), 256, 16 + i * 32)
    }
    const tex = new THREE.CanvasTexture(canvas)
    tex.colorSpace = THREE.SRGBColorSpace
    tex.magFilter = THREE.NearestFilter
    tex.minFilter = THREE.NearestFilter
    return tex
  }

  // data: { palette: [{name, faces}], blocks: Map<"x,y,z" -> paletteIndex>, bounds }
  // fit=true 时把相机对准结构中心（首次载入）；fit=false 时保持相机不动（切换资源包重渲染）。
  // 返回 { faces, textures }
  async render(data, assets, onProgress, filter, fit = true, options = {}) {
    throwIfAborted(options.signal)
    this.clear()
    const { bounds } = data
    this._bounds = bounds
    this._computeWaterSurface(data)
    const stats = await this._buildBlockMeshes(data, assets, onProgress, filter, options)
    if (fit) this.fitToBounds(bounds)
    this._updateOverlay(bounds)
    this._updateRegionWireframes(data)
    onProgress?.(1)
    return stats
  }

  // 扫描所有含水方块（水源、流动水、气泡柱、含水方块），得到每个方块内「水面世界Y」，
  // 用于判断相机是否浸入水中。复刻原版 Camera.getFluidInCamera + FluidState.getHeightForCamera：
  //   - 上方是同种水 → 水续满，水面到方块顶（高度 1）
  //   - 水源且上方是完整实体方块 → 被顶满（高度 1）
  //   - 否则 → 按 level 算（源/下落 8/9、流动 (8-level)/9），流动水不满一格
  // 这样即使水面不满一整个方块，只要相机眼睛低于该方块内的水面就算水下。
  _computeWaterSurface(data) {
    const { palette, blocks, bounds } = data
    const W = bounds.width
    const D = bounds.depth
    const H = bounds.height
    const strideY = W * D
    const fluids = palette.map(fluidOfEntry)
    const heightAt = (key, gi = blocks.get(key)) => {
      const fo = fluids[gi]
      if (!fo || fo.kind !== 'water') return undefined
      const ly = Math.floor(key / strideY)
      const y = ly + bounds.minY
      let h = fluidHeight(fo.level)
      if (ly + 1 < H) {
        const aboveGi = blocks.get(key + strideY)
        const aboveFo = fluids[aboveGi]
        if (aboveFo && aboveFo.kind === 'water') {
          h = 1 // 上方还是水 → 水续满，表面到方块顶
        } else if (fo.level <= 0 && aboveGi !== undefined) {
          const ap = palette[aboveGi]
          if (ap && ap.baked && ap.baked.fullCube && !aboveFo) {
            h = 1 // 水源被上方完整实体方块顶满（原版 isFaceSturdy）
          }
        }
      }
      return y + h
    }
    // Camera fog needs one cell, not a second Map containing every water block.
    if (blocks.isPagedBlockStore) { this._waterSurface = { get: heightAt }; return }
    const surface = new Map()
    for (const [key, gi] of blocks) {
      const height = heightAt(key, gi)
      if (height !== undefined) surface.set(key, height)
    }
    this._waterSurface = surface
  }

  // 只重建方块网格（层级/区域变化时调用，不动相机、告示牌、头颅、实体）。
  async renderBlocks(data, assets, filter, options = {}) {
    return this._buildBlockMeshes(data, assets, null, filter, options)
  }

  async _buildBlockMeshes(data, assets, onProgress, filter, options = {}) {
    const { signal, onStage, maxGeometryBytes } = options
    throwIfAborted(signal)
    this._assets = assets
    let state = this._blockState
    if (!state || state.data !== data || state.assets !== assets || state.revision !== assets.cacheRevision ||
      [...state.parts.values()].some(part => !part.complete)) {
      this.clearBlocks()
      state = this._blockState = {
        data, assets, revision: assets.cacheRevision, index: createBlockChunkIndex(data),
        parts: new Map(), materials: new Map(), descriptor: undefined,
        effects: new THREE.Group(),
      }
    }
    const descriptor = filter ? filter.descriptor : null
    const plan = planBlockChunkUpdate(state.index, state.descriptor, descriptor)
    if (plan.dirty.length && state.index.compact && (!filter || filter.descriptor) && !this.workerClient?.canBuild(data)) {
      // Cancelling another file can leave this visible schematic without its
      // worker session. Restore its pages before a large rebuild is scheduled.
      await this.workerClient?.ensureSession?.(data, { signal })
      throwIfAborted(signal)
    }
    // A partial rebuild must never masquerade as the previously completed layer.
    state.descriptor = undefined
    if (plan.dirty.length || plan.fullRebuild) {
      disposeBlockObjects(state.effects, true)
      await addBlockEffects(state.effects, data, assets, filter, { signal })
      throwIfAborted(signal)
      await addMovingPistons(state.effects, data, assets, filter, Renderer.buildBlockPreview, { signal })
      throwIfAborted(signal)
      if (state.effects.children.length) this.group.add(state.effects)
      else state.effects.removeFromParent()
    }
    const usedKeys = new Set()
    // Layer/region rebuilds can run while drawing is paused. Drop the last
    // frame's mesh references now, before replacing buffers, just as clearBlocks
    // does for a new file; an inactive viewer may not draw again for some time.
    if (plan.dirty.length) this.renderer?.renderLists?.dispose()
    let completedBlocks = 0
    for (let partIndex = 0; partIndex < plan.dirty.length; partIndex++) {
      throwIfAborted(signal)
      const id = plan.dirty[partIndex]
      const blockCount = id === null ? state.index.globalKeys.length : state.index.chunks.get(id).keys.length
      // The global group can contain most of a large schematic's work. Equal
      // weight per chunk made tens of seconds look stuck at the first percent.
      const progress = fraction => onProgress?.((completedBlocks + blockCount * fraction) / Math.max(1, plan.scannedBlocks))
      let part = state.parts.get(id)
      if (!part) {
        part = { root: new THREE.Group(), faces: 0, keys: [], complete: false }
        state.parts.set(id, part)
      }
      // Materials belong to the whole block scene and are shared across chunks.
      part.complete = false
      disposeBlockObjects(part.root, false, false)
      const stage = detail => {
        detail = detail.detail || detail
        throwIfAborted(signal)
        if (detail.phase === 'allocate') {
          // Fetch while the worker fills geometry, then create materials in the
          // original group order. Completion timing must not reorder overlays.
          for (const { key } of detail.groups || []) if (!key.startsWith('special/')) {
            assets.getTexture(key.split('|')[0]).catch(() => {})
          }
        } else onStage?.(detail)
      }
      const useWorker = state.index.compact && this.workerClient?.canBuild(data) && (!filter || filter.descriptor)
      let groups, emitted
      try {
        const buildOptions = { palette: data.palette, descriptor: descriptor || null,
          trackBlocks: this.selectable, compactFaces: true }
        const buildProgress = (fraction, detail) => {
          progress(fraction * .85)
          if (detail) stage(detail)
        }
        let result
        if (useWorker && this.workerClient.canStream?.(data)) {
          const receiver = new GeometryReceiver({ signal, maxGeometryBytes,
            onRange: (array, offset, count, spec, name, batchSignal) => {
              // Translucent groups are merged into different final arrays below;
              // selection keys only live on the CPU. Upload neither here.
              if (name !== 'blockKeys' && !spec.key.endsWith('|translucent')) {
                return this._gpuUpload?.uploadRange(array, offset, count, { signal: batchSignal, index: name === 'indices' })
              }
            },
          })
          const tail = await this.workerClient.buildStream(data, buildOptions, {
            onProgress: buildProgress,
            onLayout: (layout, context) => receiver.acceptLayout(layout, context.signal),
            onBatch: (batch, context) => receiver.acceptBatch(batch, context.signal),
          }, { signal, maxGeometryBytes })
          result = receiver.finish(tail)
        } else result = useWorker
          ? await this.workerClient.build(data, buildOptions, buildProgress, { signal, maxGeometryBytes })
          : await buildBlockChunk(state.index, id, filter, f => progress(f * .85), this.selectable,
            { signal, maxGeometryBytes, onStage: stage })
        groups = result.groups; emitted = result.emitted
        throwIfAborted(signal)
        await this._loadBlockMaterials(groups, assets, state.materials, f => {
          progress(.85 + f * .05); onStage?.({ phase: 'textures', stageFraction: f })
        }, signal)
        await this._appendBlockMeshes(groups, state.materials, part.root, f => {
          progress(.9 + f * .04); onStage?.({ phase: 'assemble', stageFraction: f })
        }, signal)
        await this._gpuUpload?.prepareObject(part.root, { signal,
          skipIndex: object => !!object.material?.translucentMaps,
          onProgress: f => { progress(.94 + f * .06); onStage?.({ phase: 'upload', stageFraction: f }) },
        })
        throwIfAborted(signal)
      } catch (error) {
        // Incremental parts may already belong to the scene. Failed preparation
        // must release attached as well as provisional buffers before drawing
        // resumes; a later retry rebuilds this incomplete state in full.
        disposeBlockObjects(part.root, false, false)
        part.root.removeFromParent()
        part.faces = 0; part.keys = []; part.complete = false
        // Compact shader callbacks capture their full CPU face data. Release
        // failed-only materials too; other completed chunks keep shared ones.
        const retainedKeys = new Set()
        for (const remaining of state.parts.values()) if (remaining.complete) {
          remaining.keys.forEach(key => retainedKeys.add(key))
        }
        for (const [key, material] of state.materials) if (!retainedKeys.has(key)) {
          material.dispose(); state.materials.delete(key)
        }
        throw error
      } finally {
        // Texture failures and aborted layouts may never create a geometry to
        // own these preallocated VBOs. Do not retain them until the next load.
        this._gpuUpload?.releaseUnused()
      }
      if (part.root.children.length) this.group.add(part.root)
      else part.root.removeFromParent()
      part.faces = emitted
      part.keys = [...groups.keys()].filter(key => state.materials.has(key))
      part.complete = part.keys.length === groups.size
      completedBlocks += blockCount
      onProgress?.(completedBlocks / Math.max(1, plan.scannedBlocks))
    }
    let faces = 0
    for (const part of state.parts.values()) {
      faces += part.faces
      part.keys.forEach(key => usedKeys.add(key))
    }
    for (const [key, material] of state.materials) if (!usedKeys.has(key)) {
      material.dispose()
      state.materials.delete(key)
    }
    // Failed texture loads remain retryable even when the selected layer has not
    // changed. A partial result must not become an incremental-cache hit.
    state.descriptor = [...state.parts.values()].every(part => part.complete)
      ? (descriptor ? { ...descriptor } : descriptor) : undefined
    this.requestRender(true)
    this._lastBlockUpdate = { ...plan, chunks: state.index.chunks.size, totalBlocks: data.blocks.size }
    onProgress?.(1)
    return { faces, textures: state.materials.size }
  }

  async _loadBlockMaterials(groups, assets, materials, onProgress, signal) {
    throwIfAborted(signal)
    const texKeys = [...groups.keys()].filter(key => !materials.has(key))
    let loaded = 0
    // Fetch concurrently, then create materials in model/group order. Three sorts
    // opaque meshes by material id: decode timing must not place grass overlays
    // or a resource pack's redstone numbers underneath their coplanar base faces.
    const textures = await withAbort(Promise.all(texKeys.map(async key => {
      const texture = key.startsWith('special/end_')
        ? await Promise.all(['environment/end_sky', 'entity/end_portal/end_portal'].map(key => assets.getTexture(key)))
        : await assets.getTexture(key.split('|')[0])
      throwIfAborted(signal)
      onProgress?.(++loaded / Math.max(1, texKeys.length))
      return texture
    })), signal)
    throwIfAborted(signal)
    for (let index = 0; index < texKeys.length; index++) {
      throwIfAborted(signal)
      const gKey = texKeys[index]
      if (gKey.startsWith('special/end_')) {
        const material = await withAbort(portalMaterial(assets, gKey === 'special/end_gateway', { signal }).then(value => {
          if (signal?.aborted) { value?.dispose(); throwIfAborted(signal) }
          return value
        }), signal)
        if (signal?.aborted) { material?.dispose(); throwIfAborted(signal) }
        materials.set(gKey, material)
        continue
      }
      // 组键可能带强度后缀（如 redstone_dust_dot|p15）
      const translucent = gKey.endsWith('|translucent')
      const sep = gKey.indexOf('|')
      const texKey = sep >= 0 ? gKey.slice(0, sep) : gKey
      const power = gKey.includes('|p') ? Number(gKey.slice(sep + 2)) : null
      const isWater = texKey === 'block/water_still' || texKey === 'block/water_flow' || texKey === 'block/water_overlay'
      const isLava = texKey === 'block/lava_still' || texKey === 'block/lava_flow'
      // 气泡柱内的气泡：原版气泡粒子贴图（particle/bubble.png，8×8 白色气泡）。
      // 用点精灵（THREE.Points）渲染，始终面向摄像头，任何角度都可见。
      const isBubble = texKey === 'particle/bubble'
      // 铁轨是零厚度平面（含斜坡）：用 Lambert 会让朝下的面被 cull 后露出暗面（斜坡朝南的一面发黑），
      // 改用无光照 + 双面，让铁轨从任何角度都保持同一亮度（原版铁轨本就不随朝向变暗）。
      const isRail = texKey.includes('rail')
      const texture = textures[index]
      if (texture) {
        // 流体、玻璃、冰、粘液/蜂蜜及模型声明的半透明面保留贴图 alpha。
        // 注意：水的贴图是灰度图（颜色由着色器染色），需用 color 染成蓝色
        // flatShading：方块每个面的 4 个顶点本就同法线，用几何导数算平直法线即可，
        // 省去法线数组（超大投影可省数百 MB 内存），光照效果一致。
        // DoubleSide：原版水/岩浆的顶面从水下（背面）看也是可见的，不做背面剔除。
        const mat = isWater || isLava
          ? new THREE.MeshLambertMaterial(
              isWater
                ? { map: texture, color: 0x3f76e4, transparent: true, opacity: 0.75, flatShading: true, side: THREE.DoubleSide }
                : { map: texture, transparent: true, opacity: 0.9, flatShading: true, side: THREE.DoubleSide },
            )
          : isBubble
            // 气泡直径 0.3 格（原交叉面半径 0.15×2），sizeAttenuation 按距离透视缩放
            ? new THREE.PointsMaterial({ map: texture, transparent: true, opacity: 0.85, depthWrite: false, size: 0.3, sizeAttenuation: true })
            : isRail || gKey.includes('|unlit')
              ? new THREE.MeshBasicMaterial({ map: texture, alphaTest: translucent ? TRANSLUCENT_ALPHA_TEST : .5, transparent: translucent, side: isRail ? THREE.DoubleSide : THREE.FrontSide })
              : new THREE.MeshLambertMaterial({ map: texture, alphaTest: translucent ? TRANSLUCENT_ALPHA_TEST : .5, transparent: translucent, flatShading: true })
        // 红石粉线/点是灰度贴图，按强度染色（强度数字层 pXX 不染色）
        if (power !== null) {
          const c = redstoneTint(power)
          mat.color.setRGB(c[0], c[1], c[2])
        }
        // 树叶/草染色：灰度贴图 × 树种/草色（无生物群系信息时用默认 foliage/grass 绿）
        if (power === null) {
          const fc = foliageTint(texKey) ?? grassTint(texKey)
          if (fc != null) mat.color.setHex(fc)
        }
        materials.set(gKey, mat)
      }
    }

    if (materials.size === 0 && groups.size > 0) {
      throw new Error(`贴图加载失败：${texKeys.length} 张贴图都未能加载（请确认已运行 npm run setup）`)
    }
  }

  async _appendBlockMeshes(groups, materials, target, onProgress, signal) {
    let yieldAt = performance.now() + 8
    const translucent = []
    let assembled = 0
    for (const [texKey, g] of groups) {
      throwIfAborted(signal)
      onProgress?.(assembled++ / Math.max(1, groups.size))
      const mat = materials.get(texKey)
      if (!mat) continue
      if (g.isCompactFaceData) {
        const mesh = enableSpatialFaces(new CompactFaceMesh(g, mat))
        target.add(mesh)
        if (this._freezeStatic !== false) freezeStaticObject(mesh)
        if (performance.now() >= yieldAt) {
          await new Promise(resolve => setTimeout(resolve, 0)); yieldAt = performance.now() + 8
        }
        continue
      }
      // 气泡组是点云：positions 只存中心坐标（每点 3 个 float）。
      // renderOrder = -1：强制气泡在所有透明物体之前绘制——水会写深度（默认 depthWrite），
      // 若气泡排在水后面，柱内的气泡会被水面深度全部挡住（只有个别角度可见）。
      // 气泡先画、只和实体方块做深度测试，水随后混合在其上（气泡带一点水的蓝色），
      // 与原版一致：水不遮挡其内部的气泡粒子。
      if (texKey === 'particle/bubble') {
        const geo = new THREE.BufferGeometry()
        geo.setAttribute('position', new THREE.BufferAttribute(g.positions, 3))
        const points = new THREE.Points(geo, mat)
        points.renderOrder = -1
        target.add(points)
        if (this._freezeStatic !== false) freezeStaticObject(points)
        continue
      }
      const geo = new THREE.BufferGeometry()
      // 注意：这里必须用 BufferAttribute 直接包装类型数组（不复制）——
      // Float32BufferAttribute 会复制一份（超大投影多占一倍内存），
      // 且 setIndex 只自动转换普通数组，直接传 Uint32Array 会被当成裸数组导致渲染报错。
      geo.setAttribute('position', new THREE.BufferAttribute(g.positions, 3))
      geo.setAttribute('uv', new THREE.BufferAttribute(g.uvs, 2))
      geo.setIndex(new THREE.BufferAttribute(g.indices, 1))
      setBlockFaceKeys(geo, g.blockKeys)
      const mesh = new THREE.Mesh(geo, mat)
      if (texKey.endsWith('|translucent')) { translucent.push(mesh); continue }
      if (mat.uniforms?.gameTime) animateObject(mesh, age => { mat.uniforms.gameTime.value = (age % 24000) / 24000 })
      target.add(mesh)
      if (!mat.uniforms?.gameTime && this._freezeStatic !== false) freezeStaticObject(mesh)
      // Yield by actual CPU work, not every four textures. A large palette can
      // otherwise spend seconds in hundreds of clamped timers while doing no work.
      if (performance.now() >= yieldAt) {
        await new Promise(resolve => setTimeout(resolve, 0))
        yieldAt = performance.now() + 8
      }
    }
    for (const mesh of mergeTranslucentBlocks(translucent)) {
      target.add(mesh)
      if (this._freezeStatic !== false) freezeStaticObject(mesh)
    }
    throwIfAborted(signal)
    onProgress?.(1)
  }

  // 调试：读取当前画面像素，统计有多少种颜色（判断画面是否有内容）
  debugPixels() {
    this.renderer.render(this.scene, this.camera)
    const gl = this.renderer.getContext()
    const w = gl.drawingBufferWidth
    const h = gl.drawingBufferHeight
    const px = new Uint8Array(w * h * 4)
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px)
    const colors = new Set()
    for (let i = 0; i < px.length; i += 4) {
      colors.add((px[i] << 16) | (px[i + 1] << 8) | px[i + 2])
    }
    return { width: w, height: h, distinctColors: colors.size }
  }

  // 调试：把画面采样成文字网格（每个格子的颜色 hex），用于排查渲染问题
  debugGrid(cols = 24, rows = 16) {
    this.renderer.render(this.scene, this.camera)
    const gl = this.renderer.getContext()
    const w = gl.drawingBufferWidth
    const h = gl.drawingBufferHeight
    const px = new Uint8Array(w * h * 4)
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px)
    const lines = []
    for (let r = rows - 1; r >= 0; r--) {
      const y = Math.floor(((r + 0.5) / rows) * h)
      let line = ''
      for (let c = 0; c < cols; c++) {
        const x = Math.floor(((c + 0.5) / cols) * w)
        const i = (y * w + x) * 4
        line += '#' + [px[i], px[i + 1], px[i + 2]].map((v) => v.toString(16).padStart(2, '0')).join('') + ' '
      }
      lines.push(line)
    }
    return lines.join('\n')
  }

  fitToBounds(bounds = this._bounds) {
    if (!bounds) return
    const cx = (bounds.minX + bounds.maxX + 1) / 2
    const cy = (bounds.minY + bounds.maxY + 1) / 2
    const cz = (bounds.minZ + bounds.maxZ + 1) / 2
    const w = bounds.width
    const h = bounds.height
    const d = bounds.depth
    const radius = Math.max(1, Math.sqrt(w * w + h * h + d * d) / 2)
    this.controls.target.set(cx, cy, cz)
    const inset = this.getViewportInsets?.() || {}
    const width = this.container.clientWidth || 1, height = this.container.clientHeight || 1
    // Fit inside the unobstructed viewport, including portrait screens and side panels.
    const usableWidth = Math.max(width * .2, width - 2 * Math.max(inset.left || 0, inset.right || 0))
    const usableHeight = Math.max(height * .2, height - 2 * Math.max(inset.top || 0, inset.bottom || 0))
    const available = Math.min(usableHeight / height, usableWidth / height)
    this.camera.zoom = 1
    let dist
    if (this.camera.isOrthographicCamera) {
      const halfHeight = radius * 1.08 / available
      this.camera.top = halfHeight
      this.camera.bottom = -halfHeight
      this.camera.left = -halfHeight * width / height
      this.camera.right = halfHeight * width / height
      dist = radius * 3
    } else {
      this.camera.aspect = width / height
      const halfFov = Math.atan(Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * available)
      dist = radius / Math.sin(halfFov) * 1.08
    }
    const direction = new THREE.Vector3(.8, .55, .8).normalize()
    this.camera.position.copy(this.controls.target).addScaledVector(direction, dist)
    this.camera.near = Math.max(0.05, radius / 2000)
    this.camera.far = Math.max(200, radius * 200)
    this.camera.updateProjectionMatrix()
    this.controls.update()
    const rotation = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'YXZ')
    this._yaw = rotation.y
    this._pitch = rotation.x
  }

  // 坐标轴 + 长宽高标注：三条轴长度分别等于投影长/宽/高，标签贴在轴端点旁
  _updateOverlay(bounds) {
    this.clearOverlay()

    const { minX, minY, minZ, width, height, depth } = bounds
    const o = new THREE.Vector3(minX, minY, minZ)

    this.overlay.add(makeAxisLine(o, width, 0, 0, 0xff5555))
    this.overlay.add(makeAxisLine(o, 0, height, 0, 0x55ff55))
    this.overlay.add(makeAxisLine(o, 0, 0, depth, 0x5599ff))

    const scale = Math.max(width, height, depth, 1) * 0.15
    const pad = scale * 0.5
    this.overlay.add(this._textSprite(`X ${width}`, 0xff5555, o.x + width + pad, o.y, o.z, scale))
    this.overlay.add(this._textSprite(`Y ${height}`, 0x55ff55, o.x, o.y + height + pad, o.z, scale))
    this.overlay.add(this._textSprite(`Z ${depth}`, 0x5599ff, o.x, o.y, o.z + depth + pad, scale))
  }

  // 区域线框：每个区域画一个淡蓝色包围盒（含边界 [min, max] 即 [min, max+1) 的世界盒）
  _updateRegionWireframes(data) {
    this.clearRegionWireframes()
    const regions = data.regions || []
    for (const r of regions) {
      const box = new THREE.Box3(
        new THREE.Vector3(r.minX, r.minY, r.minZ),
        new THREE.Vector3(r.maxX + 1, r.maxY + 1, r.maxZ + 1),
      )
      this.regionGroup.add(new THREE.Box3Helper(box, 0x6fa8dc))
    }
  }

  _textSprite(text, color, x, y, z, scale) {
    const canvas = document.createElement('canvas')
    canvas.width = 256
    canvas.height = 64
    const ctx = canvas.getContext('2d')
    ctx.font = '40px "PixelFont", "Microsoft YaHei", sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillStyle = '#' + color.toString(16).padStart(6, '0')
    ctx.fillText(text, 128, 32)
    const tex = new THREE.CanvasTexture(canvas)
    tex.colorSpace = THREE.SRGBColorSpace
    const mat = new THREE.SpriteMaterial({ map: tex, depthTest: true }) // 取消悬浮
    const sprite = new THREE.Sprite(mat)
    sprite.position.set(x, y, z)
    const aspect = 4 // 宽 4 高 1
    sprite.scale.set(scale * aspect, scale, 1)
    return sprite
  }
}

// A texture can be fetched well before its mesh is attached. Keep cache eviction
// suspended across each asynchronous scene build, then pin its complete result.
// Nested preview/entity builds share the provider's reference-counted transaction.
for (const name of ['render', 'renderBlocks', 'renderEntities', 'renderPlayerHeads',
  'renderBanners', 'renderStatues', 'renderDecoratedPots', 'renderSigns']) {
  const build = Renderer.prototype[name]
  Renderer.prototype[name] = async function (...args) {
    const assets = args[1]
    const end = assets?.beginTextureLoad?.()
    const endSceneUpdate = this.beginSceneUpdate()
    try {
      // Drawing millions of partly-built faces at every async yield can starve
      // image decoding and progress updates. Paint once the build has settled;
      // keep the caller's active/export state and all final geometry unchanged.
      return await build.apply(this, args)
    } finally {
      try {
        this.requestRender(true)
        this._syncSceneResources(assets)
      } finally {
        try {
          end?.()
          // Prototype-only model builders are owned by their enclosing scene build.
          if (this.scene) assets?.trimTextures?.()
        } finally {
          endSceneUpdate()
        }
      }
    }
  }
}
