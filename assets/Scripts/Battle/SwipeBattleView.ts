import {
  _decorator, Camera, Canvas, Color, Component, DirectionalLight, EventMouse, EventTouch, game, input, Input,
  Label, Layers, Material, Mesh, MeshRenderer, Node, primitives, screen, UITransform, Vec3, utils
} from 'cc';
import { BattleGrid, Cell } from './BattleGrid';
import { BattleSession } from './BattleSession';
import { CharacterCard, INVESTIGATOR, deriveLoadout } from './CharacterCard';
import { ROOMS, RUN_ROOMS, RoomDef, buildRoom, sq } from './RoomDefs';
import { WeaponDef, WEAPONS, dirNames, stepNames } from './WeaponDefs';
import { resolveSwipe, SwipeOutcome } from './SwipeResolver';

const { ccclass } = _decorator;

type MatKey = 'floor' | 'wall' | 'wallTop' | 'threat' | 'reach' | 'reachDanger' | 'predict' | 'predict2' | 'bounce' | 'hit' | 'end'
  | 'player' | 'playerTop' | 'enemy' | 'enemyTop' | 'enemy2' | 'enemy2Top' | 'apOn' | 'apOff' | 'shadow'
  | 'spike' | 'slime' | 'pickup' | 'exit' | 'talismanFire' | 'talismanBlink' | 'talismanOn';

const PALETTE: Record<MatKey, Color> = {
  floor: new Color(50, 58, 84, 255),
  wall: new Color(96, 104, 124, 255),
  wallTop: new Color(168, 176, 196, 255),
  threat: new Color(168, 46, 52, 255),
  reach: new Color(30, 92, 104, 255),
  reachDanger: new Color(176, 108, 32, 255),
  predict: new Color(255, 208, 72, 255),
  predict2: new Color(150, 220, 255, 255),
  bounce: new Color(255, 255, 255, 255),
  hit: new Color(255, 122, 48, 255),
  end: new Color(120, 220, 220, 255),
  player: new Color(38, 132, 122, 255),
  playerTop: new Color(112, 232, 214, 255),
  enemy: new Color(140, 44, 44, 255),
  enemyTop: new Color(238, 104, 104, 255),
  // 两种敌人形状不同（十字追击 / 整行站桩），颜色也必须一眼分得开
  enemy2: new Color(74, 62, 112, 255),
  enemy2Top: new Color(154, 132, 212, 255),
  apOn: new Color(240, 192, 64, 255),
  apOff: new Color(68, 72, 86, 255),
  shadow: new Color(26, 30, 44, 255),
  spike: new Color(196, 84, 52, 255),
  slime: new Color(122, 168, 74, 255),
  pickup: new Color(226, 182, 88, 255),
  exit: new Color(200, 232, 240, 255),
  // 符箓：火 = 暖橙纸、传送 = 冷蓝纸；选中时整张纸发白，不用文字说明
  talismanFire: new Color(232, 132, 88, 255),
  talismanBlink: new Color(120, 176, 236, 255),
  talismanOn: new Color(252, 248, 226, 255)
};

/** 地形标记：同一个方块网格按种类缩放，暗置未翻开时整个不画。 */
const TERRAIN_ART: Record<string, { key: MatKey; scale: Vec3; y: number }> = {
  spike: { key: 'spike', scale: new Vec3(1, 0.8, 1), y: 0.08 },
  slime: { key: 'slime', scale: new Vec3(1.05, 0.2, 1.05), y: 0.02 },
  weapon: { key: 'pickup', scale: new Vec3(0.52, 1.1, 0.52), y: 0.11 },
  exit: { key: 'exit', scale: new Vec3(1, 2.5, 1), y: 0.25 }
};

const SWIPE_MIN = 24;

/**
 * 方案四战斗层的渲染与输入。规则全部来自 assets/Scripts/Battle 的纯 TS 层，
 * 这里只负责「把状态画出来」和「把滑动翻译成方向」，不自己判合法性（15.4 第 10 条）。
 * 相机绕 X 轴倾斜：正交垂直俯视只看得到方块顶面，会退化成扁平色块。
 */
@ccclass('SwipeBattleView')
export class SwipeBattleView extends Component {
  private cols = 6;
  private rows = 8;
  private cell = 1;

  private mats = new Map<MatKey, Material>();
  private meshes = new Map<string, Mesh>();

  private grid!: BattleGrid;
  private session!: BattleSession;
  private room: RoomDef = ROOMS.last_train;
  private debugWeaponId: string | null = null;

  private boardRoot!: Node;
  private cellBase: MeshRenderer[][] = [];
  private cellReach: MeshRenderer[][] = [];
  private cellOverlay: MeshRenderer[][] = [];
  private cellTerrain: MeshRenderer[][] = [];
  private playerNode!: Node;
  private enemyViews: { node: Node; body: MeshRenderer; top: MeshRenderer }[] = [];
  private apPips: MeshRenderer[] = [];
  private camNode!: Node;
  private cam!: Camera;
  private exploreCam!: Camera;
  private readonly camHeightY = 12;
  private readonly camHeightZ = 7;
  private lookAtZ = 0;
  private lastAspect = 0;

  /* ---------------- 可玩循环（第⑧~⑩步） ---------------- */
  private mode: 'explore' | 'battle' | 'result' = 'explore';
  private roomIds: string[] = RUN_ROOMS;
  private roomIndex = 0;
  private cleared: string[] = [];
  private card: CharacterCard = INVESTIGATOR;
  /** 探索时角色朝向：0 = 面向 -z（棋盘 r 减小 = 敌人方向） */
  private exploreHeading = 0;
  private exploreForward = 0;
  private exploreTurn = 0;
  private hudTitle!: Label;
  private hudStatus!: Label;
  private hudHint!: Label;
  private resultContinue: (() => void) | null = null;

  private dragStart: Vec3 | null = null;
  private liveDir: string | null = null;
  private busy = false;
  private hitCells: Cell[] = [];
  private reachSet = new Set<string>();
  /** 当前正在操控的符箓；null = 操控角色。点按在「无 → 每张符 → 无」之间循环。 */
  private activeTalismanId: string | null = null;
  private pressStartAt = 0;
  /** 按下时的模式：手势属于它开始的那个模式，跨模式的那一次松开必须作废 */
  private pressMode: 'explore' | 'battle' | 'result' = 'explore';
  private talismanViews: { id: string; node: Node; body: MeshRenderer }[] = [];

