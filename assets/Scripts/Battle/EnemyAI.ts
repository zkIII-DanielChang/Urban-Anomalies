import { BattleGrid, Cell, sameCell } from './BattleGrid';
import { DIRS } from './WeaponDefs';

export type ThreatShape = 'cross' | 'row';

export interface EnemyDef {
  id: string;
  name: string;
  hp: number;
  /** 伤害骰（方案四 2.2：命中确定、伤害用 CoC 骰）。站在几个敌人的红区里就各掷一次。 */
  atk: string;
  /** 每回合移动格数，0 = 不动 */
  move: number;
  shape: ThreatShape;
  /** cross 形状的每臂格数（方案四 7.1：从自身相邻格起算，遇墙/边界截断，不含自身） */
  range: number;
}

const ORTHO = ['up', 'down', 'left', 'right'];

/**
 * 红区。遇墙或棋盘边界截断——墙对大剑是牢笼、对弓箭是弹药库，对红区则是掩体。
 * - `cross`：正交十字，每臂 `range` 格，不含自身所在格。
 * - `row`：同一行向左右延伸，遇墙/边界截断，**含自身所在格**（方案四 R7 G8 口径）。
 */
export function threatCells(grid: BattleGrid, from: Cell, def: EnemyDef): Cell[] {
  if (def.shape === 'row') return rowThreat(grid, from);

  const out: Cell[] = [];
  for (const name of ORTHO) {
    const d = DIRS[name];
    let c = from.c;
    let r = from.r;
    for (let i = 0; i < def.range; i++) {
      const next: Cell = { c: c + d.dc, r: r + d.dr };
      if (!grid.inBounds(next) || grid.isWall(next)) break;
      out.push(next);
      c = next.c;
      r = next.r;
    }
  }
  return out;
}

function rowThreat(grid: BattleGrid, from: Cell): Cell[] {
  const out: Cell[] = [{ c: from.c, r: from.r }];
  for (const dc of [-1, 1]) {
    let c = from.c + dc;
    for (;;) {
      const cell: Cell = { c, r: from.r };
      if (!grid.inBounds(cell) || grid.isWall(cell)) break;
      out.push(cell);
      c += dc;
    }
  }
  return out;
}

/** 朝目标走一格：距离大的轴优先，被挡就试另一轴，都不通就原地。 */
export function chaseStep(grid: BattleGrid, from: Cell, target: Cell): Cell {
  const dc = Math.sign(target.c - from.c);
  const dr = Math.sign(target.r - from.r);
  const alongC: Cell = { c: from.c + dc, r: from.r };
  const alongR: Cell = { c: from.c, r: from.r + dr };
  const candidates = Math.abs(target.c - from.c) >= Math.abs(target.r - from.r)
    ? [alongC, alongR]
    : [alongR, alongC];
  for (const cell of candidates) {
    if (sameCell(cell, from)) continue;  // 某一轴距离为 0 时该轴候选就是自己，不算移动
    if (dc === 0 && cell.c !== from.c) continue;
    if (dr === 0 && cell.r !== from.r) continue;
    if (grid.isFree(cell)) return cell;
  }
  return { c: from.c, r: from.r };
}

/** 按 `move` 格数追击。走到目的地或走不动为止。 */
export function chase(grid: BattleGrid, from: Cell, target: Cell, steps: number): Cell {
  let cur = from;
  for (let i = 0; i < steps; i++) {
    const next = chaseStep(grid, cur, target);
    if (next.c === cur.c && next.r === cur.r) break;
    cur = next;
  }
  return cur;
}
