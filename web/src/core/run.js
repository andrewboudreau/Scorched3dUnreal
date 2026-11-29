// The run (docs/design-guide.md, "The run"): a solo campaign across a short
// map of stops, kit carried from one fight to the next, ending in the boss.
//
// Everything here is data and pure functions, with no DOM and no three.js.
// The map is generated from the run's seed alone (`runMap`), so a saved run
// only keeps the seed and what happened; each stop's match seed comes from the
// run seed and the stop. The run's state is a small JSON record:
//
//   { v, seed, name, mapv, at, done, path, kit, hulls, beaten, log, over, swapped, fighting, stats, next }
//
//   at       the stop you are at (null before the first)
//   done     whether that stop is settled (a fight played, a cache taken, the
//            depot left); only then can you move on
//   path     the stops visited, in order
//   kit      what you carry (game.js kitOf / giveKit): money, ammo, jets,
//            ranks (perk ids, variants like 'napalm:sticky' and mod ranks:
//            a mod's level is its ranks), unspent skill points, gear
//   hulls    spare hulls: a lost fight costs one; at none the run is over
//   beaten   the CPUs beaten on the way, the boss fight's possible allies
//   log      one line per stop settled, for the summary (a fight's line also
//            keeps the damage `dealt` and `taken` in it)
//   stats    { dealt, taken }: damage you did and took over the whole run, every
//            try of every fight (saves from before it load as zeros)
//   over     null, 'won' or 'lost'
//   mapv     the map generator's version: 2 has Event stops, 1 (a save from
//            before them, which has no `mapv`) keeps its map as it was
//   next     what an Event left for the next fight (modifier, pay, wind, foe
//            armor, bonus), or null; the next match settled uses it up
//   swapped  the depot where a variant was already swapped (once a visit)
//   fighting the stop whose fight was started and not settled yet: a page
//            closed mid-fight. That fight is played again from the start.
//
// The functions that move it on (chooseStop, startFight, applyFightResult,
// applyCache, applyEvent, swapVariant, leaveDepot, setKit) return a new state and never change the one
// they are given.

import { makeRng } from './rng.js';
import { Game, kitOf } from './game.js';
import { WEAPONS, WEAPON_BY_ID, startKit } from './weapons.js';
import { PERK_BY_ID, MODIFIERS, MODIFIER_BY_ID } from './perks.js';
import { MODS, modLevel } from './mods.js';
import { BRANCHES, forkTaken } from './skills.js';
import { TIMES, timeName } from './timeofday.js';
import { RIDGE } from './ridgeline.js';
import { ISLAND } from './island.js';
import { BOSS, ARENA, bossMatch } from './boss.js';

export const RUN = {
  version: 1,
  mapVersion: 2,                    // the map generator: 2 adds Event stops (a save without `mapv` is 1)
  tiers: 6,                         // tiers of stops before the boss: six stops and the boss
  perTier: [2, 3],                  // stops in a tier
  hulls: 2,                         // spare hulls at the start
  start: { money: 150, points: 1 }, // and the starting kit (weapons.js startKit)
  winPoints: 1,                     // skill points for a fight won (not the boss's: the run ends there)
  // Money. A run's fight pays this share of a match's usual money (Game's
  // `pay`: stipend, survival, the win, damage, kills), so a quick win is
  // worth about a stop's reward rather than half the armory, and the Depot
  // is a choice (tools/runsim.mjs plays runs to check). The stops' money:
  // [base, more each tier], rounded to $10. The foes of a two-round fight
  // start with `foeMoney` for the shop between its rounds, the round-one pay
  // the share takes from them.
  matchPay: 0.2,
  money: { fight: [60, 30], elite: [150, 50], cache: [150, 40] },
  foeMoney: 250,
  // The Lab every run match uses: mods come from the skill tree.
  lab: { satellite: 'perk', level: 1, labels: 'some', orbiter: 'perk', orbiterLevel: 1 },
};

export const RUN_KEY = 'craterfall.run.v1';
export const LAST_KEY = 'craterfall.lastrun.v1';   // the finished run, kept to read its summary again

// What a stop can be (the design guide's table). `icon` names the map's drawing.
export const KINDS = {
  fight: { name: 'Fight', desc: 'A short match against one or two CPUs.' },
  elite: { name: 'Elite', desc: 'A tougher CPU with a mod already up. A better reward.' },
  cache: { name: 'Cache', desc: 'No fight: take one of three.' },
  depot: { name: 'Depot', desc: 'No fight: the armory, and you may swap one variant.' },
  event: { name: 'Event', desc: 'No fight: something turns up on the road. Pick a choice; each is a trade.' },
  boss: { name: 'Boss', desc: 'The Bulwark on its fort: you and an ally against it.' },
};

export const WORLDS = [
  { id: 'rolling', name: 'Rolling', hills: 20, world: 'meadow', weight: 2 },
  { id: 'hilly', name: 'Hilly', hills: 45, world: 'meadow', weight: 2 },
  { id: 'mountains', name: 'Mountains', hills: 80, world: 'meadow', weight: 2 },
  { id: 'city', name: 'City', hills: 20, world: 'city', weight: 1 },
  { id: 'isles', name: 'Floating isles', hills: 45, world: 'isles', weight: 1 },
  { id: 'ridgeline', name: 'Ridgeline', hills: RIDGE.hills, world: 'ridgeline', weight: 1 },
  { id: 'island', name: 'Island', hills: ISLAND.hills, world: 'island', weight: 1 },
];
export const WORLD_BY_ID = Object.fromEntries(WORLDS.map((w) => [w.id, w]));
export const WINDS = [
  { value: 0, name: 'Calm', weight: 1 },
  { value: 0.8, name: 'Breezy', weight: 2 },
  { value: 1.5, name: 'Gusty', weight: 2 },
  { value: 2.5, name: 'Gale', weight: 1 },
];
export const RUN_EDGES = [
  { id: 'open', name: 'Open', weight: 4 },
  { id: 'wall', name: 'Wall', weight: 2 },
  { id: 'bounce', name: 'Bounce', weight: 1 },
  { id: 'wrap', name: 'Wrap', weight: 1 },
];

// Each tier: the kinds its stops are drawn from (the first always comes, so
// every tier has a fight to pick), the foes a Fight puts up (one CPU or two)
// and how many rounds it may last. The foes get harder as the map goes on.
export const TIER_PLAN = [
  { kinds: ['fight', 'fight', 'fight'], foes: [['easy'], ['easy', 'easy']], rounds: [1] },
  { kinds: ['fight', 'fight', 'cache', 'event'], foes: [['normal'], ['easy', 'normal']], rounds: [1] },
  { kinds: ['fight', 'elite', 'fight', 'event'], foes: [['normal'], ['easy', 'normal']], rounds: [1, 2] },
  { kinds: ['fight', 'depot', 'elite'], foes: [['hard'], ['normal', 'normal']], rounds: [1, 2] },
  { kinds: ['fight', 'elite', 'cache', 'event'], foes: [['hard'], ['normal', 'hard']], rounds: [1, 2] },
  { kinds: ['fight', 'depot', 'cache'], foes: [['hard'], ['hard', 'normal']], rounds: [1, 2] },
];