  onLoad(): void {
    this.disableHidePause();
    this.buildMaterials();
    this.setupCameraAndLight();
    this.setupBattle();
    this.buildBoard();
    this.buildUnits();
    this.buildApPips();
    this.buildUi();
    this.bindInput();
    this.enterExplore();
    // 调试钩子：预览面板不可见时也能用脚本驱动滑动，做功能冒烟测试
    (globalThis as unknown as { __swipeBattle?: SwipeBattleView }).__swipeBattle = this;
    console.log('[SwipeBattle] ' + this.room.name + '：拖动=探索移动；接近异常体进入战斗；战斗内滑动=攻击+位移，点按=切操控对象，长按=结束回合，1~6 换起始武器，R 重开');
  }

  /**
   * 预览用：Cocos 在页面隐藏时会 game.pause()，切到别的标签页再回来虽会自动 resume，
   * 但隐藏期间场景不推进。这里把 pause 变成空操作，避免「切页 = 游戏停住」。
   * 注意：浏览器对隐藏标签页本身就会节流 requestAnimationFrame，所以这只保证不进入暂停态，
   * 不能保证隐藏时还在跑帧。
   */
  private disableHidePause(): void {
    const g = game as unknown as { __swipeNoPause?: boolean; pause?: () => void };
    if (g.__swipeNoPause) return;
    g.__swipeNoPause = true;
    g.pause = () => { /* 有意忽略：原型预览不因切页暂停 */ };
  }

  onDestroy(): void {
    input.off(Input.EventType.TOUCH_START, this.onPressStart, this);
    input.off(Input.EventType.TOUCH_MOVE, this.onPressMove, this);
    input.off(Input.EventType.TOUCH_END, this.onPressEnd, this);
    input.off(Input.EventType.TOUCH_CANCEL, this.onPressEnd, this);
    input.off(Input.EventType.MOUSE_DOWN, this.onPressStart, this);
    input.off(Input.EventType.MOUSE_MOVE, this.onPressMove, this);
    input.off(Input.EventType.MOUSE_UP, this.onPressEnd, this);
    input.off(Input.EventType.KEY_DOWN, this.onKeyDown, this);
  }

  /* ---------------- 场景搭建 ---------------- */

  private buildMaterials(): void {
    for (const key of Object.keys(PALETTE) as MatKey[]) {
      const mat = new Material();
      // builtin-standard 在预览运行时没有被预加载（passes=0），builtin-unlit 才是可用的。
      // 代价是没有灯光着色，所以立体感靠相机俯角 + 方块自身厚度 + 假投影（见 makeShadow）。
      mat.initialize({ effectName: 'builtin-unlit' });
      if (!mat.passes || mat.passes.length === 0) {
        console.error('[SwipeBattle] 材质初始化失败: ' + key + '（effect builtin-unlit 不可用）');
      }
      mat.setProperty('mainColor', PALETTE[key]);
      this.mats.set(key, mat);
    }
  }

  private meshFor(key: string, w: number, h: number, l: number): Mesh {
    const cached = this.meshes.get(key);
    if (cached) return cached;
    const mesh = utils.MeshUtils.createMesh(primitives.box({ width: w, height: h, length: l }));
    this.meshes.set(key, mesh);
    return mesh;
  }

  private setupCameraAndLight(): void {
    this.camNode = new Node('BattleCamera');
    this.camNode.parent = this.node;
    // x 保持 0，lookAt 只会产生绕 X 轴的俯角，屏幕上的「上」仍然等于棋盘向上
    this.camNode.setPosition(0, this.camHeightY, this.camHeightZ);
    this.cam = this.camNode.addComponent(Camera);
    this.cam.projection = Camera.ProjectionType.ORTHO;
    this.cam.near = 0.1;
    this.cam.far = 60;
    this.cam.clearFlags = Camera.ClearFlag.SOLID_COLOR;
    this.cam.clearColor = new Color(16, 19, 28, 255);
    // 只画 3D 层：默认 visibility 会把 UI 也画一遍，和 UICamera 叠出双影
    this.cam.visibility = Layers.Enum.DEFAULT;
    this.fitCamera();

    const lightNode = new Node('BattleLight');
    lightNode.parent = this.node;
    const light = lightNode.addComponent(DirectionalLight);
    light.color = new Color(255, 248, 235, 255);
    lightNode.setRotationFromEuler(-60, 35, 0);

    // 探索相机：越肩透视，跟在角色背后。战斗相机是正交俯视——两个相机互斥启用。
    const exNode = new Node('ExploreCamera');
    exNode.parent = this.node;
    this.exploreCam = exNode.addComponent(Camera);
    this.exploreCam.projection = Camera.ProjectionType.PERSPECTIVE;
    this.exploreCam.fov = 52;
    this.exploreCam.near = 0.1;
    this.exploreCam.far = 80;
    this.exploreCam.clearFlags = Camera.ClearFlag.SOLID_COLOR;
    this.exploreCam.clearColor = new Color(8, 10, 16, 255);
    this.exploreCam.visibility = Layers.Enum.DEFAULT;
    this.exploreCam.enabled = false;
  }

  private fitCamera(): void {
    // view.getVisibleSize() 在预览窗口里返回的宽高比不可靠（会算出横屏），
    // 直接取画布真实像素尺寸。
    const size = screen.windowSize;
    const aspect = size.height > 0 ? size.width / size.height : 0.5625;
    this.lastAspect = aspect;

    const halfW = (this.cols * this.cell) / 2 + 0.5;
    const widthFit = halfW / aspect;

    // 相机俯角只绕 X 轴，所以棋盘纵深会被 cos(tilt) 压扁；俯仰越大压得越狠。
    const tilt = Math.atan2(this.camHeightZ, this.camHeightY);
    const zFar = -this.rows / 2 - 0.5;
    const zNear = this.rows / 2 + 1.6;
    this.lookAtZ = (zFar + zNear) / 2;
    const projectedDepth = (zNear - zFar) * Math.cos(tilt);
    const depthFit = (projectedDepth / 2) * 1.06;

    this.cam.orthoHeight = Math.max(widthFit, depthFit);
    this.camNode.lookAt(new Vec3(0, 0, this.lookAtZ));
  }

  private setupBattle(): void {
    const roomId = this.roomIds[this.roomIndex] || this.roomIds[0];
    this.room = ROOMS[roomId];
    this.cols = this.room.cols;
    this.rows = this.room.rows;
    // 角色卡决定「熟练武器」的形状与符箓上限；调试换武器时直接用品卡原值
    const loadout = deriveLoadout(this.card, this.room.startWeapon);
    const weapon = this.debugWeaponId ? WEAPONS[this.debugWeaponId] : loadout.weapon;
    const built = buildRoom(this.room, Math.random, { weapon, talismanLimit: loadout.talismanLimit });
    this.grid = built.grid;
    this.session = built.session;
  }

