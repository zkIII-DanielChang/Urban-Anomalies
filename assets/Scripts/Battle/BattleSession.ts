import { BattleGrid, Cell, sameCell, Unit } from './BattleGrid';
import { Rng, rollDice } from './Dice';
import { resolveSwipe, SwipeOutcome } from './SwipeResolver';
import { chase, EnemyDef, threatCells } from './EnemyAI';
import { WEAPONS, WeaponDef } from './WeaponDefs';

/** 方案四 13.5：尖刺 1D6 伤害 + 停止位移。 */
export const SPIKE_DAMAGE = '1D6';

export interface TrapHit {
  cell: Cell;
  kind: 'spike' | 'slime';
  damage: number;
}

export interface Pickup {
  weaponId: string;
  name: string;
  /** 旧武器掉落格 = 起滑时的位置；与拾取格同一格时就是原地换装 */
  droppedAt: Cell;
  droppedWeaponId: string;
}

/** 玩家武器打到敌人身上。 */
export interface DamageResult {
  unitId: string;
  amount: number;
  killed: boolean;
}

/** 敌人红区结算到玩家身上。 */
export interface EnemyHit {
  unitId: string;
  amount: number;
}

export interface EnemyMove {
  unitId: string;
  from: Cell;
  to: Cell;
}

/** 挡在盘面上的符箓：可被滑动、使用即消耗、不阻挡移动与弹道。 */
export interface Talisman {
  id: string;
  def: WeaponDef;
  pos: Cell;
}

export interface TalismanReport {
  talismanId: string;
  name: string;
  outcome: SwipeOutcome;
  damage: DamageResult[];
  /** 传送符用掉后角色落到哪；火符为 null */
  movedTo: Cell | null;
  traps: TrapHit[];
  escaped: boolean;
  apLeft: number;
}

export interface SwipeReport {
  outcome: SwipeOutcome;
  damage: DamageResult[];
  traps: TrapHit[];
  pickup: Pickup | null;
  escaped: boolean;
  apLeft: number;
}

export interface TurnReport {
  damageTaken: number;
  hits: EnemyHit[];
  moves: EnemyMove[];
  phase: Phase;
}

export type Phase = 'player' | 'enemy' | 'win' | 'lose' | 'escape';

export interface EnemySlot {
  unit: Unit;
  def: EnemyDef;
  /** 该敌人本回合锁定的红区（并集见 session.threat） */
  threat: Cell[];
}

/**
 * 一场战斗的回合状态。
 * 回合顺序定死为「玩家用完 ap → 按已锁定红区结算 → 敌人移动 → 重新预告」（方案四 R6）。
 */
export class BattleSession {
  readonly grid: BattleGrid;
  weapon: WeaponDef;
  player: Unit;
  phase: Phase = 'player';
  apLeft: number;
  turn = 1;
  /** 所有存活敌人红区的并集，供威胁层渲染。 */
  threat: Cell[] = [];
  enemies: EnemySlot[] = [];
  /** 盘面上的符箓（第九节的可滑动对象），按房间数据刷在角色周围 */
  talismans: Talisman[] = [];
  /** 粘液：下一回合的 ap 欠债（方案四 13.5）。大剑 ap=1 时会归零，整回合空转（R7 G4）。 */
  slimeDebt = 0;

  private readonly rng: Rng;
  /** 连招计数：同一回合内对同一目标的命中次数，endTurn 清空 */
  private readonly hitCount = new Map<string, number>();

  constructor(grid: BattleGrid, player: Unit, weapon: WeaponDef, rng: Rng = Math.random) {
    this.grid = grid;
    this.player = player;
    this.weapon = weapon;
    this.apLeft = weapon.ap;
    this.rng = rng;
  }

  addEnemy(unit: Unit, def: EnemyDef): EnemySlot {
    this.grid.addUnit(unit);
    const slot: EnemySlot = { unit, def, threat: [] };
    this.enemies.push(slot);
    return slot;
  }

  aliveEnemies(): EnemySlot[] {
    return this.enemies.filter(s => this.grid.unitById(s.unit.id) !== undefined);
  }

  /** 胜利判定看盘面而不是 AI 登记表：空房间不该因为「一个敌人都没登记」就误判（方案四 R3）。 */
  enemiesOnBoard(): Unit[] {
    return this.grid.allUnits().filter(u => u.side === 'enemy');
  }

  canSwipe(dirName: string): boolean {
    return this.phase === 'player' && this.apLeft > 0 && resolveSwipe(this.grid, this.weapon, this.player.pos, dirName).legal;
  }

