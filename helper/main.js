const { app, BrowserWindow, Menu, ipcMain, screen } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { execFile } = require('node:child_process')

const CONFIG_PATH = path.join(__dirname, 'config.json')
const BALL = 96
const PANEL_W = 380
const PANEL_H = 460
const BUBBLE_W = 240
const BUBBLE_H = 136
// 练字纸：960 宽。高度按最长的一首（七律 56 字、8 句）留够——
// 30px 字 + 2 倍行距约 480px，加标题作者和间距约 560，取 640 留余量。
const POEM_W = 960
const POEM_H = 640
// 贴边隐藏：离屏幕边缘 EDGE_SNAP 内算"贴上"，缩进去只露 PEEK 宽。
const EDGE_SNAP = 10
const PEEK = 26

function writePidFile() {
  try {
    const dir = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'desktop-orb')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'helper.pid'), String(process.pid))
  } catch (e) {}
}
writePidFile()

// The launcher passes the DSH host pid: quit as soon as that host is gone, so
// the orb never outlives the app it belongs to (even on a hard kill).
const PARENT_PID = Number(process.env.DSH_ORB_PARENT_PID || 0)
if (PARENT_PID) {
  const timer = setInterval(() => {
    try {
      process.kill(PARENT_PID, 0)
    } catch (e) {
      clearInterval(timer)
      app.quit()
    }
  }, 3000)
}

function readConfig() {
  try {
    // 去掉可能存在的 BOM：PowerShell 的 Set-Content -Encoding UTF8 会写 BOM，
    // 而 JSON.parse 遇到 BOM 直接抛错 —— 结果是配置静默失效、球回到默认位置。
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(raw)
  } catch (e) { return {} }
}

function writeConfig(patch) {
  try {
    const next = { ...readConfig(), ...patch }
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2))
  } catch (e) {}
}

let win = null
let quitting = false      // 只有右键「退出」和宿主消失才算真的要退出
let snapEdge = null   // 当前贴的是哪条边：left / right / top / bottom
let animTimer = null
let dragStart = null      // 拖动起点：{ cursor, win }
let menuOpen = false       // 右键菜单开着的时候不要缩回去
let outsideSince = 0       // 光标离开球的位置的时刻，用来给"缩回去"一点延迟余地
let panelOpen = false      // 面板展开中：窗口是 380×460，此时不能按"球"算贴边
let bubbleOpen = false     // 气泡显示中：同上
// 球的"归位"坐标（左上角，DIP）。**尺寸变换的唯一真源。**
//
// 旧写法是从当前窗口矩形反推（x + size[0] - PANEL_W 之类），一旦某次变换
// 因为动画没跑完 / setBounds 抛错而落偏，误差会被下一次变换继承并放大：
// 面板开着被"贴边收起"，窗口变成 380×460 却只剩 26px 在屏上，球画在窗口
// 右下角 —— 直接滑到屏幕外，再也点不到。位置只认这一份，就不会累积。
let ballPos = { x: 0, y: 0 }

// 只用主屏。
// 副屏方案弃用了：两块屏 DPI 不同时，光标坐标、窗口坐标、setPosition 三家换算
// 对不齐，拖动会飘、会弹、会拉不动，修了几轮都不值当。现在球永远留在主屏内。
function workAreaNear() {
  return screen.getPrimaryDisplay().workArea
}

// 跨屏 / 混合 DPI 时 setPosition 会抛 conversion failure，一抛就是主进程
// Uncaught Exception（会弹框、整个球崩掉）。所以所有移动统一走这里。
function safeSetPosition(x, y) {
  if (!win) return
  const nx = Math.round(Number(x))
  const ny = Math.round(Number(y))
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return
  try {
    win.setPosition(nx, ny)
  } catch (err) {
    console.warn('[orb] setPosition failed:', nx, ny, err && err.message)
  }
}

function clamp(x, y, w, h) {
  const d = workAreaNear(x, y)
  return {
    x: Math.min(Math.max(d.x, x), d.x + d.width - w),
    y: Math.min(Math.max(d.y, y), d.y + d.height - h),
    width: w,
    height: h,
  }
}

function cancelAnim() {
  if (animTimer) { clearInterval(animTimer); animTimer = null }
}

/** 球的归位矩形：所有尺寸都从这里推导。 */
function ballAnchor() {
  return clamp(ballPos.x, ballPos.y, BALL, BALL)
}

/**
 * 改窗口尺寸的唯一入口：先掐掉正在跑的补间，再从 ballPos 推导。
 * 不掐动画的话，setBounds 会读到"动画中途"的坐标，算出来的位置是错的。
 */
function applyBounds(x, y, w, h) {
  if (!win) return
  cancelAnim()
  const c = clamp(x, y, w, h)
  try {
    win.setBounds({
      x: Math.round(c.x),
      y: Math.round(c.y),
      width: Math.round(w),
      height: Math.round(h),
    })
  } catch (err) {
    console.warn('[orb] setBounds failed:', err && err.message)
  }
}

