import { BattleGrid, Cell, sameCell } from './BattleGrid';
import { DIRS, dirNames, stepNames, WeaponDef } from './WeaponDefs';

export interface SwipeOutcome {
  legal: boolean;
  reason: string;
  /** true = 这一滑只是移步，不产生任何攻击 / 弹射。见方案四 4.5。 */
  isStep: boolean;
  /** 攻击实际经过的格子，按顺序；弹射时跨段连续排列。 */
  path: Cell[];
  /** 弹射分段。近战恒为一段。 */
  segments: Cell[][];
  /** 真正受伤害的格子（endOnly 只取终点）。 */
  damageCells: Cell[];
  hitUnitIds: string[];
  /** 每次弹射撞上的那一格（墙或出界外的邻格）。 */
  bounceWallCells: Cell[];
  /** 每次弹射发生时箭所在的格（即上一段的末端），可视化标「在这里拐弯」。 */
  bounceAt: Cell[];
  endPos: Cell;
  moved: boolean;
  /**
   * 身体真正走过的格子（有序，不含起点）。陷阱只认这条线，不认弹道 / 剑气：
   * 单手剑在 (2,7) 向上打空，身体只到 (2,6)，(2,5) 的陷阱不该被引爆（R7 G2）。
   */
  bodyPath: Cell[];
  truncatedByWall: boolean;
  bounces: number;
}

function illegal(reason: string, from: Cell): SwipeOutcome {
  return {
    legal: false, reason, isStep: false, path: [], segments: [], damageCells: [],
    hitUnitIds: [], bounceWallCells: [], bounceAt: [], endPos: { c: from.c, r: from.r }, moved: false,
    bodyPath: [], truncatedByWall: false, bounces: 0
  };
}

/**
 * 一次方向滑动的全部结算。纯函数，不修改 grid。
 * 攻击方向会被弹射改变，但位移始终沿原始滑动方向 —— 后坐力不会因为你射歪而变向。
 */
export function resolveSwipe(grid: BattleGrid, weapon: WeaponDef, from: Cell, dirName: string): SwipeOutcome {
  const base = DIRS[dirName];
  if (!base) return illegal('未知方向 ' + dirName, from);
  if (dirNames(weapon.dirs).indexOf(dirName) < 0) {
    // 不是攻击方向：看它是否属于这套武器的「移步」方向集
    if (stepNames(weapon.stepDirs).indexOf(dirName) >= 0) return resolveStep(grid, from, dirName);
    return illegal(weapon.name + '不能用' + dirName + '方向', from);
  }

  const path: Cell[] = [];
  const segments: Cell[][] = [[]];
  const hitUnitIds: string[] = [];
  const bounceWallCells: Cell[] = [];
  let dc = base.dc;
  let dr = base.dr;
  let cursor: Cell = { c: from.c, r: from.r };
  let remaining = weapon.atkLen;
  let bounces = 0;
  let truncatedByWall = false;
  let stoppedAtUnit = false;

  while (remaining > 0) {
    const next: Cell = { c: cursor.c + dc, r: cursor.r + dr };

    if (grid.blocks(next)) {
      if (weapon.ranged && bounces < weapon.bounce) {
        const reflected = reflect(dc, dr, grid, cursor);
        if (!reflected) {
          truncatedByWall = true;
          break;
        }
        // 界内的墙直接记墙格；撞棋盘边界时记箭所在的格，否则这一格在画面外没法标注
        bounceWallCells.push(grid.inBounds(next) ? { c: next.c, r: next.r } : { c: cursor.c, r: cursor.r });
        dc = reflected.dc;
        dr = reflected.dr;
        bounces++;
        segments.push([]);
        continue;
      }
      truncatedByWall = true;
      break;
    }

    path.push(next);
    segments[segments.length - 1].push(next);
    cursor = next;
    remaining--;

    const unit = grid.unitAt(next);
    if (unit && !sameCell(next, from)) {
      hitUnitIds.push(unit.id);
      if (weapon.hit === 'firstUnit') {
        stoppedAtUnit = true;
        break;
      }
    }
  }

  const bounceAt: Cell[] = [];
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (seg.length) bounceAt.push({ c: seg[seg.length - 1].c, r: seg[seg.length - 1].r });
  }

  const damageCells = weapon.aoe === '2x2'
    ? aoe2x2(path.slice(-1), dc, dr)
    : weapon.hit === 'endOnly' ? path.slice(-1) : path;
  // 范围伤害可能打到路径之外的单位：命中名单要按 damageCells 补一遍（棋子染色的依据）
  if (weapon.aoe) {
    for (const cell of damageCells) {
      const unit = grid.unitAt(cell);
      if (unit && hitUnitIds.indexOf(unit.id) < 0) hitUnitIds.push(unit.id);
    }
  }
  const move = resolveMove(grid, weapon, from, base);

  return {
    legal: true,
    reason: stoppedAtUnit ? '命中单位后停止' : truncatedByWall ? '被墙截断' : 'ok',
    isStep: false,
    path,
    segments,
    damageCells,
    hitUnitIds,
    bounceWallCells,
    bounceAt,
    endPos: move.pos,
    moved: move.moved,
    bodyPath: move.path,
    truncatedByWall,
    bounces
  };
}