// Each tier's name on the map's header (the last is the boss's).
export const TIER_NAMES = ['Outskirts', 'Foothills', 'Badlands', 'Front line', 'Hard country', 'Last stretch', 'The fort'];

// A Fight's CPUs take a rank of these per two tiers; an Elite one more, and its mod.
const FOE_PERKS = ['hull', 'heavycharge', 'dugin', 'wideblast', 'heavyrounds', 'repairs'];
const ELITE_MODS = [{ mod: 'pointdef', unlock: 'pdturret', up: 'pdup' }, { mod: 'orbiter', unlock: 'orbital', up: 'orbitalup' }];
const NAMES = ['Rook', 'Vex', 'Marlow', 'Kestrel', 'Ivo', 'Sable', 'Quill', 'Harrow', 'Juno', 'Talon', 'Wren', 'Brask', 'Odette', 'Cinder', 'Pike', 'Moss'];
const ELITE_NAMES = ['Warden', 'Ironside', 'Marshal', 'Havoc', 'Bastion'];
const REWARD_AMMO = ['breacher', 'roller', 'flak', 'napalm', 'dirtbomb', 'mound', 'teleport'];
const ELITE_AMMO = [{ thunderhead: 1 }, { scatter: 2 }, { napalm: 2, breacher: 1 }];
const CRATES = [{ breacher: 2, roller: 1 }, { flak: 2, mound: 1 }, { napalm: 2, dirtbomb: 1 }, { scatter: 1, teleport: 1 }, { thunderhead: 1, ranger: 2 }];

// ---------------------------------------------------------------- dice