  /**
   * 先整体解算再落地生效：伤害不会反过来改变本次位移的落点（方案四 3.4）。
   * 落地后的结算顺序定死为 **陷阱 → 拾取 → 出口**（R7）：
   * 攻击永远用「起滑时」那把武器，拾取只是这一动的结果，不能再用新武器多打一下。
   */
  swipe(dirName: string): SwipeReport | null {
    if (this.phase !== 'player' || this.apLeft <= 0) return null;
    const outcome = resolveSwipe(this.grid, this.weapon, this.player.pos, dirName);
    if (!outcome.legal) return null;

    const origin = this.player.pos;
    const damage = this.applyDamage(outcome.damageCells, this.weapon);
    this.grid.moveUnit(this.player.id, outcome.endPos);
    this.player.pos = outcome.endPos;
    this.apLeft--;

    const traps = this.applyTraps(outcome.bodyPath);
    const pickup = this.applyPickup(outcome, origin);
    const escaped = this.atExit(outcome.endPos);

    if (this.player.hp <= 0) this.phase = 'lose';
    else if (!escaped && this.enemiesOnBoard().length === 0) this.phase = 'win';

    return { outcome, damage, traps, pickup, escaped, apLeft: this.apLeft };
  }

  /**
   * 滑动符箓（方案四第九节）：攻击从符箓格发出，位移作用于角色。使用即消耗。
   * 符箓不阻挡移动与弹道，所以它既不是单位也不是墙，单独一张表。
   */
  useTalisman(talismanId: string, dirName: string): TalismanReport | null {
    if (this.phase !== 'player' || this.apLeft <= 0) return null;
    const index = this.talismans.findIndex(t => t.id === talismanId);
    if (index < 0) return null;
    const talisman = this.talismans[index];
    const outcome = resolveSwipe(this.grid, talisman.def, talisman.pos, dirName);
    if (!outcome.legal) return null;

    this.talismans.splice(index, 1);
    this.apLeft--;

    let damage: DamageResult[] = [];
    let movedTo: Cell | null = null;
    let traps: TrapHit[] = [];
    let escaped = false;

    if (talisman.def.moveKind === 'swap') {
      // 与符箓换位：落点就是符箓格。方向只满足「滑动」这个动词，不改变结果（R8 口径）
      if (this.grid.isFree(talisman.pos)) {
        this.grid.moveUnit(this.player.id, talisman.pos);
        this.player.pos = talisman.pos;
        movedTo = { c: talisman.pos.c, r: talisman.pos.r };
        traps = this.applyTraps([movedTo]);
        escaped = this.atExit(movedTo);
      }
    } else {
      damage = this.applyDamage(outcome.damageCells, talisman.def);
    }

    if (this.player.hp <= 0) this.phase = 'lose';
    else if (!escaped && this.enemiesOnBoard().length === 0) this.phase = 'win';

    return { talismanId, name: talisman.def.name, outcome, damage, movedTo, traps, escaped, apLeft: this.apLeft };
  }

  addTalisman(def: WeaponDef, pos: Cell): void {
    this.talismans.push({ id: def.id + '_' + this.talismans.length, def, pos: { c: pos.c, r: pos.r } });
  }

  private applyDamage(cells: Cell[], def: WeaponDef): DamageResult[] {
    const results: DamageResult[] = [];
    const seen = new Set<string>();
    for (const cell of cells) {
      const unit = this.grid.unitAt(cell);
      if (!unit || unit.side !== 'enemy' || seen.has(unit.id)) continue;
      seen.add(unit.id);

      // 连招：同一回合内对同一目标的第 2 次及以后命中追加骰（方案四 4.3 / 17.8）
      const priorHits = this.hitCount.get(unit.id) || 0;
      this.hitCount.set(unit.id, priorHits + 1);
      const amount = rollDice(def.damage, this.rng) + (def.combo && priorHits >= 1 ? rollDice(def.combo, this.rng) : 0);

      unit.hp -= amount;
      const killed = unit.hp <= 0;
      if (killed) this.grid.removeUnit(unit.id);
      results.push({ unitId: unit.id, amount, killed });
    }
    return results;
  }

  /**
   * 陷阱只认身体走过的格子（`bodyPath`），不认弹道 / 剑气（R7 G2）。
   * 所以弓的箭飞过符阵不引爆，但它的正交移步照样踩雷（方案四 4.5）。
   * 暗置陷阱在进入的瞬间翻开，当回合立即生效（14.6 口径 3）。
   */
  private applyTraps(walked: Cell[]): TrapHit[] {
    const out: TrapHit[] = [];
    if (!walked.length) return out;
    const last = walked[walked.length - 1];

    for (const cell of walked) {
      const terrain = this.grid.terrainAt(cell);
      if (!terrain) continue;
      this.grid.revealTerrain(cell);
      if (terrain.kind === 'spike') {
        const damage = rollDice(SPIKE_DAMAGE, this.rng);
        this.player.hp = Math.max(0, this.player.hp - damage);
        out.push({ cell, kind: 'spike', damage });
        break;
      }
      if (terrain.kind === 'slime' && sameCell(cell, last)) {
        this.slimeDebt = 1;
        out.push({ cell, kind: 'slime', damage: 0 });
      }
    }
    return out;
  }