/** 移步：沿滑动方向走 1 格，不产生任何攻击。弓靠它打破「斜向移动锁死半张盘」的问题。 */
function resolveStep(grid: BattleGrid, from: Cell, dirName: string): SwipeOutcome {
  const d = DIRS[dirName];
  const next: Cell = { c: from.c + d.dc, r: from.r + d.dr };
  const canMove = grid.isFree(next);
  return {
    legal: true,
    reason: canMove ? '移步' : '移步被阻挡',
    isStep: true,
    path: [], segments: [[]], damageCells: [], hitUnitIds: [], bounceWallCells: [], bounceAt: [],
    endPos: canMove ? next : { c: from.c, r: from.r },
    moved: canMove,
    bodyPath: canMove ? [next] : [],
    truncatedByWall: !canMove,
    bounces: 0
  };
}

/**
 * 45° 入射 → 45° 反射。撞竖直面翻转 dc，撞水平面翻转 dr。
 * 斜向箭撞「对角相邻」的墙时射线正好穿过格角，几何上没有唯一反射面，
 * 这里约定按竖直面处理（关卡里的墙多为竖直走廊壁）。因为三层高亮会把
 * 完整折线预先画出来，玩家从不需要猜这条约定。
 * 三面全堵（死角）不弹。
 */
function reflect(dc: number, dr: number, grid: BattleGrid, at: Cell): { dc: number; dr: number } | null {
  const horizBlocked = dc !== 0 && grid.blocks({ c: at.c + dc, r: at.r });
  const vertBlocked = dr !== 0 && grid.blocks({ c: at.c, r: at.r + dr });
  if (horizBlocked && vertBlocked) return null;
  if (vertBlocked && !horizBlocked) return { dc, dr: -dr };
  return { dc: -dc, dr };
}

/**
 * 2×2 范围：以终点为近角，向攻击方向展开。
 * 斜向时就是「终点 + 两个正交邻格 + 对角格」；正交方向没有唯一的侧面，
 * 统一向屏幕下方（dr>0）/ 右方（dc>0）多展开一格——高亮会先把这 4 格画出来，
 * 玩家不需要自己推这条约定（同 5 节的格角约定）。
 */
function aoe2x2(endCells: Cell[], dc: number, dr: number): Cell[] {
  if (!endCells.length) return [];
  const e = endCells[0];
  const sideC = dc !== 0 ? dc : 1;
  const sideR = dr !== 0 ? dr : 1;
  return [
    { c: e.c, r: e.r },
    { c: e.c + sideC, r: e.r },
    { c: e.c, r: e.r + sideR },
    { c: e.c + sideC, r: e.r + sideR }
  ];
}

function resolveMove(grid: BattleGrid, weapon: WeaponDef, from: Cell, base: { dc: number; dr: number }):
  { pos: Cell; moved: boolean; path: Cell[] } {
  const stay = { pos: { c: from.c, r: from.r }, moved: false, path: [] as Cell[] };

  // swap（与符箓换位）不是位移：目标格由调用方决定，这里只让被滑动的对象留在原地
  if (weapon.moveKind === 'none' || weapon.moveKind === 'swap' || weapon.moveLen <= 0) return stay;

  if (weapon.moveKind === 'teleport') {
    const target: Cell = { c: from.c + base.dc * weapon.moveLen, r: from.r + base.dr * weapon.moveLen };
    // 传送「无视地形」：中途不经过任何格子，只有落点算停留（方案四 4.1）
    return grid.isFree(target) ? { pos: target, moved: true, path: [target] } : stay;
  }

  const sign = weapon.moveKind === 'same' ? 1 : -1;
  let cur: Cell = { c: from.c, r: from.r };
  const path: Cell[] = [];
  for (let i = 0; i < weapon.moveLen; i++) {
    const next: Cell = { c: cur.c + base.dc * sign, r: cur.r + base.dr * sign };
    if (!grid.isFree(next)) break;
    cur = next;
    path.push(next);
    // 尖刺停止位移：停在陷阱格上——踩上去才算触发，陷阱不是阻挡物，
    // 所以不适用 4.4 的「停在阻挡前」（R7 G3）
    if (grid.isSpike(next)) break;
  }
  return { pos: cur, moved: path.length > 0, path };
}

/** 该武器从这一格出发所有合法方向的落点，供「可达层」高亮使用。 */
export function reachableEndPositions(grid: BattleGrid, weapon: WeaponDef, from: Cell): Cell[] {
  const out: Cell[] = [];
  for (const name of dirNames(weapon.dirs)) {
    const res = resolveSwipe(grid, weapon, from, name);
    if (res.legal && !out.some(c => sameCell(c, res.endPos))) out.push(res.endPos);
  }
  return out;
}
