export type DirSet = 'ortho4' | 'diag4' | 'all8';
export type HitRule = 'allPath' | 'firstUnit' | 'endOnly';
export type MoveKind = 'same' | 'reverse' | 'none' | 'teleport' | 'swap';

export interface Vec2 {
  dc: number;
  dr: number;
}

export interface WeaponDef {
  id: string;
  name: string;
  /** 攻击方向集 */
  dirs: DirSet;
  /** 只走位、不开火的方向集；null = 该武器没有独立移步。见方案四 4.5。 */
  stepDirs: DirSet | null;
  atkLen: number;
  hit: HitRule;
  moveKind: MoveKind;
  moveLen: number;
  /**
   * 可选第七字段：连招。同一回合内对同一目标的第 2 次及以后命中，追加这个骰。
   * ap=3 的匕首因此最多吃到 3 次。见方案四 4.3 / 17.8。
   */
  combo?: string;
  /** 可选第七字段：命中终点后的范围伤害。`2x2` = 以终点为近角、沿攻击方向展开。 */
  aoe?: '2x2';
  ap: number;
  damage: string;
  bounce: number;
  ranged: boolean;
}

/** r 轴向下为正：r=0 是屏幕上边（敌方），r=rows-1 是下边（我方）。 */
export const DIRS: Readonly<Record<string, Vec2>> = {
  up: { dc: 0, dr: -1 },
  down: { dc: 0, dr: 1 },
  left: { dc: -1, dr: 0 },
  right: { dc: 1, dr: 0 },
  upLeft: { dc: -1, dr: -1 },
  upRight: { dc: 1, dr: -1 },
  downLeft: { dc: -1, dr: 1 },
  downRight: { dc: 1, dr: 1 }
};

const ORTHO4 = ['up', 'down', 'left', 'right'];
const DIAG4 = ['upLeft', 'upRight', 'downLeft', 'downRight'];
const ALL8 = ORTHO4.concat(DIAG4);

export function dirNames(set: DirSet): string[] {
  return set === 'ortho4' ? ORTHO4.slice() : set === 'diag4' ? DIAG4.slice() : ALL8.slice();
}

export function stepNames(set: DirSet | null): string[] {
  return set ? dirNames(set) : [];
}

export const WEAPONS: Readonly<Record<string, WeaponDef>> = {
  shortsword: { id: 'shortsword', name: '单手剑', dirs: 'ortho4', stepDirs: null, atkLen: 3, hit: 'allPath', moveKind: 'same', moveLen: 1, ap: 2, damage: '1D6+1', bounce: 0, ranged: false },
  greatsword: { id: 'greatsword', name: '大剑', dirs: 'ortho4', stepDirs: null, atkLen: 5, hit: 'allPath', moveKind: 'same', moveLen: 2, ap: 1, damage: '2D6', bounce: 0, ranged: false },
  spear: { id: 'spear', name: '长枪', dirs: 'ortho4', stepDirs: null, atkLen: 6, hit: 'allPath', moveKind: 'none', moveLen: 0, ap: 2, damage: '1D8', bounce: 0, ranged: false },
  dagger: { id: 'dagger', name: '匕首', dirs: 'all8', stepDirs: null, atkLen: 1, hit: 'allPath', moveKind: 'same', moveLen: 1, ap: 3, damage: '1D4+2', bounce: 0, ranged: false, combo: '1D4' },
  bow: { id: 'bow', name: '弓', dirs: 'diag4', stepDirs: 'ortho4', atkLen: 6, hit: 'firstUnit', moveKind: 'reverse', moveLen: 1, ap: 2, damage: '1D6+1', bounce: 1, ranged: true },
  shield: { id: 'shield', name: '盾', dirs: 'ortho4', stepDirs: null, atkLen: 1, hit: 'firstUnit', moveKind: 'none', moveLen: 0, ap: 2, damage: '1D3+2', bounce: 0, ranged: false }
};

/**
 * 符箓：盘面上的第二个「可滑动对象」（方案四第九节）。不是武器，不能捡、不进武器栏。
 * - 攻击从**符箓所在格**发出，位移作用于**角色**（`move` 字段一直描述角色）。
 * - 使用即消耗。
 * - 不阻挡移动与弹道：它是贴在/落在地上的纸片，不是墙。
 */
export const TALISMANS: Readonly<Record<string, WeaponDef>> = {
  // 2D4、触及 3、终点 2×2；角色原地不动，是「站桩炮台」
  talisman_fire: { id: 'talisman_fire', name: '符箓·火', dirs: 'all8', stepDirs: null, atkLen: 3, hit: 'endOnly', moveKind: 'none', moveLen: 0, ap: 1, damage: '2D4', bounce: 0, ranged: false, aoe: '2x2' },
  // 无攻击；用掉后角色落到符箓所在格（R8：没有长度控制，「任意距离」不可判定）。
  // moveKind = swap：角色与符箓换位。resolveMove 不处理它（那个函数描述「被滑动的对象」自己），
  // 由 BattleSession.useTalisman 读这个字段执行。
  talisman_blink: { id: 'talisman_blink', name: '符箓·传送', dirs: 'all8', stepDirs: null, atkLen: 0, hit: 'endOnly', moveKind: 'swap', moveLen: 0, ap: 1, damage: '0', bounce: 0, ranged: false }
};
export function netApproach(w: WeaponDef): number {
  if (w.moveKind === 'same') return w.moveLen;
  if (w.moveKind === 'reverse') return -w.moveLen;
  return 0;
}

/** 总机动 = ap × 步进；总覆盖 = ap × 触及。见方案四 4.3 旋钮一。 */
export function totalMobility(w: WeaponDef): number {
  return w.moveKind === 'none' || w.moveKind === 'teleport' ? 0 : w.ap * w.moveLen;
}

export function totalCoverage(w: WeaponDef): number {
  return w.ap * w.atkLen;
}