  private buildBoard(): void {
    this.boardRoot = new Node('Board');
    this.boardRoot.parent = this.node;

    for (let r = 0; r < this.rows; r++) {
      this.cellBase[r] = [];
      this.cellReach[r] = [];
      this.cellOverlay[r] = [];
      this.cellTerrain[r] = [];
      for (let c = 0; c < this.cols; c++) {
        const baseNode = this.makeBox('cell_' + c + '_' + r, 0.92, 0.14, 0.92, this.boardRoot, 'floor');
        baseNode.setPosition(this.worldX(c), -0.07, this.worldZ(r));
        this.cellBase[r][c] = baseNode.getComponent(MeshRenderer)!;

        // 可达层：常驻的「这一滑能落到哪」，比预测层大一圈，两层同时可见
        const reachNode = this.makeBox('re_' + c + '_' + r, 0.74, 0.016, 0.74, this.boardRoot, 'floor');
        reachNode.setPosition(this.worldX(c), 0.012, this.worldZ(r));
        const reach = reachNode.getComponent(MeshRenderer)!;
        reach.node.active = false;
        this.cellReach[r][c] = reach;

        // 预测层：滑动过程中盖在上面
        const overlayNode = this.makeBox('ov_' + c + '_' + r, 0.56, 0.016, 0.56, this.boardRoot, 'floor');
        overlayNode.setPosition(this.worldX(c), 0.028, this.worldZ(r));
        const overlay = overlayNode.getComponent(MeshRenderer)!;
        overlay.node.active = false;
        this.cellOverlay[r][c] = overlay;

        // 地形层：陷阱 / 武器刷新点 / 出口，由 render() 决定画成什么
        const terrainNode = this.makeBox('tr_' + c + '_' + r, 0.6, 0.2, 0.6, this.boardRoot, 'spike');
        terrainNode.setPosition(this.worldX(c), 0.08, this.worldZ(r));
        terrainNode.active = false;
        this.cellTerrain[r][c] = terrainNode.getComponent(MeshRenderer)!;
      }
    }
    this.buildWalls();
  }

