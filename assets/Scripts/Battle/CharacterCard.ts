import { WEAPONS, WeaponDef } from './WeaponDefs';

/** 方案四第 2.2 节：CoC 技能值只映射到形状参数，不映射命中率。 */
export interface Skills {
  melee: number;
  firearms: number;
  occult: number;
}

export interface CharacterCard {
  id: string;
  name: string;
  skills: Skills;
}

export interface Loadout {
  weapon: WeaponDef;
  /** 神秘学决定的符箓携带上限 */
  talismanLimit: number;
}

/** 第一个可玩版本只有一个预设调查员；多角色留给后续。 */
export const INVESTIGATOR: CharacterCard = {
  id: 'investigator',
  name: '调查员',
  // 近战 70 → 熟练单手剑 触及 4 / ap 2；神秘学 80 → 能带 2 张符箓
  skills: { melee: 70, firearms: 50, occult: 80 }
};

/** 近战 40/70/90 → 触及 3/4/5、ap 2/2/3（方案四 2.2 的表）。 */
export function meleeShape(skill: number): { atkLen: number; ap: number } {
  if (skill >= 90) return { atkLen: 5, ap: 3 };
  if (skill >= 70) return { atkLen: 4, ap: 2 };
  return { atkLen: 3, ap: 2 };
}

/** 神秘学 50 → 1 张，80 → 2 张。 */
export function talismanLimit(occult: number): number {
  if (occult >= 80) return 2;
  if (occult >= 50) return 1;
  return 0;
}

/**
 * 只改写「熟练武器」的形状；盘面上捡到的武器仍用武器卡原值。
 * 这样技能值有存在感，又不会让一把捡来的大剑突然变成长枪。
 */
export function deriveLoadout(card: CharacterCard, baseWeaponId = 'shortsword'): Loadout {
  const base = WEAPONS[baseWeaponId];
  const shape = meleeShape(card.skills.melee);
  return {
    weapon: { ...base, atkLen: shape.atkLen, ap: shape.ap },
    talismanLimit: talismanLimit(card.skills.occult)
  };
}