/**
 * 从当前窗口矩形反推球的归位位置。窗口是球（76）时就是它本身；
 * 是面板（380×460）时取右下角 —— 两种尺寸下这个公式都成立。
 * 只在"用户刚动过窗口"之后调用，用一次就写回 ballPos。
 */
function captureBallPos() {
  if (!win) return ballPos
  const [x, y] = win.getPosition()
  const [w, h] = win.getSize()
  const c = clamp(x + w - BALL, y + h - BALL, BALL, BALL)
  ballPos = { x: c.x, y: c.y }
  return ballPos
}

// DIP 与物理像素互转：两块屏缩放比例不同时，光标 DIP 和窗口 DIP 不一定是同一套
// 换算基准，直接减会漂。放到物理像素上算差值最稳；API 不存在时原样返回。
function toPhys(pt) {
  try {
    return screen.dipToScreenPoint ? screen.dipToScreenPoint(pt) : pt
  } catch {
    return pt
  }
}

function toDip(pt) {
  try {
    return screen.screenToDipPoint ? screen.screenToDipPoint(pt) : pt
  } catch {
    return pt
  }
}

function edgeOf(x, y) {
  const d = workAreaNear(x, y)
  if (x <= d.x + EDGE_SNAP) return 'left'
  if (x + BALL >= d.x + d.width - EDGE_SNAP) return 'right'
  if (y <= d.y + EDGE_SNAP) return 'top'
  if (y + BALL >= d.y + d.height - EDGE_SNAP) return 'bottom'
  return null
}

function hiddenPosition(edge, x, y) {
  const d = workAreaNear(x, y)
  switch (edge) {
    case 'left': return { x: d.x - BALL + PEEK, y }
    case 'right': return { x: d.x + d.width - PEEK, y }
    case 'top': return { x, y: d.y - BALL + PEEK }
    case 'bottom': return { x, y: d.y + d.height - PEEK }
  }
  return { x, y }
}

// 逐帧补间：窗口位置没有原生动画，只能自己算。easeOutCubic 起步快、收尾稳，
// 看起来像被"吸"过去，而不是硬跳。
function animateTo(tx, ty, duration = 200) {
  if (!win) return
  const txN = Number(tx)
  const tyN = Number(ty)
  if (!Number.isFinite(txN) || !Number.isFinite(tyN)) return
  tx = txN
  ty = tyN
  if (animTimer) { clearInterval(animTimer); animTimer = null }
  const [sx, sy] = win.getPosition()
  const dx = Math.round(tx) - sx
  const dy = Math.round(ty) - sy
  if (dx === 0 && dy === 0) return
  if (duration <= 0) { safeSetPosition(Math.round(tx), Math.round(ty)); return }
  const start = Date.now()
  animTimer = setInterval(() => {
    if (!win) { clearInterval(animTimer); animTimer = null; return }
    const t = Math.min(1, (Date.now() - start) / duration)
    const e = 1 - Math.pow(1 - t, 3)
    safeSetPosition(Math.round(sx + dx * e), Math.round(sy + dy * e))
    if (t >= 1) {
      safeSetPosition(Math.round(tx), Math.round(ty))
      clearInterval(animTimer)
      animTimer = null
    }
  }, 16)
}

// 贴边时"完整露出来"该在的位置
function edgeRestPos(edge, x, y) {
  const d = workAreaNear(x, y)
  let nx = x
  let ny = y
  if (edge === 'left') nx = d.x
  else if (edge === 'right') nx = d.x + d.width - BALL
  else if (edge === 'top') ny = d.y
  else if (edge === 'bottom') ny = d.y + d.height - BALL
  return { x: nx, y: ny }
}

function peekIn(duration = 220) {
  if (!win || !snapEdge) return
  // 面板 / 气泡开着的时候窗口不是球，按 26px 去"收起"只会把它推出屏幕
  if (panelOpen || bubbleOpen) return
  const b = ballAnchor()
  const p = hiddenPosition(snapEdge, b.x, b.y)
  animateTo(p.x, p.y, duration)
}

function peekOut(duration = 140) {
  if (!win || !snapEdge) return
  if (panelOpen || bubbleOpen) return
  const b = ballAnchor()
  const p = edgeRestPos(snapEdge, b.x, b.y)
  animateTo(p.x, p.y, duration)
}

function pointIn(px, py, x, y, w, h) {
  return px >= x && px <= x + w && py >= y && py <= y + h
}

const HIDE_GRACE_MS = 260

/**
 * 贴边球的心跳：光标落在球身上就滑出来，离开一会儿就缩回去。
 *
 * 为什么用轮询而不是 mouseenter/mouseleave：
 * 窗口是在光标**底下**自己滑走的，光标并没有跨过任何边界，浏览器不会补发
 * enter，于是"刚缩进去、光标还压在上面"和"之后第一次移上来"这两个最常见的
 * 情形全都会漏事件 —— 表现就是贴边后第一次悬停唤不出球，要移开再回来才行。
 * 轮询光标位置没有这个问题，而且天生幂等：该出来就出来，该回去就回去。
 */