// Two numbers into one well-stirred 32-bit seed.
export function mixSeed(a, b) {
  let h = ((a >>> 0) ^ Math.imul((b >>> 0) + 0x9e3779b9, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}
const stopKey = (id) => [...String(id)].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);
// A stop's match seed: the run seed and the stop's id, nothing else.
export const stopSeed = (seed, id) => mixSeed(seed, stopKey(id)) % 1e9;

function weighted(list, rng) {
  let roll = rng.next() * list.reduce((s, x) => s + x.weight, 0);
  for (const x of list) { roll -= x.weight; if (roll < 0) return x; }
  return list[list.length - 1];
}
function shuffle(arr, rng) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng.next() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

// ---------------------------------------------------------------- the map

// Do edges a→b and c→d (indices in two neighbouring tiers) cross?
export const crosses = ([a, b], [c, d]) => (a - c) * (b - d) < 0;

// The paths from a tier of `n` stops to the next of `m`: a staircase from the
// first pair to the last (so every stop has a way in and a way out and no two
// paths cross), then a few more between neighbours where they cross nothing.
function joinTiers(n, m, rng) {
  const edges = [[0, 0]];
  let i = 0, j = 0;
  while (i < n - 1 || j < m - 1) {
    const r = rng.next();
    if (i < n - 1 && j < m - 1) { if (r < 0.4) { i++; j++; } else if (r < 0.7) i++; else j++; }
    else if (i < n - 1) i++;
    else j++;
    edges.push([i, j]);
  }
  const has = (a, b) => edges.some(([x, y]) => x === a && y === b);
  const near = (a, b) => Math.abs((n > 1 ? (a * (m - 1)) / (n - 1) : (m - 1) / 2) - b) <= 1;
  const extra = [];
  for (let a = 0; a < n; a++) for (let b = 0; b < m; b++) if (!has(a, b) && near(a, b)) extra.push([a, b]);
  for (const e of shuffle(extra, rng)) {
    const out = edges.filter(([x]) => x === e[0]).length;
    if (rng.next() < (out < 2 ? 0.75 : 0.25) && !edges.some((f) => crosses(e, f))) edges.push(e);
  }
  return edges;
}

function pickKinds(t, n, rng, mapv) {
  const [first, ...rest] = TIER_PLAN[t].kinds.filter((k) => k !== 'event' || mapv >= 2);
  return shuffle([first, ...shuffle(rest, rng).slice(0, n - 1)], rng);
}

// The whole map from the seed: { seed, tiers: [[stop]], stops: [stop], byId }.
// A stop: { id, tier, index, kind, next: [ids], match?, reward?, offers? }.
// Tiers 0 to RUN.tiers - 1 hold 2 or 3 stops; the last tier is the boss.
// `runMap` keeps the last few made; `generateMap` always makes it afresh.
const MAPS = new Map();
export function runMap(seed, mapv = RUN.mapVersion) {
  seed >>>= 0;
  const key = `${seed}:${mapv}`;
  if (MAPS.has(key)) return MAPS.get(key);
  const map = generateMap(seed, mapv);
  if (MAPS.size > 8) MAPS.clear();
  MAPS.set(key, map);
  return map;
}

// The map of a run's state (a save from before Event stops keeps its old map).
export const mapOf = (state) => runMap(state.seed, state.mapv === 2 ? 2 : 1);

// `mapv` 1 is the generator from before Event stops, so a run saved then
// finds the same stops it left; 2 is the current one.
export function generateMap(seed, mapv = RUN.mapVersion) {
  seed >>>= 0;
  const rng = makeRng(mixSeed(seed, 1));
  const used = new Set();
  const usedEvents = new Set();
  const name = (list) => {
    const free = list.filter((x) => !used.has(x));
    const pick = (free.length ? free : list)[Math.floor(rng.next() * (free.length || list.length))];
    used.add(pick);
    return pick;
  };
  const tiers = [];
  for (let t = 0; t < RUN.tiers; t++) {
    const n = rng.int(RUN.perTier[0], RUN.perTier[1]);
    const kinds = pickKinds(t, n, rng, mapv);
    tiers.push(kinds.map((kind, index) => makeStop(seed, t, index, kind, name, usedEvents)));
  }
  tiers.push([makeBoss(seed)]);
  for (let t = 0; t + 1 < tiers.length; t++) {
    const edges = tiers[t + 1].length === 1 ? tiers[t].map((_, a) => [a, 0]) : joinTiers(tiers[t].length, tiers[t + 1].length, rng);
    for (const [a, b] of edges) tiers[t][a].next.push(tiers[t + 1][b].id);
    for (const s of tiers[t]) s.next.sort((x, y) => byIndex(x) - byIndex(y));
  }
  const stops = tiers.flat();
  return { seed, tiers, stops, byId: Object.fromEntries(stops.map((s) => [s.id, s])) };
}
const byIndex = (id) => Number(String(id).split('s')[1]) || 0;

function makeStop(seed, tier, index, kind, name, usedEvents) {
  const id = `t${tier}s${index}`;
  const stop = { id, tier, index, kind, next: [] };
  const rng = makeRng(mixSeed(seed, stopKey(id) ^ 0x51ed));
  if (kind === 'fight' || kind === 'elite') {
    const plan = TIER_PLAN[tier];
    let world = weighted(WORLDS, rng);
    let wind = weighted(WINDS, rng).value;
    const edges = weighted(RUN_EDGES, rng).id;
    const time = weighted(TIMES, rng).id;
    // Half the stops are plain; the rest carry one round modifier for every round.
    const modifier = rng.next() < 0.5 ? 'clear' : weighted(MODIFIERS.filter((m) => m.id !== 'clear'), rng).id;
    if (!(wind > 0) && (MODIFIER_BY_ID[modifier].wind || MODIFIER_BY_ID[modifier].calm)) wind = 1.5;
    const perks = (k) => shuffle(FOE_PERKS, rng).slice(0, k);
    let foes, rounds;
    if (kind === 'elite') {
      const m = ELITE_MODS[Math.floor(rng.next() * ELITE_MODS.length)];
      const level = tier >= 4 ? 2 : 1;
      foes = [{ name: name(ELITE_NAMES), ai: 'hard', elite: true, mod: m.mod, level,
        perks: [m.unlock, ...(level > 1 ? [m.up] : []), ...perks(Math.floor(tier / 2) + 1)], up: [m.mod] }];
      rounds = 1;
    } else {
      const ais = plan.foes[Math.floor(rng.next() * plan.foes.length)];
      foes = ais.map((ai) => ({ name: name(NAMES), ai, perks: perks(Math.floor(tier / 2)) }));
      rounds = plan.rounds[Math.floor(rng.next() * plan.rounds.length)];
      if (world.world === 'ridgeline' && foes.length > 1 && rounds > 1) world = WORLD_BY_ID.hilly;   // a long ridge match is slow
    }
    stop.match = { world: world.id, maxWind: wind, edges, time, modifier, rounds, foes, seed: stopSeed(seed, id) };
    stop.reward = kind === 'elite'
      ? { money: stopMoney('elite', tier), ammo: { ...ELITE_AMMO[Math.floor(rng.next() * ELITE_AMMO.length)] }, points: 1 }
      : { money: stopMoney('fight', tier), ...(rng.next() < 0.5 ? { ammo: { [REWARD_AMMO[Math.floor(rng.next() * REWARD_AMMO.length)]]: tier >= 3 ? 2 : 1 } } : {}) };
  } else if (kind === 'cache') {
    stop.offers = [
      { kind: 'rank', name: 'Field training', points: 1 },
      { kind: 'ammo', name: 'Ammo crate', ammo: { ...CRATES[Math.floor(rng.next() * CRATES.length)] } },
      { kind: 'money', name: 'Pay chest', money: stopMoney('cache', tier) },
    ];
  } else if (kind === 'event') {
    // Which event, and what its dice say: the crate it holds and the luck of
    // its wager are rolled here, from the stop's own rng, so they are the same
    // every time the run is opened.
    const free = EVENTS.filter((e) => !usedEvents.has(e.id));
    const ev = (free.length ? free : EVENTS)[Math.floor(rng.next() * (free.length || EVENTS.length))];
    usedEvents.add(ev.id);
    stop.event = { id: ev.id, crate: { ...CRATES[Math.floor(rng.next() * CRATES.length)] }, luck: Math.round(rng.next() * 1000) / 1000 };
  }
  return stop;
}

// A stop's money by its kind and tier (RUN.money).
export const stopMoney = (kind, tier) => Math.round((RUN.money[kind][0] + RUN.money[kind][1] * tier) / 10) * 10;

function makeBoss(seed) {
  const rng = makeRng(mixSeed(seed, stopKey('boss') ^ 0x51ed));
  const world = rng.next() < 0.5 ? 'rolling' : 'hilly';
  return {
    id: 'boss', tier: RUN.tiers, index: 0, kind: 'boss', next: [],
    match: { world, maxWind: weighted(WINDS, rng).value, edges: 'wall', time: weighted(TIMES, rng).id, modifier: 'clear', rounds: 1,
      foes: [{ name: BOSS.name, ai: BOSS.ai, boss: true }], seed: stopSeed(seed, 'boss') },
  };
}

// ---------------------------------------------------------------- the state

export const startKitCarried = () => {
  const inv = {};
  for (const [id, n] of Object.entries(startKit())) if (Number.isFinite(n) && n > 0) inv[id] = n;
  return { money: RUN.start.money, inventory: inv, jets: 1, perks: [], points: RUN.start.points, pendingArmor: 0, pendingFuel: 0 };
};

export function startRun(seed, name = 'You') {
  return {
    v: RUN.version, seed: seed >>> 0, name: String(name || 'You').slice(0, 14), mapv: RUN.mapVersion,
    at: null, done: true, path: [], kit: startKitCarried(), hulls: RUN.hulls, beaten: [], log: [], over: null, swapped: null, fighting: null, stats: { dealt: 0, taken: 0 }, next: null,
  };
}

const clone = (s) => JSON.parse(JSON.stringify(s));
export const currentStop = (state) => (state.at ? mapOf(state).byId[state.at] || null : null);

// The stops you may go to next: the first tier before you start, then the
// ones joined to where you are, once it is settled.
export function reachable(state) {
  if (state.over || !state.done) return [];
  const map = mapOf(state);
  return state.at == null ? map.tiers[0].map((s) => s.id) : [...(map.byId[state.at]?.next || [])];
}

export function chooseStop(state, id) {
  if (!reachable(state).includes(id)) throw new Error(`stop ${id} is not reachable`);
  const s = clone(state);
  s.at = id;
  s.done = false;
  s.path.push(id);
  return s;
}

// The fight at the current stop is starting: marked, so a run picked up
// after the page was closed mid-fight can say it starts again.
export function startFight(state) {
  const stop = currentStop(state);
  if (!stop?.match || state.done || state.over) throw new Error('no fight here');
  return { ...clone(state), fighting: stop.id };
}

// Was a fight started here and never settled (the page closed mid-fight)?
export const fightCutOff = (state) => !!state && !state.done && !state.over && state.fighting != null && state.fighting === state.at;

// Add ammo ({ weapon: n }) and money to a kit, in place.
function addTo(kit, { money = 0, ammo = null, points = 0 } = {}) {
  kit.money = (kit.money || 0) + money;
  kit.points = (kit.points || 0) + points;
  for (const [id, n] of Object.entries(ammo || {})) if (WEAPON_BY_ID[id]) kit.inventory[id] = (kit.inventory[id] || 0) + n;
}

const whole = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

// What the human (the match's first tank) did and took in a match, for the
// run's totals: { damage, taken }, whole numbers.
export const fightStats = (game) => {
  const st = game.players[0]?.stats || {};
  return { damage: whole(st.damage), taken: whole(st.taken) };
};

// The rounds a fight was decided on: { mine, best } (your round wins, and the
// most any foe won). A boss fight has none: null.
export function fightRounds(game) {
  if (game.cfg.boss) return null;
  return { mine: game.players[0]?.wins || 0, best: Math.max(0, ...game.players.slice(1).map((p) => p.wins || 0)) };
}

// A fight's rounds in words, for its result card: "Rounds 1-1: level, and a
// tie counts as a win". Null with nothing to say (a boss fight).
export function roundsWords(rounds, won) {
  if (!rounds) return null;
  const { mine, best } = rounds;
  const score = `${mine}-${best}`;
  if (won) return mine === best ? `Rounds ${score}: level, and a tie counts as a win` : `Rounds ${score}`;
  if (mine === 0) return best === 0 ? 'Rounds 0-0: nobody won a round, and that counts as a loss' : `Rounds ${score}: you won none`;
  return `Rounds ${score}: a foe won more`;
}

// Did the human (the match's first tank) win the fight? A boss match: the
// boss is down. Otherwise it must win a round and no foe more than it.
export function fightWon(game) {
  if (game.cfg.boss) return !!game.bossTank && !game.bossTank.alive;
  const me = game.players[0];
  const best = Math.max(0, ...game.players.slice(1).map((p) => p.wins));
  return me.wins >= 1 && me.wins >= best;
}

// A fight at the current stop is over. `kit` is what the human carried out
// (game.js kitOf), won or lost: ammo spent stays spent, money earned stays.
// A win: +RUN.winPoints skill point and the stop's reward, and its CPUs join
// the beaten. A loss: one hull; with none left the run is over. A lost boss
// fight may be tried again while a hull is left, with the kit you brought to
// it (the boss match's own gifts to the team are not kept). The boss beaten
// ends the run: no reward and no point, since there is nothing left to spend
// them on.
// Returns { state, outcome: { won, reward, pay, hullLost, over } }: `pay` is
// the money the match itself left you up or down (net of shopping in it).
export function applyFightResult(state, { won, kit, stats = null, rounds = null }) {
  const stop = currentStop(state);
  if (!stop || state.done || !stop.match) throw new Error('no fight to settle here');
  const s = clone(state);
  s.fighting = null;
  s.next = null;   // an Event's say on the next fight is used up, won or lost
  const dealt = whole(stats?.damage), taken = whole(stats?.taken);
  s.stats = { dealt: whole(s.stats?.dealt) + dealt, taken: whole(s.stats?.taken) + taken };
  if (kit && stop.kind !== 'boss') s.kit = cleanKit(kit);
  const outcome = { won: !!won, reward: null, pay: stop.kind === 'boss' ? 0 : s.kit.money - state.kit.money, hullLost: false, over: null, rounds, forfeited: null };
  if (won) {
    if (stop.kind !== 'boss') {
      const reward = { ...(rewardNow(stop, state.next) || {}), points: (stop.reward?.points || 0) + RUN.winPoints };
      addTo(s.kit, reward);
      outcome.reward = reward;
    }
    for (const f of stop.match.foes) if (!f.boss) s.beaten.push({ name: f.name, ai: f.ai, perks: [...(f.perks || [])], elite: !!f.elite, stop: stop.id });
    s.done = true;
    if (stop.kind === 'boss') s.over = 'won';
  } else {
    s.hulls = Math.max(0, s.hulls - 1);
    outcome.hullLost = true;
    // What a lost fight gives up: the stop's reward (a boss has none). The stop is settled all the same: you move on.
    if (stop.kind !== 'boss') outcome.forfeited = { ...(rewardNow(stop, state.next) || {}), points: (stop.reward?.points || 0) + RUN.winPoints };
    if (s.hulls <= 0) { s.over = 'lost'; s.done = true; } else if (stop.kind !== 'boss') s.done = true;
  }
  outcome.over = s.over;
  s.log.push({ stop: stop.id, kind: stop.kind, won: !!won, ...(outcome.reward ? { reward: outcome.reward } : {}), hullLost: outcome.hullLost, dealt, taken });
  return { state: s, outcome };
}

// Take one of a Cache's three: 'rank' (a skill point), 'ammo' or 'money'.
export function applyCache(state, kind) {
  const stop = currentStop(state);
  if (!stop || stop.kind !== 'cache' || state.done) throw new Error('no cache here');
  const offer = stop.offers.find((o) => o.kind === kind);
  if (!offer) throw new Error(`no ${kind} in this cache`);
  const s = clone(state);
  addTo(s.kit, offer);
  s.done = true;
  s.log.push({ stop: stop.id, kind: 'cache', took: offer.kind, offer });
  return s;
}

// The weapon forks the kit has taken: [{ weapon, taken, other }].
export function forksTaken(kit) {
  const p = { perks: kit.perks || [] };
  return BRANCHES.filter((b) => b.weapon).map((b) => {
    const taken = forkTaken(p, b);
    return taken ? { weapon: b.weapon, taken, other: b.options.find((o) => o !== taken) } : null;
  }).filter(Boolean);
}

// At a Depot: turn one taken fork the other way (its upgrade stays), once a visit.
export function swapVariant(state, weapon) {
  const stop = currentStop(state);
  if (!stop || stop.kind !== 'depot' || state.done) throw new Error('no depot here');
  if (state.swapped === stop.id) throw new Error('already swapped at this depot');
  const f = forksTaken(state.kit).find((x) => x.weapon === weapon);
  if (!f) throw new Error(`no ${weapon} variant to swap`);
  const s = clone(state);
  s.kit.perks = s.kit.perks.map((id) => (id === f.taken ? f.other : id));
  s.swapped = stop.id;
  return s;
}

// Leave the Depot with the kit the armory left (kitOf of the kit game's tank).
export function leaveDepot(state, kit = null) {
  const stop = currentStop(state);
  if (!stop || stop.kind !== 'depot' || state.done) throw new Error('no depot here');
  const s = clone(state);
  if (kit) s.kit = cleanKit(kit);
  s.done = true;
  s.log.push({ stop: stop.id, kind: 'depot', swapped: s.swapped === stop.id });
  return s;
}

// Skill points spent on the map (the kit game's tank, read back).
export function setKit(state, kit) {
  const s = clone(state);
  s.kit = cleanKit(kit);
  return s;
}

// A kit made safe: known weapons with whole positive counts, known ranks.
export function cleanKit(kit = {}) {
  const n = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  const inventory = {};
  for (const w of WEAPONS) if (!w.infinite && !w.hidden && n(kit.inventory?.[w.id])) inventory[w.id] = n(kit.inventory[w.id]);
  return {
    money: n(kit.money), inventory, jets: n(kit.jets), perks: (Array.isArray(kit.perks) ? kit.perks : []).filter((id) => PERK_BY_ID[id]),
    points: n(kit.points), pendingArmor: n(kit.pendingArmor), pendingFuel: n(kit.pendingFuel),
  };
}

// ---------------------------------------------------------------- events

// An Event stop (no fight): a short scene with two or three choices, each a
// trade. The table is data; `gives` is what a choice does (money, points,
// jets, armor and fuel for the next fight, hulls, the stop's crate, a wager)
// and `next` is what it leaves on the next fight (see `mergeNext`):
//   modifier  the round's twist is forced to this one
//   pay       the next fight's money (its reward and the match's pay) is multiplied
//   wind      the wind is at least this strong
//   foeArmor  the CPUs start with this much armor
//   bonus     extra money for a win
// `needs` says what a choice asks of you ({ money }, { points }, { hullsBelow }
// for a hull below the full count, { hulls } for a spare to spend).
// What a stop holds (its crate, its wager's luck) is rolled with the map from
// the run's seed, so it is the same every time the run is opened.
export const EVENTS = [
  { id: 'crawler', name: 'Wrecked supply crawler',
    text: 'A supply crawler lies on its side in a fresh crater, hatches sprung, its beacon still blinking. Whoever fires next will see it too.',
    choices: [
      { id: 'salvage', label: 'Salvage the cargo', gives: { crate: true, next: { foeArmor: 25 } } },
      { id: 'strip', label: 'Strip its plating', gives: { armor: 20 } },
      { id: 'leave', label: 'Leave it', gives: {} },
    ] },
  { id: 'trade', name: 'A crew offers a trade',
    text: 'A crew in patched coats flags you down from a ridge. Their drill sergeant will teach you what she knows, or their quartermaster will sell you a crate off the books.',
    choices: [
      { id: 'train', label: 'Pay for training', gives: { money: -200, points: 1 }, needs: { money: 200 } },
      { id: 'crate', label: 'Buy a crate', gives: { money: -80, crate: true }, needs: { money: 80 } },
      { id: 'leave', label: 'Walk on', gives: {} },
    ] },
  { id: 'storm', name: 'Storm front',
    text: 'A black wall of cloud is rolling over the field. Crews pay double for anyone willing to shoot in it, and every shell will fall short.',
    choices: [
      { id: 'ride', label: 'Fight in the storm', gives: { next: { modifier: 'rain', pay: 2 } } },
      { id: 'shelter', label: 'Wait it out', gives: {} },
    ] },
  { id: 'yard', name: 'Hull yard',
    text: 'Salvagers have set up a hull yard in a ruined hangar, with a cutting torch, a welding rig and no questions asked.',
    choices: [
      { id: 'patch', label: 'Patch up a spare hull', gives: { money: -300, hulls: 1 }, needs: { money: 300, hullsBelow: true } },
      { id: 'sell', label: 'Sell a spare hull for scrap', gives: { money: 250, hulls: -1 }, needs: { hulls: 1 } },
      { id: 'leave', label: 'Move on', gives: {} },
    ] },
  { id: 'wager', name: 'Shell game',
    text: 'Three crates on a drum, one empty shell casing under one of them. A crew will play you for a stake, and has never once been seen to lose.',
    choices: [
      { id: 'play', label: 'Play for $100', gives: { wager: { stake: 100, prize: 250 } }, needs: { money: 100 } },
      { id: 'leave', label: 'Watch and walk on', gives: {} },
    ] },
  { id: 'relay', name: 'Fallen relay',
    text: 'A dead orbital relay hangs in the lee of a floating isle, still warm. There is time to cut out one part before its beacon wakes up.',
    choices: [
      { id: 'thrusters', label: 'Cut out its thrusters', gives: { jets: 2 } },
      { id: 'cells', label: 'Drain its fuel cells', gives: { fuel: 40 } },
      { id: 'core', label: 'Pull its data core', gives: { points: 1, next: { wind: 2.5 } } },
    ] },
  { id: 'bounty', name: 'Bounty board',
    text: 'A bounty board is bolted to a bunker door. Two contracts are pinned to it, for a crew that sits across your road.',
    choices: [
      { id: 'hard', label: 'Take the hard contract', gives: { next: { bonus: 150, wind: 2.5 } } },
      { id: 'quiet', label: 'Take the quiet job', gives: { next: { bonus: 60 } } },
      { id: 'leave', label: 'Leave it pinned', gives: {} },
    ] },
];
export const EVENT_BY_ID = Object.fromEntries(EVENTS.map((e) => [e.id, e]));

export const eventOf = (stop) => (stop?.kind === 'event' ? EVENT_BY_ID[stop.event.id] : null);

// `a` plus a choice's `next`, as a new object (null when empty).
function mergeNext(a, b) {
  const n = { ...(a || {}) };
  if (b) {
    if (b.modifier) n.modifier = b.modifier;
    if (b.pay) n.pay = Math.max(n.pay || 1, b.pay);
    if (b.wind) n.wind = Math.max(n.wind || 0, b.wind);
    if (b.foeArmor) n.foeArmor = (n.foeArmor || 0) + b.foeArmor;
    if (b.bonus) n.bonus = (n.bonus || 0) + b.bonus;
  }
  return Object.keys(n).length ? n : null;
}

// A save's `next`, made safe (null when it holds nothing).
function cleanNext(next) {
  if (!next || typeof next !== 'object') return null;
  const n = {};
  if (MODIFIER_BY_ID[next.modifier]) n.modifier = next.modifier;
  const num = (v, max) => (Number.isFinite(v) && v > 0 ? Math.min(max, v) : 0);
  if (num(next.pay, 4)) n.pay = num(next.pay, 4);
  if (num(next.wind, 4)) n.wind = num(next.wind, 4);
  if (num(next.foeArmor, 200)) n.foeArmor = Math.floor(num(next.foeArmor, 200));
  if (num(next.bonus, 2000)) n.bonus = Math.floor(num(next.bonus, 2000));
  return Object.keys(n).length ? n : null;
}

// What an Event left for the next fight, in words: [{ text, bad }], `bad`
// for what makes the fight harder.
export function nextWords(next) {
  const out = [];
  if (!next) return out;
  if (next.modifier) out.push({ text: `${MODIFIER_BY_ID[next.modifier].name}, forced`, bad: false });
  if (next.pay) out.push({ text: next.pay === 2 ? 'Pays double' : `Pays ×${next.pay}`, bad: false });
  if (next.bonus) out.push({ text: `+$${next.bonus} for a win`, bad: false });
  if (next.wind) out.push({ text: `${WIND_NAME(next.wind)} wind at least`, bad: true });
  if (next.foeArmor) out.push({ text: `CPUs start with +${next.foeArmor} armor`, bad: true });
  return out;
}

const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

// What a choice's `gives` does, as things to show: [{ kind, text, bad }].
// `kind` picks the icon (money, ammo, point, armor, jet, fuel, hull, next).
// `ev` is the stop's event record (its crate and luck). With `settle` the
// wager is settled by its luck; without, it is described.
export function effectLines(g, ev, settle = false) {
  const out = [];
  const add = (kind, text, bad = false) => out.push({ kind, text, bad });
  if (g.money) add('money', `${g.money > 0 ? '+' : '−'}$${Math.abs(g.money)}`, g.money < 0);
  if (g.points) add('point', `${g.points > 0 ? '+' : '−'}${plural(Math.abs(g.points), 'skill point')}`, g.points < 0);
  if (g.crate) add('ammo', Object.entries(ev.crate).map(([id, n]) => `${n} ${WEAPON_BY_ID[id]?.name || id}`).join(' · '));
  if (g.jets) add('jet', `+${plural(g.jets, 'jump jet charge')}`);
  if (g.armor) add('armor', `+${g.armor} armor at the start of the next fight`);
  if (g.fuel) add('fuel', `+${g.fuel} m of driving in the next fight`);
  if (g.hulls) add('hull', `${g.hulls > 0 ? '+' : '−'}${plural(Math.abs(g.hulls), 'spare hull')}`, g.hulls < 0);
  if (g.wager) {
    const w = g.wager;
    if (!settle) add('money', `Stake $${w.stake}: win $${w.prize}, or lose the stake`);
    else if (wagerWon(ev)) add('money', `You win: +$${w.prize - w.stake}`);
    else add('money', `You lose: −$${w.stake}`, true);
  }
  for (const w of nextWords(g.next)) add('next', `Next fight: ${w.text}`, w.bad);
  return out;
}

const wagerWon = (ev) => ev.luck < 0.5;

// Can this choice be taken? { can, why }.
function choiceCheck(state, ch) {
  const n = ch.needs || {};
  const k = state.kit;
  if (n.money && k.money < n.money) return { can: false, why: `Needs $${n.money}` };
  if (n.points && k.points < n.points) return { can: false, why: 'Needs a skill point' };
  if (n.hullsBelow && state.hulls >= RUN.hulls) return { can: false, why: 'Your hulls are whole' };
  if (n.hulls && state.hulls < n.hulls) return { can: false, why: 'No spare hull to give' };
  return { can: true, why: '' };
}

// The event at the current stop for its card:
// { id, name, text, choices: [{ id, label, lines, can, why }] }.
export function eventCard(state) {
  const stop = currentStop(state);
  const ev = eventOf(stop);
  if (!ev) return null;
  return { id: ev.id, name: ev.name, text: ev.text, choices: ev.choices.map((c) => ({ id: c.id, label: c.label, lines: effectLines(c.gives, stop.event), ...choiceCheck(state, c) })) };
}

// Take a choice at the Event you are at: a new state, and what happened
// (`lines`, as effectLines). The choice is recorded in the log and the stop is
// settled. Anything for the next fight lands in `next`.
export function applyEvent(state, choiceId) {
  const stop = currentStop(state);
  if (!stop || stop.kind !== 'event' || state.done) throw new Error('no event here');
  const ev = EVENT_BY_ID[stop.event.id];
  const ch = ev.choices.find((c) => c.id === choiceId);
  if (!ch) throw new Error(`no ${choiceId} at this event`);
  const check = choiceCheck(state, ch);
  if (!check.can) throw new Error(check.why);
  const s = clone(state);
  const g = ch.gives;
  const kit = s.kit;
  if (g.money) kit.money = Math.max(0, kit.money + g.money);
  if (g.points) kit.points = Math.max(0, kit.points + g.points);
  if (g.crate) addTo(kit, { ammo: stop.event.crate });
  if (g.jets) kit.jets += g.jets;
  if (g.armor) kit.pendingArmor += g.armor;
  if (g.fuel) kit.pendingFuel += g.fuel;
  if (g.hulls) s.hulls = Math.max(0, Math.min(RUN.hulls, s.hulls + g.hulls));
  if (g.wager) kit.money = Math.max(0, kit.money + (wagerWon(stop.event) ? g.wager.prize - g.wager.stake : -g.wager.stake));
  if (g.next) s.next = mergeNext(s.next, g.next);
  const lines = effectLines(g, stop.event, true);
  s.done = true;
  s.log.push({ stop: stop.id, kind: 'event', event: ev.id, choice: ch.id, label: ch.label, lines });
  return { state: s, outcome: { event: ev.name, label: ch.label, lines } };
}

// A stop's match as the next fight will play it, an Event's say on top:
// { modifier, maxWind }. The boss's match is its own.
export function matchNow(stop, next) {
  const m = stop.match;
  if (!m) return {};
  if (stop.kind === 'boss' || !next) return { modifier: m.modifier, maxWind: m.maxWind };
  const maxWind = next.wind ? Math.max(m.maxWind, next.wind) : m.maxWind;
  const modifier = next.modifier || (next.wind && MODIFIER_BY_ID[m.modifier]?.calm ? 'clear' : m.modifier);
  return { modifier, maxWind };
}

// A fight's reward as it will pay: the stop's, with an Event's pay and bonus.
export function rewardNow(stop, next) {
  const r = stop.reward;
  if (!r || !next || stop.kind === 'boss') return r;
  return { ...r, money: Math.round((r.money || 0) * (next.pay || 1)) + (next.bonus || 0) };
}

// ---------------------------------------------------------------- matches

// The partners on offer for the boss fight: one CPU you beat, or a choice of
// two (the toughest, an Elite first, and the most recent other one). With
// none beaten, a plain Normal CPU comes along.
export function allyChoices(state) {
  const seen = new Set();
  const all = [];
  for (const f of [...state.beaten].reverse()) if (!seen.has(f.name)) { seen.add(f.name); all.push(f); }
  if (!all.length) return [{ name: 'Rook', ai: 'normal', perks: [] }];
  const rank = (f) => (f.elite ? 3 : { hard: 2, normal: 1, easy: 0 }[f.ai] || 0);
  const best = all.reduce((a, b) => (rank(b) > rank(a) ? b : a));
  const other = all.find((f) => f !== best);
  return other ? [best, other] : [best];
}

// The Game config for the current stop's fight. `ally` (one of allyChoices)
// for the boss. The human is the first tank and carries the run's kit.
export function matchConfig(state, { ally = null } = {}) {
  const stop = currentStop(state);
  if (!stop?.match) throw new Error('no fight here');
  const m = stop.match;
  const world = WORLD_BY_ID[m.world] || WORLD_BY_ID.hilly;
  const me = { name: state.name || 'You', ai: null, kit: clone(state.kit) };
  if (stop.kind === 'boss') {
    const a = ally || allyChoices(state)[0];
    const cfg = bossMatch(me.name, { ally: { name: a.name, ai: a.ai }, conditions: { maxWind: m.maxWind, hills: world.hills }, lab: RUN.lab });
    cfg.players[0].kit = me.kit;
    if (a.perks?.length) cfg.players[1].kit = { perks: [...a.perks] };
    // The boss is always fought under clear skies, as its card says: a forced
    // 'clear' (a null modifier would roll a random one each round).
    return { ...cfg, seed: m.seed, time: m.time, modifier: 'clear' };
  }
  const next = state.next;
  const now = matchNow(stop, next);
  return {
    players: [me, ...m.foes.map((f) => ({ name: f.name, ai: f.ai,
      kit: { perks: [...(f.perks || [])], ...(f.up ? { up: [...f.up] } : {}), ...(m.rounds > 1 ? { money: RUN.foeMoney } : {}), ...(next?.foeArmor ? { pendingArmor: next.foeArmor } : {}) } }))],
    rounds: m.rounds, seed: m.seed, maxWind: now.maxWind, hills: world.hills, world: world.world,
    edges: m.edges, time: m.time, modifier: now.modifier, firing: 'volley', fog: false, pay: RUN.matchPay * (next?.pay || 1),
    weapons: null, perks: null, modifiers: null, lab: { ...RUN.lab },
  };
}

// A Game to spend points and shop with off the field (the map's Skills, the
// Depot's armory): one tank with the run's kit, in the shop, with the whole
// armory open. Read the kit back with kitOf(game.players[0]).
export function kitGame(state) {
  const g = new Game({ players: [{ name: state.name || 'You', ai: null, kit: clone(state.kit) }], seed: state.seed, resolution: 16, rounds: 99, lab: { ...RUN.lab } });
  g.round = 2;
  g.phase = 'shop';
  const p = g.players[0];
  p.bought = [];
  p.picked = [];
  g.offerSkills(p);
  return g;
}
export { kitOf };

// ---------------------------------------------------------------- words

const WIND_NAME = (v) => (WINDS.find((w) => w.value === v)?.name || `Wind ${v}`);
// What the map's edge does to a shell, in plain words (a stop card's chip).
const EDGE_NAME = { open: 'Shells fly off the edge', wall: 'Shells burst on the edge wall', bounce: 'Shells bounce off the edge', wrap: 'Shells wrap to the far side' };
const AI_NAME = { easy: 'Easy', normal: 'Normal', hard: 'Hard' };

// A stop's match in words, for its card: { world, wind, edges, time, modifier, foes, rounds }.
export function stopDetails(stop, next = null) {
  const m = stop.match;
  if (!m) return null;
  const now = matchNow(stop, next);
  const mod = now.modifier ? MODIFIER_BY_ID[now.modifier] : null;
  return {
    world: WORLD_BY_ID[m.world]?.name || m.world,
    wind: mod?.calm ? 'No wind' : `${WIND_NAME(now.maxWind)} wind`,
    edges: EDGE_NAME[m.edges] || m.edges,
    time: timeName(m.time),
    // What the fight really rolls: `modifierId` is the round modifier every round
    // of it plays under (matchConfig forces it), 'clear' for none.
    modifierId: mod ? mod.id : 'clear',
    modifier: mod ? mod.name : 'Clear skies',
    modifierDesc: mod ? mod.desc : '',
    changed: now.modifier !== m.modifier || now.maxWind !== m.maxWind,   // an Event has altered the round
    rounds: m.rounds,
    foes: m.foes.map((f) => ({
      name: f.name, level: f.boss ? `${BOSS.hp} hp` : AI_NAME[f.ai] || f.ai,
      extra: f.boss ? bossWords().extra : f.mod ? `${MODS.find((d) => d.id === f.mod)?.name} L${f.level}, up from the start` : '',
    })),
  };
}

// How far along the run is: the stop you are at, or the next one once it
// is settled (the last at the end), of the seven; with its tier's name.
// { n, of, name, text: "Stop 3 of 7 · Badlands" }.
// With `here` it stays on the stop you are at even when it is settled (the
// result card of a fight just fought, an Event's result).
export function runProgress(state, { here = false } = {}) {
  const of = RUN.tiers + 1;
  const n = Math.max(1, Math.min(of, state.path.length + (!here && state.done && !state.over ? 1 : 0)));
  const name = TIER_NAMES[n - 1] || '';
  return { n, of, name, text: `Stop ${n} of ${of}${name ? ` · ${name}` : ''}` };
}

// The run's line for a fight's round banner: "Run · Stop 3 of 7 · Elite · 2 spare hulls".
export function runLine(state) {
  const stop = currentStop(state);
  const pr = runProgress(state, { here: true });
  const kind = stop ? (stop.kind === 'boss' ? 'The boss' : KINDS[stop.kind].name) : '';
  return ['Run', `Stop ${pr.n} of ${pr.of}`, kind, `${state.hulls} spare hull${state.hulls === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
}

// How many stops it is to the nearest Depot from stop `id`: 0 if it is one,
// 1 if the next stop can be, and so on; null when none lies on any road from it.
export function depotSteps(state, id) {
  const map = mapOf(state);
  let layer = [id];
  for (let n = 0; layer.length; n++) {
    if (layer.some((x) => map.byId[x]?.kind === 'depot')) return n;
    layer = [...new Set(layer.flatMap((x) => map.byId[x]?.next || []))];
  }
  return null;
}

// The nearest Depot ahead of where you stand: { steps } (1 is the next stop you
// can pick), or null when none is left. From a stop not settled yet its own
// roads count (and the stop itself if it is a Depot: 0).
export function depotAhead(state) {
  if (state.over) return null;
  const map = mapOf(state);
  const from = state.at == null ? map.tiers[0].map((s) => s.id) : state.done ? [...(map.byId[state.at]?.next || [])] : [state.at];
  const steps = from.map((id) => depotSteps(state, id)).filter((n) => n != null);
  if (!steps.length) return null;
  const n = Math.min(...steps);
  return { steps: state.at != null && !state.done ? n : n + 1 };
}

// The Depot line for a stop's card or the panel, in words (`steps` as depotSteps counts from that stop).
export function depotWords(steps) {
  if (steps == null) return 'No Depot on the roads from here';
  if (steps === 0) return 'A Depot: spend your money here';
  if (steps === 1) return 'A Depot is the very next stop after this';
  return `A Depot is ${steps} stops after this`;
}

// Where the nearest Depot is, for the map's panel ({ steps } from depotAhead).
export function depotAheadWords(ahead) {
  if (!ahead) return 'No Depot left on your road. Money still buys things at Events.';
  if (ahead.steps <= 0) return 'You are at a Depot.';
  if (ahead.steps === 1) return 'A Depot is among your next stops.';
  return `The nearest Depot is ${ahead.steps} stops ahead.`;
}

// A tank you beat, as your ally on the boss's card: { level, ranks }, its
// ranks in words: mods with their level, then the rest ("Reinforced Hull ×2").
export function allyWords(f) {
  const perks = f.perks || [];
  const mods = kitMods({ perks }).map((m) => `${m.name} L${m.level}`);
  const count = {};
  for (const id of perks) if (PERK_BY_ID[id] && !PERK_BY_ID[id].mods && !PERK_BY_ID[id].weapon) count[id] = (count[id] || 0) + 1;
  const rest = Object.entries(count).map(([id, n]) => `${PERK_BY_ID[id].name}${n > 1 ? ` ×${n}` : ''}`);
  return { level: f.elite ? 'Elite' : AI_NAME[f.ai] || f.ai, ranks: [...mods, ...rest] };
}

// The boss on its card, from core/boss.js: its health, where it sits and
// what it has up (`extra`), then what comes later and its weak spot (`lines`).
export function bossWords() {
  const mod = (id) => MODS.find((d) => d.id === id)?.name || id;
  return {
    hp: BOSS.hp,
    extra: `On a fort ${ARENA.fort.top} m up, ${mod('pointdef')} L${BOSS.pointdef} up`,
    lines: [
      `Under ${Math.round(BOSS.phases[0] * 100)}% health: a ${mod('orbiter')} L${BOSS.orbiter}; under ${Math.round(BOSS.phases[1] * 100)}%: two shots a turn`,
      `Weak from above: a shell coming down steeply does ${Math.round((BOSS.weak.mult - 1) * 100)}% more`,
    ],
  };
}

// A reward in words: "$180 · 2 Napalm · +1 skill point".
export function rewardWords(r) {
  if (!r) return '';
  const out = [];
  if (r.money) out.push(`$${r.money}`);
  for (const [id, n] of Object.entries(r.ammo || {})) out.push(`${n} ${WEAPON_BY_ID[id]?.name || id}`);
  if (r.points) out.push(`+${r.points} skill point${r.points > 1 ? 's' : ''}`);
  return out.join(' · ');
}

// A reward or a cache offer as things to show, one per kind: [{ kind, text,
// n?, items? }]. Money is `{ kind: 'money', n, text: '$150' }`, a skill point
// `{ kind: 'point', n, text: '+1 skill point' }`, and ammo one `{ kind: 'ammo',
// items: [{ id, name, n }], text: '2 Breacher · 1 Roller' }`, the crate's
// contents by their real names.
export function rewardItems(r) {
  if (!r) return [];
  const out = [];
  if (r.money) out.push({ kind: 'money', n: r.money, text: `$${r.money}` });
  const items = Object.entries(r.ammo || {}).filter(([, n]) => n > 0).map(([id, n]) => ({ id, n, name: WEAPON_BY_ID[id]?.name || id }));
  if (items.length) out.push({ kind: 'ammo', items, text: items.map((i) => `${i.n} ${i.name}`).join(' · ') });
  if (r.points) out.push({ kind: 'point', n: r.points, text: `+${r.points} skill point${r.points > 1 ? 's' : ''}` });
  return out;
}

// The variant swaps open at a Depot, each as what you have and what you would
// switch to: [{ weapon, name, now: { id, name, desc }, then: { id, name, desc }, upgrade }].
// `desc` is the variant's line without its "Weapon Variant: " lead.
export function variantSwaps(kit) {
  const perks = kit.perks || [];
  const side = (id) => ({ id, name: PERK_BY_ID[id].name, desc: PERK_BY_ID[id].desc.replace(/^[^:]*: /, '') });
  return forksTaken(kit).map((f) => ({
    weapon: f.weapon, name: WEAPON_BY_ID[f.weapon].name, now: side(f.taken), then: side(f.other), upgrade: perks.includes(`${f.weapon}:up`),
  }));
}

// The mods a kit holds, from its ranks: [{ id, name, level }].
export function kitMods(kit) {
  const p = { perks: kit.perks || [] };
  return MODS.map((d) => ({ id: d.id, name: d.name, level: modLevel(RUN.lab, p, d.id) })).filter((m) => m.level > 0);
}

// The end of a run: { over, route: [{ id, kind, name, won? }], fights: { won, lost }, build }.
export function runSummary(state) {
  const map = mapOf(state);
  const route = state.path.map((id) => {
    const stop = map.byId[id];
    const fights = state.log.filter((l) => l.stop === id && l.won != null);
    const d = stop.match ? stopDetails(stop) : null;
    const took = state.log.filter((l) => l.stop === id && l.kind === 'cache').pop()?.offer;
    const ev = state.log.filter((l) => l.stop === id && l.kind === 'event').pop();
    return {
      detail: ev ? `${EVENT_BY_ID[ev.event]?.name || 'Event'} · ${ev.label}` : '',
      id, kind: stop.kind, name: KINDS[stop.kind].name, where: d ? d.world : '', won: fights.length ? fights[fights.length - 1].won : null, tries: fights.length,
      foes: d ? d.foes.map((f) => f.name) : [], took: took ? rewardWords(took) : '',
      dealt: fights.reduce((n, l) => n + whole(l.dealt), 0), taken: fights.reduce((n, l) => n + whole(l.taken), 0),
    };
  });
  const fought = state.log.filter((l) => l.won != null);
  const perks = state.kit.perks || [];
  const ranks = [...new Set(perks)].filter((id) => !PERK_BY_ID[id]?.weapon && !PERK_BY_ID[id]?.mods).map((id) => PERK_BY_ID[id].name);
  const variants = forksTaken(state.kit).map((f) => `${WEAPON_BY_ID[f.weapon].name} · ${PERK_BY_ID[f.taken].name}${perks.includes(`${f.weapon}:up`) ? ' +' : ''}`);
  return {
    over: state.over, hulls: state.hulls, route, damage: { dealt: whole(state.stats?.dealt), taken: whole(state.stats?.taken) },
    fights: { won: fought.filter((l) => l.won).length, lost: fought.filter((l) => !l.won).length },
    build: { ranks, variants, mods: kitMods(state.kit), money: state.kit.money, points: state.kit.points,
      ammo: Object.entries(state.kit.inventory).map(([id, n]) => `${n} ${WEAPON_BY_ID[id]?.name || id}`) },
  };
}

// ---------------------------------------------------------------- saving

// The run in progress, from the browser's storage, checked; null when there
// is none, it is from another version, or it does not fit its map.
export function loadRun(storage, key = RUN_KEY) {
  let raw = null;
  try { raw = JSON.parse(storage.getItem(key) || 'null'); } catch { return null; }
  if (!raw || typeof raw !== 'object' || raw.v !== RUN.version || !Number.isInteger(raw.seed)) return null;
  const mapv = raw.mapv === 2 ? 2 : 1;   // a save from before Event stops has no `mapv`: its map is the old one
  const map = runMap(raw.seed, mapv);
  const path = Array.isArray(raw.path) ? raw.path.filter((id) => map.byId[id]) : [];
  if (path.length !== (raw.path || []).length) return null;
  for (let i = 1; i < path.length; i++) if (path[i] !== path[i - 1] && !map.byId[path[i - 1]].next.includes(path[i])) return null;
  const at = raw.at == null ? null : map.byId[raw.at] ? raw.at : undefined;
  if (at === undefined || (at !== null && path[path.length - 1] !== at)) return null;
  return {
    v: RUN.version, seed: raw.seed >>> 0, name: String(raw.name || 'You').slice(0, 14), mapv, at, done: raw.done !== false, path,
    kit: cleanKit(raw.kit), hulls: Math.max(0, Math.min(RUN.hulls, Math.floor(raw.hulls ?? RUN.hulls))),
    beaten: (Array.isArray(raw.beaten) ? raw.beaten : []).filter((f) => f && typeof f.name === 'string')
      .map((f) => ({ name: f.name.slice(0, 14), ai: AI_NAME[f.ai] ? f.ai : 'normal', perks: (f.perks || []).filter((id) => PERK_BY_ID[id]), elite: !!f.elite, stop: f.stop })),
    log: Array.isArray(raw.log) ? raw.log.filter((l) => l && map.byId[l.stop]) : [],
    over: raw.over === 'won' || raw.over === 'lost' ? raw.over : null,
    swapped: map.byId[raw.swapped] ? raw.swapped : null,
    fighting: raw.fighting != null && raw.fighting === at && raw.done === false ? at : null,
    stats: { dealt: whole(raw.stats?.dealt), taken: whole(raw.stats?.taken) },   // saves from before the totals load as zeros
    next: cleanNext(raw.next),   // saves from before Events have none
  };
}

export function saveRun(storage, state) {
  try { storage.setItem(RUN_KEY, JSON.stringify(state)); } catch { /* private mode */ }
}

export function clearRun(storage) {
  try { storage.removeItem(RUN_KEY); } catch { /* private mode */ }
}

// The last finished run, kept so its summary can be read again from the
// launch screen (the run in progress is thrown away at New run or Menu).
// It is the finished state itself, which is small, and the summary is made
// from it as ever.
export function saveLastRun(storage, state) {
  if (!state?.over) return;
  try { storage.setItem(LAST_KEY, JSON.stringify(state)); } catch { /* private mode */ }
}

// The last finished run, checked like any save, or null.
export function loadLastRun(storage) {
  const s = loadRun(storage, LAST_KEY);
  return s?.over ? s : null;
}