  /** 位移到武器格 = 拾取；旧武器掉落在起滑格。一格一对象，掉落物覆盖原有地形（R7 G6）。 */
  private applyPickup(outcome: SwipeOutcome, origin: Cell): Pickup | null {
    const terrain = this.grid.terrainAt(outcome.endPos);
    if (!terrain || terrain.kind !== 'weapon' || !terrain.weaponId) return null;
    const next = WEAPONS[terrain.weaponId];
    if (!next || next.id === this.weapon.id) return null;  // 同一把武器留在原地，不算换装

    const droppedWeaponId = this.weapon.id;
    this.grid.clearTerrain(outcome.endPos);
    this.grid.setTerrain(origin, 'weapon', { weaponId: droppedWeaponId });
    this.equip(next);
    return { weaponId: next.id, name: next.name, droppedAt: origin, droppedWeaponId };
  }

  /** 落到出口格 = 立即脱离战斗。是否该收 ap 门票仍是一个开放问题（方案四 17.4）。 */
  private atExit(cell: Cell): boolean {
    if (this.grid.terrainAt(cell)?.kind !== 'exit') return false;
    this.phase = 'escape';
    return true;
  }

  /** 按敌人当前站位重算红区。玩家行动期间红区锁定，不因玩家移动而重新瞄准。 */
  refreshThreat(): void {
    const union = new Set<string>();
    for (const slot of this.enemies) {
      const alive = this.grid.unitById(slot.unit.id);
      if (!alive) {
        slot.threat = [];
        continue;
      }
      slot.threat = threatCells(this.grid, alive.pos, slot.def);
      for (const c of slot.threat) union.add(c.c + ',' + c.r);
    }
    this.threat = Array.from(union).map(k => {
      const parts = k.split(',');
      return { c: Number(parts[0]), r: Number(parts[1]) };
    });
  }

  /**
   * 玩家回合结束：先按已锁定的红区结算，再让敌人移动，最后重新预告。
   * 顺序不能反——玩家躲的是「上一回合看到的红区」，不是敌人走完之后的红区。
   * 站在多个红区的交集里，每个敌人各掷一次伤害骰（R7 G10）。
   */
  endTurn(): TurnReport {
    if (this.phase !== 'player') {
      return { damageTaken: 0, hits: [], moves: [], phase: this.phase };
    }

    const hits: EnemyHit[] = [];
    for (const slot of this.aliveEnemies()) {
      if (slot.threat.some(c => sameCell(c, this.player.pos))) {
        hits.push({ unitId: slot.unit.id, amount: rollDice(slot.def.atk, this.rng) });
      }
    }
    const damageTaken = hits.reduce((sum, h) => sum + h.amount, 0);
    this.player.hp = Math.max(0, this.player.hp - damageTaken);

    if (this.player.hp <= 0) {
      this.phase = 'lose';
      return { damageTaken, hits, moves: [], phase: this.phase };
    }
    if (this.enemiesOnBoard().length === 0) {
      this.phase = 'win';
      return { damageTaken, hits, moves: [], phase: this.phase };
    }

    const moves: EnemyMove[] = [];
    for (const slot of this.aliveEnemies()) {
      if (slot.def.move <= 0) continue;
      const from = { c: slot.unit.pos.c, r: slot.unit.pos.r };
      const to = chase(this.grid, from, this.player.pos, slot.def.move);
      if (sameCell(to, from)) continue;
      this.grid.moveUnit(slot.unit.id, to);
      moves.push({ unitId: slot.unit.id, from, to });
    }

    this.refreshThreat();
    this.apLeft = Math.max(0, this.weapon.ap - this.slimeDebt);
    this.slimeDebt = 0;
    this.hitCount.clear();
    this.turn++;
    return { damageTaken, hits, moves, phase: this.phase };
  }

  /**
   * 换武器。方案四 17.1 还没定「ap 是否随武器变化」，所以本回合只按新武器的 ap 封顶，
   * 不让换装白送行动点；下个回合起 ap 才完全按新武器算。
   */
  equip(weapon: WeaponDef): void {
    this.weapon = weapon;
    this.apLeft = Math.min(this.apLeft, weapon.ap);
  }
}