function reconcileHover() {
  if (!win || !snapEdge || panelOpen || bubbleOpen || dragStart || menuOpen) {
    outsideSince = 0
    return
  }
  const b = ballAnchor()
  const hid = hiddenPosition(snapEdge, b.x, b.y)
  // 归位矩形和缩进去的矩形取并集，光标落在这块范围里都算"在球上"
  const ux = Math.min(b.x, hid.x)
  const uy = Math.min(b.y, hid.y)
  const uw = Math.max(b.x + BALL, hid.x + BALL) - ux
  const uh = Math.max(b.y + BALL, hid.y + BALL) - uy

  const c = screen.getCursorScreenPoint()
  if (pointIn(c.x, c.y, ux, uy, uw, uh)) {
    outsideSince = 0
    peekOut()
    return
  }
  if (!outsideSince) outsideSince = Date.now()
  if (Date.now() - outsideSince >= HIDE_GRACE_MS) peekIn()
}

setInterval(reconcileHover, 120)

// 任务栏那条是 shell 的记账（ITaskbarList.DeleteTab），不是窗口样式：explorer 重启、
// DPI 切换、shell 重建都会把它忘掉，选项卡回来之后又能从那儿把整个应用关掉。
// 窗口样式压不住它，只能定期重新按一次，最多 30 秒自己消失。
setInterval(() => {
  if (!win) return
  try { if (!win.isDestroyed()) win.setSkipTaskbar(true) } catch (err) {}
}, 30000)