  /** 投影 + 暗色墙体 + 亮色顶盖：unlit 没有光照，立体感全靠这三件凑出来。 */
  private buildWalls(): void {
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        if (!this.grid.isWall({ c, r })) continue;
        const holder = new Node('wall_' + c + '_' + r);
        holder.parent = this.boardRoot;
        holder.setPosition(this.worldX(c), 0, this.worldZ(r));
        this.makeShadow(holder, 0.86);
        const base = this.makeBox('body', 0.9, 0.54, 0.9, holder, 'wall');
        base.setPosition(0, 0.27, 0);
        const cap = this.makeBox('cap', 0.96, 0.12, 0.96, holder, 'wallTop');
        cap.setPosition(0, 0.6, 0);
      }
    }
  }

  private makeShadow(parent: Node, size: number): void {
    const shadow = this.makeBox('shadow', size, 0.012, size, parent, 'shadow');
    shadow.setPosition(0.09, 0.007, 0.09);
  }

  private buildUnits(): void {
    const player = this.session.player;
    this.playerNode = this.makeUnitNode('Player', 'player', 'playerTop', 0.6, 0.54, player.pos);
    this.enemyViews = this.session.enemies.map((slot, i) => {
      const dark = slot.def.shape === 'row' ? 'enemy2' : 'enemy';
      const light = slot.def.shape === 'row' ? 'enemy2Top' : 'enemyTop';
      const size = slot.def.shape === 'row' ? 0.62 : 0.72;
      const holder = this.makeUnitNode('Enemy' + i, dark as MatKey, light as MatKey, size, 0.46, slot.unit.pos);
      const children = holder.children.filter(n => n.name === 'body' || n.name === 'cap');
      return { node: holder, body: children[0].getComponent(MeshRenderer)!, top: children[1].getComponent(MeshRenderer)! };
    });

    // 符箓：一张立在格上的薄纸。选中时放大并发白，这就是全部的「现在在操控谁」
    this.talismanViews = this.session.talismans.map((tal, i) => {
      const holder = new Node('Talisman' + i);
      holder.parent = this.boardRoot;
      const key: MatKey = tal.def.id === 'talisman_fire' ? 'talismanFire' : 'talismanBlink';
      const slip = this.makeBox('slip', 0.34, 0.32, 0.12, holder, key);
      slip.setPosition(0, 0.16, 0);
      holder.setPosition(this.worldX(tal.pos.c), 0, this.worldZ(tal.pos.r));
      return { id: tal.id, node: holder, body: slip.getComponent(MeshRenderer)! };
    });
  }

  private makeUnitNode(name: string, bodyKey: MatKey, topKey: MatKey, size: number, height: number, at: Cell): Node {
    const holder = new Node(name);
    holder.parent = this.boardRoot;
    this.makeShadow(holder, size * 1.14);
    const body = this.makeBox('body', size, height, size, holder, bodyKey);
    body.setPosition(0, height / 2, 0);
    // 顶盖比身体略小：大于身体会读成「盘子」，略小才读成「顶面」
    const cap = this.makeBox('cap', size * 0.92, 0.1, size * 0.92, holder, topKey);
    cap.setPosition(0, height + 0.03, 0);
    holder.setPosition(this.worldX(at.c), 0, this.worldZ(at.r));
    return holder;
  }

  private buildApPips(): void {
    const holder = new Node('ApPips');
    holder.parent = this.boardRoot;
    for (let i = 0; i < 3; i++) {
      const node = this.makeBox('ap' + i, 0.22, 0.08, 0.22, holder, 'apOn');
      node.setPosition((i - 1) * 0.34, 0.04, this.rows / 2 + 0.75);
      this.apPips.push(node.getComponent(MeshRenderer)!);
    }
  }

  private makeBox(name: string, w: number, h: number, l: number, parent: Node, key: MatKey): Node {
    const node = new Node(name);
    node.parent = parent;
    const renderer = node.addComponent(MeshRenderer);
    renderer.mesh = this.meshFor(w.toFixed(2) + 'x' + h.toFixed(2) + 'x' + l.toFixed(2), w, h, l);
    renderer.material = this.mats.get(key)!;
    return node;
  }

  private worldX(c: number): number {
    return (c - (this.cols - 1) / 2) * this.cell;
  }

  private worldZ(r: number): number {
    return (r - (this.rows - 1) / 2) * this.cell;
  }

  /* ---------------- 输入 ---------------- */

  private bindInput(): void {
    input.on(Input.EventType.TOUCH_START, this.onPressStart, this);
    input.on(Input.EventType.TOUCH_MOVE, this.onPressMove, this);
    input.on(Input.EventType.TOUCH_END, this.onPressEnd, this);
    input.on(Input.EventType.TOUCH_CANCEL, this.onPressEnd, this);
    input.on(Input.EventType.MOUSE_DOWN, this.onPressStart, this);
    input.on(Input.EventType.MOUSE_MOVE, this.onPressMove, this);
    input.on(Input.EventType.MOUSE_UP, this.onPressEnd, this);
    input.on(Input.EventType.KEY_DOWN, this.onKeyDown, this);
  }

  private screenOf(e: EventTouch | EventMouse): Vec3 {
    const loc = (e as EventTouch).getUILocation
      ? (e as EventTouch).getUILocation()
      : (e as EventMouse).getUILocation();
    return new Vec3(loc.x, loc.y, 0);
  }

  private onPressStart(e: EventTouch | EventMouse): void {
    if (this.busy) return;
    this.dragStart = this.screenOf(e);
    this.pressStartAt = Date.now();
    this.pressMode = this.mode;
    this.liveDir = null;
  }

  private onPressMove(e: EventTouch | EventMouse): void {
    if (!this.dragStart || this.busy) return;
    const p = this.screenOf(e);
    const dx = p.x - this.dragStart.x;
    const dy = p.y - this.dragStart.y;
    if (this.mode === 'explore') {
      // 坦克式单摇杆：上下 = 前后，左右 = 转身（10.2）。单指、无第二摇杆。
      const dead = 16;
      const nx = Math.abs(dx) < dead ? 0 : Math.max(-1, Math.min(1, dx / 90));
      // UI 坐标 y 向上：往上拖 = dy > 0 = 前进
      const ny = Math.abs(dy) < dead ? 0 : Math.max(-1, Math.min(1, dy / 90));
      this.exploreTurn = nx;
      this.exploreForward = ny;
      return;
    }
    if (this.mode !== 'battle') return;
    if (Math.hypot(dx, dy) < SWIPE_MIN) return;
    const dir = this.directionOf(dx, dy);
    if (dir !== this.liveDir) {
      this.liveDir = dir;
      this.render();
    }
  }

  private onPressEnd(e: EventTouch | EventMouse): void {
    if (this.busy) return;
    const start = this.dragStart;
    this.dragStart = null;
    if (!start) return;
    if (this.pressMode !== this.mode) {
      this.exploreForward = 0;
      this.exploreTurn = 0;
      this.liveDir = null;
      return;
    }
    if (this.mode === 'result') {
      this.onResultTap();
      return;
    }
    if (this.mode === 'explore') {
      this.exploreForward = 0;
      this.exploreTurn = 0;
      return;
    }
    const p = this.screenOf(e);
    const dx = p.x - start.x;
    const dy = p.y - start.y;

    if (Math.hypot(dx, dy) < SWIPE_MIN) {
      // 点按 = 切换操控对象（角色 ↔ 符箓）；长按 = 主动结束回合。
      // 换武器不是免费操作，只能走过去拾取（9.1）。
      this.liveDir = null;
      if (Date.now() - this.pressStartAt >= 420) this.endPlayerTurn('长按结束回合');
      else this.cycleTalisman();
      return;
    }
    const dir = this.directionOf(dx, dy);
    this.liveDir = null;
    this.applySwipe(dir);
  }

  private onKeyDown(e: { keyCode?: number }): void {
    const code = e.keyCode ?? -1;
    if (code >= 49 && code <= 54) this.debugEquip(code - 49);
    else if (code === 82) this.restart();
  }

  /** 屏幕方向 → 武器方向名。屏幕向上 = 棋盘 r 减小。 */
  private directionOf(dx: number, dy: number): string {
    const up = dy > 0;
    const horizontal = Math.abs(dx) > Math.abs(dy) * 0.4;
    const vertical = Math.abs(dy) > Math.abs(dx) * 0.4;
    if (!horizontal) return up ? 'up' : 'down';
    if (!vertical) return dx > 0 ? 'right' : 'left';
    if (up) return dx > 0 ? 'upRight' : 'upLeft';
    return dx > 0 ? 'downRight' : 'downLeft';
  }

  /* ---------------- 行动 ---------------- */

  private currentWeapon(): WeaponDef {
    return this.session.weapon;
  }

  private activeTalisman(): { id: string; def: WeaponDef; pos: Cell } | undefined {
    return this.session.talismans.find(t => t.id === this.activeTalismanId);
  }

  private activeLabel(): string {
    const tal = this.activeTalisman();
    return tal ? tal.def.name : '角色（' + this.currentWeapon().name + '）';
  }

  /** 点按在「角色 → 符箓 1 → 符箓 2 → 角色」之间循环；没有符箓时点按 = 结束回合。 */
  private cycleTalisman(): void {
    const list = this.session.talismans;
    if (!list.length) {
      this.endPlayerTurn('点按结束回合');
      return;
    }
    const order: (string | null)[] = [null].concat(list.map(t => t.id));
    const at = order.indexOf(this.activeTalismanId);
    this.activeTalismanId = order[(at + 1) % order.length];
    console.log('[SwipeBattle] 操控对象 → ' + this.activeLabel());
    this.render();
  }

  /** 仅供调试钩子调用 */
  debugSwipe(dir: string): void {
    this.applySwipe(dir);
  }

  /** 14.6 要求「一轮只用一张武器卡」跑四遍，所以换起始武器 = 重开这一场 */
  debugEquip(indexOrId: number | string): void {
    const ids = ['shortsword', 'greatsword', 'spear', 'dagger', 'bow', 'shield'];
    const id = typeof indexOrId === 'number' ? ids[indexOrId] : String(indexOrId);
    if (!WEAPONS[id]) return;
    const wasExplore = this.mode === 'explore';
    this.debugWeaponId = id;
    this.rebuild();
    if (wasExplore) this.enterExplore(); else this.startBattle();
    console.log('[SwipeBattle] 起始武器 → ' + WEAPONS[id].name + '，房间重开');
  }

  /** 仅供调试/截图：把预测层钉在某个方向（null 清除），用来检查三层高亮同时可见 */
  debugHover(dir: string | null): Record<string, unknown> {
    this.liveDir = dir;
    this.render();
    return this.debugState();
  }

  /** 调试：直接激活某张符箓（null = 回到角色），与点按循环等价 */
  debugTalisman(id: string | null): Record<string, unknown> {
    this.activeTalismanId = id;
    this.render();
    return this.debugState();
  }

  /** 调试：激活并立刻使用，用来验证「点按选中 → 滑动」这条同源链路 */
  debugUseTalisman(id: string, dir: string): Record<string, unknown> {
    this.activeTalismanId = id;
    this.applySwipe(dir);
    return this.debugState();
  }

  /** 只解算不执行，用来验证高亮数据。操控符箓时解算符箓，否则解算角色——和真实输入同源。 */
  debugPreview(dir: string): Record<string, unknown> {
    const tal = this.activeTalisman();
    const def = tal ? tal.def : this.currentWeapon();
    const origin = tal ? tal.pos : this.session.player.pos;
    const res = resolveSwipe(this.grid, def, origin, dir);
    return {
      legal: res.legal,
      reason: res.reason,
      isStep: res.isStep,
      actor: this.activeLabel(),
      from: origin,
      segments: res.segments,
      bounceAt: res.bounceAt,
      bounceWallCells: res.bounceWallCells,
      hitUnitIds: res.hitUnitIds,
      damageCells: res.damageCells,
      bodyPath: res.bodyPath,
      endPos: res.endPos,
      moved: res.moved,
      bounces: res.bounces,
      reach: Array.from(tal ? this.computeTalismanReach(tal) : this.computeReach(this.currentWeapon()))
    };
  }

  debugState(): Record<string, unknown> {
    const s = this.session;
    return {
      mode: this.mode,
      room: this.room.name,
      roomId: this.room.id,
      roomIndex: this.roomIndex,
      cleared: this.cleared.slice(),
      card: this.card.skills,
      avatar: { x: Number(this.playerNode.position.x.toFixed(2)), z: Number(this.playerNode.position.z.toFixed(2)), heading: Number(this.exploreHeading.toFixed(2)) },
      weapon: this.currentWeapon().name,
      pos: s.player.pos,
      hp: s.player.hp,
      ap: s.apLeft,
      turn: s.turn,
      phase: s.phase,
      slimeDebt: s.slimeDebt,
      enemies: s.enemies.map(e => ({
        id: e.def.id, name: e.def.name, shape: e.def.shape,
        pos: { c: e.unit.pos.c, r: e.unit.pos.r },
        hp: Math.max(0, e.unit.hp), alive: this.grid.unitById(e.def.id) !== undefined,
        threat: e.threat.length
      })),
      threatCount: s.threat.length,
      threatHit: s.threat.some(t => t.c === s.player.pos.c && t.r === s.player.pos.r),
      actor: this.activeLabel(),
      talismans: s.talismans.map(t => ({ id: t.id, name: t.def.name, pos: t.pos })),
      terrain: this.grid.terrainEntries()
        .filter(t => t.terrain.visible)
        .map(t => t.cell.c + ',' + t.cell.r + ':' + t.terrain.kind + (t.terrain.weaponId ? '/' + t.terrain.weaponId : ''))
    };
  }

  /* --------- 探索层的调试钩子（脚本化验证用） --------- */

  /** 把角色放到某格（探索模式），用来看触发表、撞墙或直接进战斗 */
  debugPlace(c: number, r: number): Record<string, unknown> {
    this.playerNode.setPosition(this.worldX(c), 0, this.worldZ(r));
    this.updateExploreCamera();
    this.checkEncounter();
    return this.debugState();
  }

  /** 调试：跑一遍撞墙判定（格子坐标），用来验证探索层与战斗层用的是同一套墙 */
  debugBlockedAt(c: number, r: number): boolean {
    return this.blockedAt(this.worldX(c), this.worldZ(r));
  }

  debugStartBattle(): Record<string, unknown> {
    this.startBattle();
    return this.debugState();
  }

  debugResultTap(): Record<string, unknown> {
    this.onResultTap();
    return this.debugState();
  }

  /** 调试：直接判胜，用来验证「胜利 → 下一节车厢 / 通关」这条流程不用真的打完 */
  debugWin(): Record<string, unknown> {
    for (const slot of this.session.enemies) this.grid.removeUnit(slot.unit.id);
    this.session.phase = 'win';
    this.finishBattle();
    return this.debugState();
  }

  private applySwipe(dir: string): void {
    if (this.mode !== 'battle') return;
    const tal = this.activeTalisman();
    if (tal) {
      this.applyTalismanSwipe(tal, dir);
      return;
    }
    const weapon = this.currentWeapon();
    // 合法性交给规则层判定——它同时管 dirs（攻击）和 stepDirs（移步），
    // 在这里只查 dirs 会把移步方向整个拦掉（15.4 第 10 条）。
    const preview = resolveSwipe(this.grid, weapon, this.session.player.pos, dir);
    if (!preview.legal) {
      console.log('[SwipeBattle] ' + weapon.name + ' 不支持方向 ' + dir + '：' + preview.reason);
      this.render();
      return;
    }
    const report = this.session.swipe(dir);
    if (!report) {
      this.render();
      return;
    }
    this.hitCells = report.outcome.path.slice();
    this.busy = true;
    this.render();

    const parts: string[] = [];
    parts.push('落点 (' + report.outcome.endPos.c + ',' + report.outcome.endPos.r + ')');
    if (report.damage.length) {
      parts.push('伤害 ' + report.damage.map(d => d.unitId + ' -' + d.amount + (d.killed ? '(击倒)' : '')).join(' '));
    }
    if (report.traps.length) {
      parts.push('踩陷阱 ' + report.traps.map(t => t.kind + (t.damage ? ' -' + t.damage : ' ap-1')).join(' '));
    }
    if (report.pickup) parts.push('拾取 ' + report.pickup.name + '，旧武器掉在 (' + report.pickup.droppedAt.c + ',' + report.pickup.droppedAt.r + ')');
    console.log('[SwipeBattle] ' + weapon.name + ' ' + dir + ' → ' + parts.join('；') + '，ap 剩余 ' + report.apLeft);

    this.scheduleOnce(() => {
      this.hitCells = [];
      if (this.session.phase !== 'player') { this.finishBattle(); return; }
      if (report.apLeft <= 0) this.endPlayerTurn('ap 用完');
      else {
        this.busy = false;
        this.render();
      }
    }, 0.55);
  }

  /** 滑动符箓：攻击从符箓格发出、位移作用于角色、使用即消耗。与角色滑动共用 busy / 回合流程。 */
  private applyTalismanSwipe(tal: { id: string; def: WeaponDef; pos: Cell }, dir: string): void {
    const preview = resolveSwipe(this.grid, tal.def, tal.pos, dir);
    if (!preview.legal) {
      console.log('[SwipeBattle] ' + tal.def.name + ' 不能朝 ' + dir + '：' + preview.reason);
      this.render();
      return;
    }
    const report = this.session.useTalisman(tal.id, dir);
    if (!report) {
      this.render();
      return;
    }
    this.hitCells = (report.damage.length ? report.outcome.damageCells : report.outcome.path).slice();
    this.activeTalismanId = null;
    this.busy = true;
    this.render();

    const parts: string[] = [tal.def.name + ' ' + dir];
    if (report.damage.length) {
      parts.push('伤害 ' + report.damage.map(d => d.unitId + ' -' + d.amount + (d.killed ? '(击倒)' : '')).join(' '));
    }
    if (report.movedTo) parts.push('换位到 (' + report.movedTo.c + ',' + report.movedTo.r + ')');
    if (report.traps.length) parts.push('踩陷阱 ' + report.traps.map(t => t.kind + (t.damage ? ' -' + t.damage : ' ap-1')).join(' '));
    console.log('[SwipeBattle] ' + parts.join('；') + '，ap 剩余 ' + report.apLeft);

    this.scheduleOnce(() => {
      this.hitCells = [];
      if (this.session.phase !== 'player') { this.finishBattle(); return; }
      if (report.apLeft <= 0) this.endPlayerTurn('ap 用完');
      else {
        this.busy = false;
        this.render();
      }
    }, 0.55);
  }

  private endPlayerTurn(why: string): void {
    if (this.mode !== 'battle') { this.busy = false; this.render(); return; }
    if (this.session.phase !== 'player') {
      this.busy = false;
      this.render();
      return;
    }
    const r = this.session.endTurn();
    const moved = r.moves.map(m => m.unitId + ' (' + m.from.c + ',' + m.from.r + ')→(' + m.to.c + ',' + m.to.r + ')').join(' ');
    console.log('[SwipeBattle] ' + why + ' → 受 ' + r.damageTaken + ' 伤害' +
      (r.hits.length ? '（' + r.hits.map(h => h.unitId + ' ' + h.amount).join(' + ') + '）' : '') +
      '，HP ' + this.session.player.hp + '，第 ' + this.session.turn + ' 回合' +
      (moved ? '；敌人移动 ' + moved : '') + '，新红区 ' + this.session.threat.length + ' 格');
    this.busy = false;
    this.render();

    if (r.phase !== 'player') { this.finishBattle(); return; }
    // 粘液把 ap 扣成 0：这一回合什么都做不了，直接再过一次敌方回合（R7 G4）
    if (this.session.apLeft <= 0) {
      console.log('[SwipeBattle] 被粘液黏住，本回合无法行动');
      this.busy = true;
      this.scheduleOnce(() => { this.busy = false; this.endPlayerTurn('粘液空转'); }, 0.5);
    }
  }

  private restart(): void {
    this.hitCells = [];
    this.liveDir = null;
    this.busy = false;
    this.roomIndex = 0;
    this.cleared = [];
    this.rebuild();
    this.enterExplore();
    console.log('[SwipeBattle] 重开：' + this.room.name);
  }

  /** 房间重建会换掉 grid 与棋子引用，所以整块棋盘要重画。 */
  private rebuild(): void {
    const stale = this.boardRoot.children.slice();
    this.boardRoot.removeAllChildren();
    for (const child of stale) child.destroy();
    this.cellBase = [];
    this.cellReach = [];
    this.cellOverlay = [];
    this.cellTerrain = [];
    this.apPips = [];
    this.enemyViews = [];
    this.talismanViews = [];
    this.activeTalismanId = null;
    this.setupBattle();
    this.buildBoard();
    this.buildUnits();
    this.buildApPips();
    this.render();
  }

  /* ---------------- 探索层与可玩循环（第⑧~⑩步） ---------------- */

  private buildUi(): void {
    const canvasNode = new Node('UI');
    canvasNode.parent = this.node;
    canvasNode.layer = Layers.Enum.UI_2D;
    const canvas = canvasNode.addComponent(Canvas);
    const uiCamNode = new Node('UICamera');
    uiCamNode.parent = canvasNode;
    uiCamNode.layer = Layers.Enum.UI_2D;
    const uiCam = uiCamNode.addComponent(Camera);
    uiCam.projection = Camera.ProjectionType.ORTHO;
    uiCam.clearFlags = Camera.ClearFlag.DONT_CLEAR;
    uiCam.priority = 20;
    uiCam.visibility = Layers.Enum.UI_2D;
    canvas.cameraComponent = uiCam;

    this.hudTitle = this.makeLabel(canvasNode, 34, 500);
    this.hudStatus = this.makeLabel(canvasNode, 22, -500);
    this.hudHint = this.makeLabel(canvasNode, 26, -380);
  }

  private makeLabel(parent: Node, size: number, y: number): Label {
    const node = new Node('Hud');
    node.parent = parent;
    node.layer = Layers.Enum.UI_2D;
    node.addComponent(UITransform).setContentSize(700, 80);
    node.setPosition(0, y, 0);
    const label = node.addComponent(Label);
    label.fontSize = size;
    label.lineHeight = size + 8;
    label.color = new Color(236, 232, 214, 255);
    label.horizontalAlign = Label.HorizontalAlign.CENTER;
    label.verticalAlign = Label.VerticalAlign.CENTER;
    label.string = '';
    return label;
  }

  /**
   * HUD 改字。注意：不要调 label.updateRenderData(true)——预览里它会把这一个 Label 画成空白；
   * 直接赋 string 时偶发一层浅色残影（15.4 第 16 条），属于已知的 UI 小组件问题，不影响 3D 层。
   */
  private setHud(label: Label, text: string): void {
    label.string = text;
  }

  /** 回到探索：相机切越肩，战斗元素藏起来，网格不留痕（10.3：陷阱等战斗时才出现）。 */
  private enterExplore(): void {
    this.mode = 'explore';
    this.activeTalismanId = null;
    this.liveDir = null;
    this.hitCells = [];
    this.busy = false;
    this.exploreForward = 0;
    this.exploreTurn = 0;
    this.exploreHeading = 0;
    const at = this.session.player.pos;
    this.playerNode.setPosition(this.worldX(at.c), 0, this.worldZ(at.r));
    this.playerNode.setRotationFromEuler(0, 0, 0);
    this.playerNode.active = true;
    this.cam.enabled = false;
    this.exploreCam.enabled = true;
    this.updateExploreCamera();
    this.setHud(this.hudTitle, this.room.name);
    this.setHud(this.hudStatus, this.skillLine());
    this.setHud(this.hudHint, '拖动移动 · 靠近异常体进入战斗');
    this.hudHint.node.active = true;
    this.resultContinue = null;
    this.render();
  }

  private skillLine(): string {
    return '近战 ' + this.card.skills.melee + ' · 射击 ' + this.card.skills.firearms + ' · 神秘学 ' + this.card.skills.occult;
  }

  private updateExploreCamera(): void {
    const p = this.playerNode.position;
    const f = new Vec3(Math.sin(this.exploreHeading), 0, -Math.cos(this.exploreHeading));
    this.exploreCam.node.setPosition(p.x - f.x * 4.2, 2.6, p.z - f.z * 4.2);
    this.exploreCam.node.lookAt(new Vec3(p.x + f.x * 1.2, 1.15, p.z + f.z * 1.2));
  }

  private stepExplore(dt: number): void {
    if (this.exploreTurn !== 0) this.exploreHeading += this.exploreTurn * 2.4 * dt;
    if (this.exploreForward !== 0) {
      const step = 4.0 * this.exploreForward * dt;
      const dx = Math.sin(this.exploreHeading) * step;
      const dz = -Math.cos(this.exploreHeading) * step;
      const p = this.playerNode.position;
      let nx = p.x + dx;
      if (this.blockedAt(nx, p.z)) nx = p.x;
      let nz = p.z + dz;
      if (this.blockedAt(nx, nz)) nz = p.z;
      this.playerNode.setPosition(nx, 0, nz);
    }
    this.playerNode.setRotationFromEuler(0, (this.exploreHeading * 180) / Math.PI, 0);
    this.updateExploreCamera();
    this.checkEncounter();
  }

  /** 探索时人物是自由移动的，但墙仍占格：按身位四角判墙（10.1：互动元素对齐网格）。 */
  private blockedAt(x: number, z: number): boolean {
    const r = 0.3;
    for (const [dx, dz] of [[-r, -r], [r, -r], [-r, r], [r, r]]) {
      const c = Math.round((x + dx) / this.cell + (this.cols - 1) / 2);
      const rr = Math.round((z + dz) / this.cell + (this.rows - 1) / 2);
      if (c < 0 || rr < 0 || c >= this.cols || rr >= this.rows) return true;
      if (this.grid.isWall({ c, r: rr })) return true;
    }
    return false;
  }

  private checkEncounter(): void {
    const p = this.playerNode.position;
    for (const slot of this.session.aliveEnemies()) {
      const ex = this.worldX(slot.unit.pos.c);
      const ez = this.worldZ(slot.unit.pos.r);
      if (Math.hypot(p.x - ex, p.z - ez) < 1.9) {
        this.startBattle();
        return;
      }
    }
  }

  /** 传送到预设站位（10.3）：双方吸附到房间数据的格子，红区重新预告，网格显现。 */
  private startBattle(): void {
    if (this.mode !== 'explore') return;
    this.mode = 'battle';
    this.exploreForward = 0;
    this.exploreTurn = 0;
    const start = sq(this.room.start);
    this.session.player.pos = { c: start.c, r: start.r };
    this.grid.moveUnit('p', start);
    this.session.apLeft = this.session.weapon.ap;
    this.session.refreshThreat();
    this.playerNode.setPosition(this.worldX(start.c), 0, this.worldZ(start.r));
    this.playerNode.setRotationFromEuler(0, 0, 0);
    this.playerNode.active = true;
    this.exploreCam.enabled = false;
    this.cam.enabled = true;
    this.setHud(this.hudTitle, this.room.name);
    this.setHud(this.hudHint, '滑动攻击 · 点按切换符箓 · 长按结束回合');
    this.hudHint.node.active = true;
    this.render();
    console.log('[SwipeBattle] 遭遇战开始：' + this.room.name);
  }

  /** 战斗结束：胜 / 逃 / 负三种结算，全部落到同一个「点按继续」出口。 */
  private finishBattle(): void {
    this.mode = 'result';
    this.busy = false;
    this.liveDir = null;
    this.hitCells = [];
    const phase = this.session.phase;
    this.hudHint.node.active = true;
    if (phase === 'win') {
      if (this.cleared.indexOf(this.room.id) < 0) this.cleared.push(this.room.id);
      const last = this.roomIndex >= this.roomIds.length - 1;
      this.setHud(this.hudTitle, last ? '全部车厢已肃清' : this.room.name + ' · 已肃清');
      this.hudStatus.node.active = false;
      this.setHud(this.hudHint, last ? '点按重新开始' : '点按走进下一节车厢');
      this.resultContinue = () => {
        if (last) {
          this.roomIndex = 0;
          this.cleared = [];
        } else {
          this.roomIndex++;
        }
        this.rebuild();
        this.enterExplore();
      };
    } else if (phase === 'escape') {
      this.setHud(this.hudTitle, '逃出 ' + this.room.name);
      this.hudStatus.node.active = false;
      this.setHud(this.hudHint, '点按继续（异常体还在）');
      this.resultContinue = () => this.enterExplore();
    } else {
      this.setHud(this.hudTitle, '调查员倒下');
      this.hudStatus.node.active = false;
      this.setHud(this.hudHint, '点按从第一节车厢重来');
      this.resultContinue = () => {
        this.roomIndex = 0;
        this.cleared = [];
        this.rebuild();
        this.enterExplore();
      };
    }
    this.render();
    console.log('[SwipeBattle] 战斗结束：' + phase + '（点按继续）');
  }

  private onResultTap(): void {
    const next = this.resultContinue;
    this.resultContinue = null;
    if (next) next();
  }

  /* ---------------- 渲染 ---------------- */

  private render(): void {
    if (!this.grid || !this.session) return;
    const exploring = this.mode === 'explore';
    const weapon = this.currentWeapon();
    const player = this.session.player;
    const tal = this.activeTalisman();
    const actorDef = tal ? tal.def : weapon;
    const actorPos = tal ? tal.pos : player.pos;
    const threat = this.session.threat;
    const isThreat = (c: number, r: number) => !exploring && threat.some(t => t.c === c && t.r === r);
    const isHit = (c: number, r: number) => !exploring && this.hitCells.some(t => t.c === c && t.r === r);

    let live: SwipeOutcome | null = null;
    if (!exploring && this.liveDir && !this.busy) {
      live = resolveSwipe(this.grid, actorDef, actorPos, this.liveDir);
      if (!live.legal) live = null;
    }

    this.reachSet = !exploring && this.session.apLeft > 0 && !this.busy
      ? (tal ? this.computeTalismanReach(tal) : this.computeReach(weapon))
      : new Set<string>();

    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const base = this.cellBase[r][c];
        const reachOv = this.cellReach[r][c];
        const overlay = this.cellOverlay[r][c];
        const marker = this.cellTerrain[r][c];

        // 敌人脚下的格子不铺红：红色底 + 红色棋子会糊成一片，看不清敌人站在哪。
        // 玩家脚下的红要保留——「我正站在红区里」是这一层最重要的信息（第 7 节）。
        const standing = this.grid.unitAt({ c, r });
        const hideThreat = standing !== undefined && standing.side === 'enemy';
        base.material = this.grid.isWall({ c, r })
          ? this.mats.get('wall')!
          : this.mats.get(!hideThreat && isThreat(c, r) ? 'threat' : 'floor')!;

        let ov: MatKey | null = null;
        if (live) {
          // 符箓的预测层：火力覆盖区直接画成命中色（2×2 是它唯一要看清的东西），
          // 传送符画落点。角色的武器仍由棋子本体表达命中（15.4 第 7 条）。
          const blast = tal !== undefined && tal.def.aoe !== undefined
            && live.damageCells.some(d => d.c === c && d.r === r);
          const blinkTo = tal !== undefined && tal.def.aoe === undefined
            && live.endPos.c === c && live.endPos.r === r;
          if (blast) ov = 'hit';
          else if (blinkTo) ov = 'end';
          else if (live.bounceAt.some(d => d.c === c && d.r === r)) ov = 'bounce';
          else if (live.segments[0].some(d => d.c === c && d.r === r)) ov = 'predict';
          else if (live.segments.some((seg, i) => i > 0 && seg.some(d => d.c === c && d.r === r))) ov = 'predict2';
          else if (tal === undefined && live.endPos.c === c && live.endPos.r === r) ov = 'end';
        } else if (isHit(c, r)) {
          ov = 'hit';
        }
        overlay.node.active = ov !== null;
        if (ov) overlay.material = this.mats.get(ov)!;

        const showReach = this.session.apLeft > 0 && !this.busy && this.reachSet.has(c + ',' + r);
        reachOv.node.active = showReach;
        // 可达且被威胁 = 决策发生的地方（第 8 节），必须和安全的可达格区分开
        if (showReach) reachOv.material = this.mats.get(isThreat(c, r) ? 'reachDanger' : 'reach')!;

        this.renderTerrain(marker, c, r);
      }
    }

    // 容器本身贴地，高度由子节点（body / cap）各自偏移，否则整只棋子会悬空。
    // 探索时棋子由摇杆自由驱动，不再吸附到格心。
    if (!exploring) this.playerNode.setPosition(this.worldX(player.pos.c), 0, this.worldZ(player.pos.r));
    this.playerNode.active = this.mode === 'explore' ? true : this.session.player.hp > 0;

    this.session.enemies.forEach((slot, i) => {
      const view = this.enemyViews[i];
      if (!view) return;
      const alive = this.grid.unitById(slot.unit.id) !== undefined;
      view.node.setPosition(this.worldX(slot.unit.pos.c), 0, this.worldZ(slot.unit.pos.r));
      view.node.active = alive;
      const targeted = alive && ((live !== null && live.hitUnitIds.indexOf(slot.unit.id) >= 0)
        || this.hitCells.some(hc => hc.c === slot.unit.pos.c && hc.r === slot.unit.pos.r));
      const key: MatKey = targeted ? 'hit' : (slot.def.shape === 'row' ? 'enemy2' : 'enemy');
      const topKey: MatKey = targeted ? 'hit' : (slot.def.shape === 'row' ? 'enemy2Top' : 'enemyTop');
      view.body.material = this.mats.get(key)!;
      view.top.material = this.mats.get(topKey)!;
    });

    // 符箓：用掉的整张消失；当前操控的那张放大发白，这是唯一的「你在滑谁」提示。
    // 探索时符箓也是战斗元素（10.3），藏起来。
    this.talismanViews.forEach(view => {
      const live = this.session.talismans.find(t => t.id === view.id);
      view.node.active = live !== undefined && !exploring;
      if (!live) return;
      view.node.setPosition(this.worldX(live.pos.c), 0, this.worldZ(live.pos.r));
      const active = live.id === this.activeTalismanId;
      view.node.setScale(active ? 1.35 : 1, active ? 1.35 : 1, active ? 1.35 : 1);
      const key: MatKey = active ? 'talismanOn' : (live.def.id === 'talisman_fire' ? 'talismanFire' : 'talismanBlink');
      view.body.material = this.mats.get(key)!;
    });

    for (let i = 0; i < this.apPips.length; i++) {
      this.apPips[i].node.active = !exploring;
      this.apPips[i].material = this.mats.get(i < this.session.apLeft ? 'apOn' : 'apOff')!;
    }

    // 状态行：文本只用来读状态，不用来解释规则（规则的表达仍然是高亮）
    if (this.hudStatus) {
      this.hudStatus.node.active = this.mode !== 'result';
      if (this.mode === 'battle') {
        const foes = this.session.aliveEnemies().map(e => e.def.name + ' ' + Math.max(0, e.unit.hp)).join(' · ');
        this.setHud(this.hudStatus, 'HP ' + Math.max(0, this.session.player.hp) + ' · ' + foes + ' · 第 ' + this.session.turn + ' 回合');
      } else if (this.mode === 'explore') {
        this.setHud(this.hudStatus, this.skillLine());
      }
    }
  }

  /** 暗置陷阱没翻开之前不画（13.5：战斗开始才显现，调查未揭示时保持暗置）。探索时全部不画（10.3）。 */
  private renderTerrain(marker: MeshRenderer, c: number, r: number): void {
    const terrain = this.grid.terrainAt({ c, r });
    if (this.mode === 'explore' || !terrain || !terrain.visible || this.grid.isWall({ c, r })) {
      marker.node.active = false;
      return;
    }
    const art = TERRAIN_ART[terrain.kind];
    marker.node.active = true;
    marker.node.setScale(art.scale);
    marker.node.setPosition(this.worldX(c), art.y, this.worldZ(r));
    marker.material = this.mats.get(art.key)!;
  }

  /** 方案四第 8 节：可达层只标「这一滑会落到哪」，不标命中路径（路径由预测层负责）。 */
  private computeReach(weapon: WeaponDef): Set<string> {
    const out = new Set<string>();
    const self = this.session.player.pos;
    for (const dir of dirNames(weapon.dirs).concat(stepNames(weapon.stepDirs))) {
      const res = resolveSwipe(this.grid, weapon, self, dir);
      if (!res.legal || !res.moved) continue;
      out.add(res.endPos.c + ',' + res.endPos.r);
    }
    out.delete(self.c + ',' + self.r);
    return out;
  }

  /** 符箓的可达层：火符标「瞄准点」，传送符标「落点」——都不画命中路径（预测层负责）。 */
  private computeTalismanReach(tal: { id: string; def: WeaponDef; pos: Cell }): Set<string> {
    const out = new Set<string>();
    if (tal.def.aoe === undefined) {
      if (this.grid.isFree(tal.pos)) out.add(tal.pos.c + ',' + tal.pos.r);
      return out;
    }
    for (const dir of dirNames(tal.def.dirs)) {
      const res = resolveSwipe(this.grid, tal.def, tal.pos, dir);
      if (!res.legal || !res.damageCells.length) continue;
      const aim = res.damageCells[0];
      out.add(aim.c + ',' + aim.r);
    }
    return out;
  }

  /** 预览窗口/手机横竖屏变化时重新适配；探索模式下还要推进角色与相机。 */
  update(dt: number): void {
    if (!this.cam || !this.exploreCam) return;
    const size = screen.windowSize;
    if (size.height > 0) {
      const aspect = size.width / size.height;
      if (Math.abs(aspect - this.lastAspect) > 0.01) this.fitCamera();
    }
    if (this.mode === 'explore') this.stepExplore(Math.min(dt, 0.05));
  }
}
