import { BattleGrid, Cell, TerrainKind } from './BattleGrid';
import { BattleSession } from './BattleSession';
import { EnemyDef } from './EnemyAI';
import { Rng } from './Dice';
import { TALISMANS, WEAPONS, WeaponDef } from './WeaponDefs';

/** 第 14.1 节用的记法：A1 = 左下角第一列第一格起算，字母是列、数字是行。 */
export function sq(notated: string): Cell {
  const col = notated.charCodeAt(0) - 65;
  const row = Number(notated.slice(1)) - 1;
  return { c: col, r: row };
}

export interface TerrainSpec {
  at: string;
  kind: TerrainKind;
  weaponId?: string;
  /** false = 暗置（纸面小纸片正面朝下） */
  visible?: boolean;
}

export interface EnemySpec {
  at: string;
  def: EnemyDef;
}

/** 符箓刷新点：刷在角色周围 1~2 格（方案四 9.1）。 */
export interface TalismanSpec {
  at: string;
  id: string;
}

export interface RoomDef {
  id: string;
  name: string;
  cols: number;
  rows: number;
  start: string;
  /** 方案四 9.1：角色同时只持 1 把武器，其余靠盘面刷新点拾取 */
  startWeapon: string;
  walls: string[];
  terrain: TerrainSpec[];
  enemies: EnemySpec[];
  /** 第七步：盘面上的可滑动对象。位置就是它们的战术价值（火符是炮位，传送符是落点） */
  talismans: TalismanSpec[];
}

/**
 * 方案四 14.6「末班车厢」——第二轮纸面原型专用房，也是第一个手工房间的数字版。
 * 坐标全部按文档原文写，改文档就改这里，不另开一套。
 */
export const LAST_TRAIN: RoomDef = {
  id: 'last_train',
  name: '末班车厢',
  cols: 6,
  rows: 8,
  start: 'D8',
  startWeapon: 'shortsword',
  // F5+F6 是成片的竖直墙（14.5 要求：至少两块竖直墙形成弹射通道，孤立单格会走格角约定）
  walls: ['A4', 'E3', 'F5', 'F6'],
  terrain: [
    // 争夺格：刷新点故意压在 E2 的整行红区里
    { at: 'E4', kind: 'weapon', weaponId: 'greatsword' },
    { at: 'C7', kind: 'spike', visible: true },
    { at: 'B6', kind: 'slime', visible: false },
    { at: 'A1', kind: 'exit' }
  ],
  enemies: [
    {
      at: 'C5',
      def: { id: 'e1', name: '末班地铁乘客', hp: 28, atk: '1D6+6', move: 1, shape: 'cross', range: 4 }
    },
    {
      at: 'D4',
      def: { id: 'e2', name: '电梯陌生人', hp: 28, atk: '1D6+6', move: 0, shape: 'row', range: 0 }
    }
  ],
  // D7 的火符：站原地就能砸到 E2（终点 D4 + 2×2），是「远程炮台」的实证
  // B8 的传送符：1 ap 换位到 B8，比走过去省一步，且不踩红区
  talismans: [
    { at: 'D7', id: 'talisman_fire' },
    { at: 'B8', id: 'talisman_blink' }
  ]
};

/**
 * 驾驶室（BOSS）。第一个可玩版本的最后一节。
 * 墙是两段成片：A4+A5 竖墙、E1+F1 横墙——一段给近战当掩体，一段给弓当弹射面。
 * 数值全部待实测：BOSS 48 血 / 1D6+5、检票员 24 血——第一版的目标是 8 回合内能打完。
 */
export const BOSS_CAR: RoomDef = {
  id: 'boss_car',
  name: '驾驶室',
  cols: 6,
  rows: 8,
  start: 'D8',
  startWeapon: 'shortsword',
  walls: ['A4', 'A5', 'E1', 'F1'],
  terrain: [
    { at: 'B5', kind: 'weapon', weaponId: 'greatsword' },
    { at: 'B7', kind: 'spike', visible: true },
    { at: 'A1', kind: 'exit' }
  ],
  enemies: [
    { at: 'D3', def: { id: 'boss', name: '无面者', hp: 48, atk: '1D6+5', move: 1, shape: 'cross', range: 4 } },
    { at: 'B6', def: { id: 'm1', name: '检票员', hp: 24, atk: '1D6+4', move: 0, shape: 'row', range: 0 } }
  ],
  // 站在 D8 用火符向上：终点 D3 正好是无面者（2×2 再扩一圈）
  talismans: [{ at: 'D6', id: 'talisman_fire' }]
};

export const ROOMS: Readonly<Record<string, RoomDef>> = { last_train: LAST_TRAIN, boss_car: BOSS_CAR };

/** 第一个可玩版本的两节车厢：普通车厢 → 驾驶室。打完全部即通关。 */
export const RUN_ROOMS: string[] = ['last_train', 'boss_car'];

export interface BuildOptions {
  /** 角色卡导出的武器（技能值改了 atkLen / ap） */
  weapon?: WeaponDef;
  /** 神秘学决定能带几张符箓（0~2） */
  talismanLimit?: number;
}

/** 房间数据 → 可直接开打的盘面。单位、地形、红区全部由数据决定，渲染层不参与判定。 */
export function buildRoom(room: RoomDef, rng: Rng = Math.random, opts: BuildOptions = {}): { grid: BattleGrid; session: BattleSession } {
  const grid = new BattleGrid(room.cols, room.rows);
  for (const w of room.walls) grid.addWall(sq(w));
  for (const t of room.terrain) grid.setTerrain(sq(t.at), t.kind, { weaponId: t.weaponId, visible: t.visible });

  const start = sq(room.start);
  const player = { id: 'p', side: 'player' as const, hp: 100, maxHp: 100, pos: start };
  grid.addUnit(player);

  // 14.6 要求「一轮只用一张武器卡」横向比，所以起始武器允许被覆盖，但只影响这一场
  const session = new BattleSession(grid, player, opts.weapon || WEAPONS[room.startWeapon], rng);
  for (const e of room.enemies) {
    session.addEnemy(
      { id: e.def.id, side: 'enemy', hp: e.def.hp, maxHp: e.def.hp, pos: sq(e.at) },
      e.def
    );
  }
  const limit = opts.talismanLimit === undefined ? room.talismans.length : opts.talismanLimit;
  for (const t of room.talismans.slice(0, Math.max(0, limit))) session.addTalisman(TALISMANS[t.id], sq(t.at));
  session.refreshThreat();
  return { grid, session };
}