function createWindow() {
  const cfg = readConfig()
  const d = screen.getPrimaryDisplay().workArea
  const pos = cfg.position && typeof cfg.position.x === 'number'
    ? clamp(cfg.position.x, cfg.position.y, BALL, BALL)
    : clamp(d.x + d.width - BALL - 24, d.y + d.height - BALL - 24, BALL, BALL)

  // 记忆里的位置可能是在旧分辨率/旧缩放/另一块屏上存的；clamp 用的是 display
  // 而这里是 workArea，两者不一定重合，所以再按 workArea 硬夹一次，别让窗口
  // 半截落在屏幕外（那样看上去就是一块被切掉的正方形）。
  pos.x = Math.min(Math.max(pos.x, d.x), Math.max(d.x, d.x + d.width - BALL))
  pos.y = Math.min(Math.max(pos.y, d.y), Math.max(d.y, d.y + d.height - BALL))

  ballPos = { x: pos.x, y: pos.y }
  // 上次退出时是贴边状态的话，启动就恢复成"只露 PEEK"——
  // 不能把 snapEdge 清空，否则它会整块杵在桌面上，要等鼠标划过才收回去。
  snapEdge = edgeOf(pos.x, pos.y)
  if (snapEdge) {
    const rest = edgeRestPos(snapEdge, ballPos.x, ballPos.y)
    ballPos = rest
    const hid = hiddenPosition(snapEdge, rest.x, rest.y)
    pos.x = hid.x
    pos.y = hid.y
  }
  panelOpen = false
  bubbleOpen = false
  win = new BrowserWindow({
    ...pos,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    hasShadow: false,
    focusable: false,   // 永不抢焦点：打游戏时鼠标滑过、点击都不切走前台
    movable: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  win.setAlwaysOnTop(true, 'screen-saver')
  win.loadFile(path.join(__dirname, 'index.html'))
  win.on('closed', () => { win = null })

  // 2026-11-23 KJ：全屏游戏时鼠标会滑到球上，一点就弹面板。beacon 那边每 300ms 查一次全屏，
  // 变化时写这个文件；这边跟着开关 setIgnoreMouseEvents —— 全屏时整窗不吃鼠标，下面的游戏照收。
  const fsStatePath = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'desktop-orb', 'fullscreen.json')
  let lastFullscreen = null
  const fsTimer = setInterval(() => {
    let on
    try {
      on = /"fullscreen"\s*:\s*true/.test(fs.readFileSync(fsStatePath, 'utf8'))
    } catch (e) { return }
    if (on === lastFullscreen) return
    lastFullscreen = on
    if (!win) return
    try {
      if (on) win.setIgnoreMouseEvents(true, { forward: true })
      else win.setIgnoreMouseEvents(false)
    } catch (e) {}
  }, 500)
  win.on('closed', () => { try { clearInterval(fsTimer) } catch (e) {} })

  // 球就是整个应用：窗口被关掉不该等于进程结束。拦下关闭，只当一次"归位"。
  win.on('close', (e) => {
    if (quitting) return
    e.preventDefault()
    try { win.showInactive() } catch (err) {}
  })

  // skipTaskbar 在创建阶段不一定落到窗口样式上（focusable:false 之后尤其容易丢），
  // 结果任务栏多出一个 Electron 图标，从那里关掉就等于杀掉整个进程 —— 窗口没了，
  // 插件那边也不会再拉起它。窗口真正建好之后再压一次，样式才留得住。
  win.once('ready-to-show', () => {
    try { win.setSkipTaskbar(true) } catch (err) {}
    try { win.setAlwaysOnTop(true, 'screen-saver') } catch (err) {}
  })
}

ipcMain.on('orb:moveBy', (event, dx, dy) => {
  if (!win || !Number.isFinite(dx) || !Number.isFinite(dy)) return
  // 拖动优先：打断在跑的动画，并且无动画地把窗口拽回完整位置
  cancelAnim()
  if (snapEdge && !panelOpen && !bubbleOpen) {
    const b = ballAnchor()
    const r = edgeRestPos(snapEdge, b.x, b.y)
    safeSetPosition(Math.round(r.x), Math.round(r.y))
    ballPos = { x: r.x, y: r.y }
    snapEdge = null
  }
  const [x, y] = win.getPosition()
  const size = win.getSize()
  const next = clamp(x + Math.round(dx), y + Math.round(dy), size[0], size[1])
  safeSetPosition(next.x, next.y)
  captureBallPos()
})

/**
 * 拖动改成主进程主导：renderer 只报告"开始/移动/结束"，位置由这里用
 * screen.getCursorScreenPoint() 的绝对坐标算。
 *
 * 原因：renderer 的 e.screenX 是 DIP，两块屏 DPI 不同时，跨屏换算会失真 ——
 * 表现为拖动范围变小、拖不回原来的屏。光标坐标和 setPosition 用同一套坐标，
 * 跨屏才是一致的。
 */
ipcMain.on('orb:dragStart', () => {
  if (!win) return
  cancelAnim()
  // 按下的瞬间不要再把窗口挪到"完整位置"：唤出动画还没跑完时这么一跳，
  // 视觉上就是"点住往下弹"。直接以当前位置为起点开始拖，位置交给拖动本身。
  snapEdge = null
  outsideSince = 0
  const cursor = screen.getCursorScreenPoint()
  const wp = win.getPosition()
  dragStart = {
    cursor,
    win: wp,
    cursorPhys: toPhys(cursor),
    winPhys: toPhys({ x: wp[0], y: wp[1] }),
    lastCursor: cursor,
    lastMoveAt: 0,
    moved: false,
  }
})

ipcMain.on('orb:dragMove', () => {
  if (!win || !dragStart) return
  const cur = screen.getCursorScreenPoint()
  // 窗口自己移动也会触发 pointermove（鼠标其实没动）。不去重的话就是
  // 移动→事件→再移动的反馈环，副屏 DPI 不同时它不收敛，表现就是"按住就飘"。
  if (cur.x === dragStart.lastCursor.x && cur.y === dragStart.lastCursor.y) return
  const now = Date.now()
  if (now - dragStart.lastMoveAt < 12) return
  dragStart.lastMoveAt = now
  // 增量式：每帧只移动"这一帧光标走了多少"，基准是窗口的真实位置。
  // 绝对定位会把一次换算误差整份兑现成跳动；增量式每帧重新对齐，不会积累。
  // ⚠ lastCursor 只能在算出 dx 之后更新 —— 先更新的话 dx 恒为 0，球就拉不动了。
  const dx = cur.x - dragStart.lastCursor.x
  const dy = cur.y - dragStart.lastCursor.y
  dragStart.lastCursor = cur
  const [wx, wy] = win.getPosition()
  // 拖动过程中也夹在主屏范围内：往副屏方向拖，球会停在主屏边缘，不会跟过去。
  // 夹的时候要用窗口**当前**的尺寸 —— 面板开着是 380×460，还按 76 去夹的话
  // 面板能被拖出去三百多像素，右半边直接看不见。
  const [ww, wh] = win.getSize()
  const c = clamp(wx + dx, wy + dy, ww, wh)
  safeSetPosition(c.x, c.y)
  if (dx || dy) dragStart.moved = true
})

ipcMain.on('orb:dragEnd', () => {
  if (!win) return
  // 只有真的拖过才重新认锚点。单纯点一下（打开/关闭面板）窗口没动，
  // 而面板贴着屏幕边时会被 clamp 挪位置（比如贴顶时面板的底边比球低 301px），
  // 这时候再"从窗口矩形反推球的位置"，球就会在关面板时跳到别处。
  const dragged = !!(dragStart && dragStart.moved)
  dragStart = null
  cancelAnim()
  if (dragged) {
    captureBallPos()
    writeConfig({ position: { x: ballPos.x, y: ballPos.y } })
    snapEdge = edgeOf(ballPos.x, ballPos.y)
    outsideSince = 0
  }
  // 缩不缩回去交给 reconcileHover：光标还压在球上的时候不该缩
  // （拖到边上松手那一下，光标必然还在球上）。
})

ipcMain.handle('orb:setExpanded', (event, expanded) => {
  if (!win) return false
  cancelAnim()
  panelOpen = !!expanded
  const b = ballAnchor()
  if (expanded) {
    applyBounds(b.x + BALL - PANEL_W, b.y + BALL - PANEL_H, PANEL_W, PANEL_H)
  } else {
    bubbleOpen = false
    applyBounds(b.x, b.y, BALL, BALL)
    outsideSince = 0
  }
  return true
})

ipcMain.handle('orb:setBubble', (event, show) => {
  if (!win) return false
  cancelAnim()
  bubbleOpen = !!show
  const b = ballAnchor()
  // 气泡窗口的右下角必须对齐球的右下角，否则气泡会飘到别处
  // （旧写法从当前窗口矩形推，面板开着时气泡会掉到屏幕下半部分）。
  if (show) {
    applyBounds(b.x + BALL - BUBBLE_W, b.y + BALL - BUBBLE_H, BUBBLE_W, BUBBLE_H)
  } else {
    applyBounds(b.x, b.y, BALL, BALL)
    outsideSince = 0
  }
  return true
})

/**
 * 练字纸是**独立窗口**，不和球共用一个窗口。
 *
 * 之前把纸放进球窗口里，拖纸 = 拖窗口 = 球跟着跑。拆成两个窗口之后，
 * 纸可以随便摆，球钉在原地不动，还能把纸拖到另一块显示器上。
 */
let poemWin = null

function ensurePoemWindow() {
  if (poemWin && !poemWin.isDestroyed()) return poemWin
  const d = screen.getPrimaryDisplay().workArea
  const w = Math.min(POEM_W, d.width - 40)
  const h = Math.min(POEM_H, d.height - 40)
  poemWin = new BrowserWindow({
    width: w,
    height: h,
    x: Math.round(d.x + (d.width - w) / 2),
    y: Math.round(d.y + (d.height - h) / 2),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    hasShadow: false,
    focusable: false,   // 永不抢焦点：打游戏时鼠标滑过、点击都不切走前台
    webPreferences: {
      preload: path.join(__dirname, 'poem-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  poemWin.setAlwaysOnTop(true, 'screen-saver')
  poemWin.loadFile(path.join(__dirname, 'poem.html'))
  poemWin.on('closed', () => { poemWin = null })
  return poemWin
}

ipcMain.handle('orb:showPoem', (event, text) => {
  const w = ensurePoemWindow()
  const send = () => { try { w.webContents.send('poem:text', String(text || '')) } catch (e) {} }
  if (w.webContents.isLoading()) w.webContents.once('did-finish-load', send)
  else send()
  w.show()
  return true
})

ipcMain.on('poem:close', () => {
  try { if (poemWin && !poemWin.isDestroyed()) poemWin.close() } catch (e) {}
})

ipcMain.on('poem:moveBy', (event, dx, dy) => {
  if (!poemWin || poemWin.isDestroyed()) return
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return
  const [x, y] = poemWin.getPosition()
  const [w, h] = poemWin.getSize()
  const next = clamp(Math.round(x + dx), Math.round(y + dy), w, h)
  poemWin.setPosition(next.x, next.y)
})

ipcMain.on('orb:savePosition', () => {
  if (!win) return
  cancelAnim()
  captureBallPos()
  writeConfig({ position: { x: ballPos.x, y: ballPos.y } })
  // 松手时判定贴边：贴上了就交给 reconcileHover 决定缩不缩
  snapEdge = edgeOf(ballPos.x, ballPos.y)
  outsideSince = 0
})

// 悬停唤出 / 移开收回。mouseenter 不冒泡，由渲染进程在 body 上转发。
// 这里只当"立刻复核一次"的触发器用，判断逻辑全在 reconcileHover 里 ——
// 事件会漏（窗口在光标底下滑走不产生 enter），轮询不会。
ipcMain.on('orb:hover', () => {
  reconcileHover()
})

function readPort() {
  try {
    const file = path.join(os.homedir(), '.dsh', 'desktop-orb', 'port.txt')
    const n = parseInt(fs.readFileSync(file, 'utf8'), 10)
    return Number.isFinite(n) ? n : 0
  } catch (e) {
    return 0
  }
}

ipcMain.handle('orb:chat', async (event, text) => {
  const port = readPort()
  if (!port) return '（助手服务未就绪：请确认 desktop-orb 插件已安装并运行）'
  try {
    const res = await fetch(`http://127.0.0.1:${port}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: String(text || '') }),
    })
    const data = await res.json()
    return (data && data.reply) || '（无回复）'
  } catch (err) {
    return '（连接失败：' + (err && err.message ? err.message : String(err)) + '）'
  }
})

async function fetchBalanceText() {
  const port = readPort()
  if (!port) return '（助手服务未就绪）'
  try {
    const res = await fetch(`http://127.0.0.1:${port}/balance`)
    const data = await res.json()
    return (data && data.text) || '（无余额数据）'
  } catch (err) {
    return '（连接失败：' + (err && err.message ? err.message : String(err)) + '）'
  }
}

ipcMain.on('orb:contextMenu', () => {
  if (!win) return
  menuOpen = true
  const menu = Menu.buildFromTemplate([
    {
      label: '显示余额',
      click: async () => {
        const text = await fetchBalanceText()
        if (win) win.webContents.send('orb:balance', text)
      },
    },
    {
      label: '虚拟机状态',
      click: () => {
        // 现算详情：这里带秒数，不能用缓存的那份
        if (win) win.webContents.send('orb:tell', '🖥 ' + vmSnapshot().detail)
      },
    },
    {
      label: '练字',
      click: () => { if (win) win.webContents.send('orb:poem') },
    },
    {
      label: '打开对话',
      click: () => { if (win) win.webContents.send('orb:open') },
    },
    { type: 'separator' },
    {
      label: '取消贴边',
      click: () => {
        if (!win) return
        const b = ballAnchor()
        const r = snapEdge ? edgeRestPos(snapEdge, b.x, b.y) : { x: b.x, y: b.y }
        snapEdge = null
        outsideSince = 0
        ballPos = { x: r.x, y: r.y }
        if (panelOpen) {
          applyBounds(b.x + BALL - PANEL_W, b.y + BALL - PANEL_H, PANEL_W, PANEL_H)
        } else {
          animateTo(r.x, r.y, 160)
        }
        writeConfig({ position: { x: r.x, y: r.y } })
      },
    },
    { label: '退出', click: () => app.quit() },
  ])
  menu.popup({
    window: win,
    callback: () => {
      menuOpen = false
      // 菜单期间 reconcileHover 是停摆的，关掉之后重新起算一次宽限
      outsideSince = 0
    },
  })
})

let lastStatus = null
async function pollStatus() {
  // 借用这个 500ms 的节拍顺手看一眼心跳过没过期 —— 不在别处再开一个定时器
  syncVmLight()
  if (!win) return
  const port = readPort()
  if (!port) return
  try {
    const res = await fetch(`http://127.0.0.1:${port}/status`)
    const data = await res.json()
    const running = !!(data && data.status === 'running')
    if (running !== lastStatus) {
      lastStatus = running
      if (win) win.webContents.send('orb:status', running)
    }
  } catch (e) {}
}
setInterval(pollStatus, 500)

// ---- 虚拟机状态灯 ----
// 宿主侧不轮询。VM 里挂着一个小脚本（C:\vm-hb.ps1，计划任务「VM心跳」开机起），
// 每 10 秒往这里推一次心跳，顺便报微信和桥的进程还在不在 —— 宿主只负责收。
// 比查 Hyper-V 强的地方：它测的是「微信那一套还活着」，不只是 VM 的电源状态。
//
// 「心跳停了」也不需要额外定时器：下面 pollStatus 本来就有 500ms 的节拍，
// 顺手看一眼最后一次心跳是多久以前就够了。不新开 timer，也不 spawn powershell。
const VM_PORT = 49787
// 绑 Hyper-V 默认交换机的宿主地址：只有这台 VM 连得上，局域网里的别人碰不到。
// ⚠ 这个地址**宿主重启后会变**（2026-11-18 早上从 172.26.144.1 变成 172.17.208.1，
// 当时三处写死的地方一起失效：orb 监听、端口转发、防火墙远端范围）。所以现查。
const VM_STALE_MS = 30000   // 心跳 10 秒一次，连丢三次就当它死了

function switchIPv4() {
  const ifaces = os.networkInterfaces()
  const names = Object.keys(ifaces).filter((n) => /vEthernet/i.test(n))
  // "Default Switch" 优先，其余 vEthernet 次之
  names.sort((a, b) => (/default switch/i.test(b) ? 1 : 0) - (/default switch/i.test(a) ? 1 : 0))
  for (const n of names) {
    for (const a of ifaces[n] || []) {
      const v4 = a.family === 'IPv4' || a.family === 4
      if (v4 && !a.internal && a.address && a.address !== '0.0.0.0') return a.address
    }
  }
  return ''
}
const VM_BIND = switchIPv4() || '172.26.144.1'
tunnelLog(`交换机地址：${VM_BIND || '（没找到，用兜底）'}`)

let vmBeat = { at: 0, bridge: 0, wechat: 0 }
// undefined：还没算过。null=灰（还没收到心跳）/ true=绿 / false=红
let vmOk

function vmSnapshot() {
  if (!vmBeat.at) return { ok: null, detail: '还没收到虚拟机的心跳' }
  const age = Date.now() - vmBeat.at
  const secs = Math.round(age / 1000)
  if (age > VM_STALE_MS) return { ok: false, detail: `虚拟机已经 ${secs} 秒没心跳了` }
  if (!vmBeat.wechat) return { ok: false, detail: `${secs} 秒前还有心跳，但微信进程没了` }
  if (!vmBeat.bridge) return { ok: false, detail: `${secs} 秒前还有心跳，但微信桥没了` }
  return { ok: true, detail: `虚拟机在跑，微信和桥都活着（${secs} 秒前心跳）` }
}

// 只在绿/红/灰**变了**的时候推给渲染进程：详情里的秒数每秒都在变，
// 按详情去推等于每 500ms 刷一次窗口，没必要。
function syncVmLight() {
  const next = vmSnapshot()
  if (next.ok === vmOk) return
  vmOk = next.ok
  if (win && !win.isDestroyed()) {
    try { win.webContents.send('orb:vm', next) } catch (e) {}
  }
}

const vmServer = http.createServer((req, res) => {
  if (req.method !== 'POST' || !String(req.url || '').startsWith('/vm-hb')) {
    res.writeHead(404)
    res.end()
    return
  }
  let body = ''
  req.on('data', (chunk) => {
    body += chunk
    if (body.length > 4096) { try { req.destroy() } catch (e) {} }
  })
  req.on('end', () => {
    try {
      const d = JSON.parse(body)
      vmBeat = { at: Date.now(), bridge: Number(d.bridge) || 0, wechat: Number(d.wechat) || 0 }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
      syncVmLight()
    } catch (e) {
      res.writeHead(400)
      res.end()
    }
  })
})

function listenVm() {
  vmServer.listen(VM_PORT, VM_BIND, () => {
    console.log(`[orb] 等虚拟机心跳：${VM_BIND}:${VM_PORT}`)
  })
}
// 上一条 orb 刚被杀掉时端口可能还没完全放开，撞上 EADDRINUSE 就过几秒再试 ——
// 不重试的话灯会永远灰着，而灰着看起来跟「没事」一样。
vmServer.on('error', (e) => {
  console.error('[orb] 心跳端口出错：', e && e.message)
  if (e && e.code === 'EADDRINUSE') setTimeout(listenVm, 3000)
})
listenVm()

ipcMain.handle('orb:vmStatus', () => vmSnapshot())

// ---- 让 VM 那条隧道跟着 DSH 的端口走 ----
// DSH 每次重启都会换一个 Web 端口，而 VM 里的桥把 `172.26.144.1:49784` 写死在
// 启动脚本里；49784 只是宿主上的一条端口转发（portproxy）。不跟着改的话 DSH 一
// 重启，微信桥就悄悄连不上了 —— 而状态灯还是绿的（VM 里进程一个都没少）。
//
// orb 和 DSH 同生共死，所以对账放在这里，只在启动时做一次：不新开定时器。
// 端口优先读 DSH_WEB_URL；不保证这个变量会传给 orb（它不是 DSH 给子进程注入的
// 那套），所以还有一个兜底：问 DSH 的进程自己在听哪个 HTTP 端口。
function tunnelLog(line) {
  try {
    const dir = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'desktop-orb')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'tunnel.log'), `[${new Date().toISOString()}] ${line}\n`)
  } catch (e) {}
}

function applyPortProxy(port) {
  // listenaddress 用现查到的交换机地址，不能写死 —— 它每次宿主重启都可能变
  const tail = [`listenaddress=${VM_BIND}`, 'listenport=49784', 'connectaddress=127.0.0.1', `connectport=${port}`]
  execFile('netsh', ['interface', 'portproxy', 'set', 'v4tov4', ...tail], { windowsHide: true, timeout: 10000 }, (err) => {
    if (!err) { tunnelLog(`已指向 ${port}（set）`); return }
    // set 只能改已存在的条目，条目被清过就补一条
    execFile('netsh', ['interface', 'portproxy', 'add', 'v4tov4', ...tail], { windowsHide: true, timeout: 10000 }, (err2) => {
      tunnelLog(err2 ? `改转发失败 → ${port}：${err2.message.trim()}` : `已指向 ${port}（add）`)
    })
  })
}

function portFromEnv() {
  try { return Number(new URL(String(process.env.DSH_WEB_URL || '')).port) || 0 } catch (e) { return 0 }
}

// 怎么认出哪个端口是 DSH 的 Web 服务：
// 同一个 DSH 进程里有好几个监听端口（插件自己的服务也在），首页 `/` 会返回
// 301/401（Web 界面要鉴权），靠状态码分不清。这条隧道只服务微信桥，所以判据就用
// 它 —— 能应答 `/dsh-wechat-bridge/state` 且回 JSON 的那个端口，才对。
function looksLikeDsh(port) {
  return new Promise((resolve) => {
    const payload = '{}'
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/dsh-wechat-bridge/state',
      method: 'POST',
      timeout: 2000,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { if (data.length < 400000) data += c })
      res.on('end', () => {
        let parsed = false
        try { JSON.parse(data); parsed = true } catch (e) {}
        const ok = res.statusCode === 200 && parsed
        tunnelLog(`  探 ${port}：${res.statusCode}${parsed ? ' JSON' : ''} ${ok ? '是它' : '不是'}`)
        resolve(ok)
      })
    })
    req.on('timeout', () => { try { req.destroy() } catch (e) {} resolve(false) })
    req.on('error', () => resolve(false))
    req.write(payload)
    req.end()
  })
}

function probeDshPort() {
  const pid = Number(process.env.DSH_ORB_PARENT_PID || 0)
  if (!pid) { tunnelLog('没有 DSH_ORB_PARENT_PID，跳过隧道对账'); return Promise.resolve(0) }
  return new Promise((resolve) => {
    execFile('netstat', ['-ano', '-p', 'tcp'], { windowsHide: true, timeout: 10000 }, async (err, stdout) => {
      if (err) { tunnelLog('netstat 失败：' + err.message); return resolve(0) }
      const ports = []
      for (const line of String(stdout).split(/\r?\n/)) {
        const m = line.trim().split(/\s+/)
        if (m.length < 5 || m[3] !== 'LISTENING') continue
        if (Number(m[4]) !== pid) continue
        const local = String(m[1] || '')
        const p = Number(local.slice(local.lastIndexOf(':') + 1))
        if (p > 0 && !ports.includes(p)) ports.push(p)
      }
      tunnelLog(`DSH(${pid}) 在听：${ports.join(',') || '无'}`)
      for (const p of ports) {
        if (await looksLikeDsh(p)) return resolve(p)
      }
      resolve(0)
    })
  })
}

function syncPortProxy(第几次 = 1) {
  const envPort = portFromEnv()
  if (envPort) {
    tunnelLog(`DSH_WEB_URL 给的是 ${envPort}`)
    applyPortProxy(envPort)
    return
  }
  tunnelLog('DSH_WEB_URL 没传进来，走兜底探测')
  probeDshPort().then((p) => {
    if (p) { applyPortProxy(p); return }
    // 刚启动时 DSH 的微信桥插件还没挂上，任何端口探 /dsh-wechat-bridge/state 都是 404。
    // 以前扫一遍就放弃 → 转发停在旧端口 → VM 桥静默断、灯还是绿的（2026-11-18 又栽一次）。
    // 改成每 10 秒重试，最多 18 次（约 3 分钟），等插件挂上为止。
    if (第几次 >= 18) {
      tunnelLog('3 分钟仍没探到 DSH 的 Web 端口，放弃（需要手动指转发）')
      return
    }
    tunnelLog(`没探到（第 ${第几次} 次），10 秒后再试`)
    setTimeout(() => syncPortProxy(第几次 + 1), 10000)
  })
}
syncPortProxy()

// ---- 全局语音键：右 Alt 点一下再按住 ----
// 这里必须用系统级键状态（koffi + GetAsyncKeyState），因为页面不在前台时
// 浏览器收不到 keydown。DSH 自带 koffi，直接按绝对路径加载。
function readVoicePort() {
  try {
    const file = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'voice-talk', 'port.txt')
    const n = parseInt(fs.readFileSync(file, 'utf8'), 10)
    return Number.isFinite(n) ? n : 0
  } catch (e) { return 0 }
}

ipcMain.handle('orb:transcribe', async (event, payload) => {
  const port = readVoicePort()
  if (!port) return { error: '语音服务未就绪' }
  try {
    const res = await fetch(`http://127.0.0.1:${port}/transcribe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload || {}),
    })
    return await res.json()
  } catch (err) {
    return { error: err && err.message ? err.message : String(err) }
  }
})

let GetAsyncKeyState = null
try {
  const koffi = require('D:/DeepSeek/resources/app.asar.unpacked/dsh/node_modules/koffi')
  const user32 = koffi.load('user32.dll')
  GetAsyncKeyState = user32.func('short __stdcall GetAsyncKeyState(int vKey)')
} catch (e) {
  console.error('[orb] koffi unavailable:', e.message)
}

const VK_RMENU = 0xa5
const TAP_MAX_MS = 300
const TAP_GAP_MS = 400
let altDown = false
let tapCount = 0
let lastUpAt = 0
let pressAt = 0
let mixed = false
let holdTimer = null
let holding = false

function othersDown() {
  if (!GetAsyncKeyState) return false
  return [0x11, 0x10, 0x5b, 0x5c].some(vk => (GetAsyncKeyState(vk) & 0x8000) !== 0)
}

function sendTalk(kind) {
  if (win) win.webContents.send('orb:talk', kind)
}

function pollTalkKey() {
  if (!GetAsyncKeyState) return
  const down = (GetAsyncKeyState(VK_RMENU) & 0x8000) !== 0
  if (down === altDown) return
  altDown = down
  const now = Date.now()
  if (down) {
    if (tapCount === 1 && now - lastUpAt > TAP_GAP_MS) tapCount = 0
    if (tapCount === 0) {
      pressAt = now
      mixed = othersDown()
      return
    }
    holdTimer = setTimeout(() => {
      holdTimer = null
      if (!altDown) { sendTalk('cancel'); return }
      holding = true
      sendTalk('start')
    }, TAP_MAX_MS)
    // 按下瞬间就预热麦克风：getUserMedia 的启动延迟被 300ms 判定窗口吸收，
    // 判定成立后 renderer 把这段缓冲并入正式录音，开口第一个字不丢。
    sendTalk('warm')
    return
  }
  if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; sendTalk('cancel'); return }
  if (holding) {
    holding = false
    tapCount = 0
    sendTalk('stop')
    return
  }
  if (tapCount === 0) {
    if (!mixed && now - pressAt <= TAP_MAX_MS) { tapCount = 1; lastUpAt = now }
    else tapCount = 0
  }
}

if (GetAsyncKeyState) setInterval(pollTalkKey, 40)

app.whenReady().then(createWindow)
app.on('before-quit', () => { quitting = true })
// 正常退出走 quitting；其余情况窗口全没了也要把球重建回来，而不是结束进程。
app.on('window-all-closed', () => {
  if (!quitting) { try { createWindow() } catch (e) {} }
})
