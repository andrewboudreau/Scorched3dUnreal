import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game } from '../src/core/game.js';
import {
  RUN, runMap, startRun, reachable, chooseStop, currentStop, applyFightResult, matchConfig, fightWon, stopDetails, runProgress,
  fightRounds, roundsWords, runLine, depotSteps, depotAhead, depotWords, depotAheadWords,
} from '../src/core/run.js';

// What the run's cards say against what the run does (core/run.js): the
// modifier a stop's card names is the one its fight plays under, a fight's
// rounds and forfeited reward in words, where the Depots are, the banner's line.

const SEEDS = Array.from({ length: 40 }, (_, i) => 1000 + i * 7919);

// The state of a run standing at stop `st`, ready to fight it.
const atStop = (seed, st, next = null) => ({ ...startRun(seed), at: st.id, done: false, path: [st.id], next });

test('every stop\'s card names the round modifier its fight really plays under, the boss included', () => {
  let bosses = 0;
  for (const seed of SEEDS.slice(0, 16)) {
    for (const st of runMap(seed).stops.filter((x) => x.match)) {
      const cfg = matchConfig(atStop(seed, st));
      assert.ok(cfg.modifier, `${st.id} forces a modifier, never a random roll`);
      const d = stopDetails(st);
      assert.equal(d.modifierId, cfg.modifier);
      const g = new Game({ ...cfg, resolution: 16 });
      g.start();
      assert.equal(g.modifier.name, d.modifier, `${seed}/${st.id}: the card says ${d.modifier}`);
      if (st.kind === 'boss') { bosses++; assert.equal(g.modifier.id, 'clear'); assert.equal(d.modifier, 'Clear skies'); }
    }
  }
  assert.equal(bosses, 16);
  // An Event's forced modifier too.
  const first = runMap(SEEDS[0]).tiers[0][0];
  const storm = atStop(SEEDS[0], first, { modifier: 'rain', pay: 2 });
  assert.equal(stopDetails(first, storm.next).modifierId, 'rain');
  assert.equal(matchConfig(storm).modifier, 'rain');
});

test('a card reads true about calm and the edge, in plain words', () => {
  const st = runMap(SEEDS[0]).tiers[0][0];
  const calm = stopDetails({ ...st, match: { ...st.match, modifier: 'calm', maxWind: 1.5 } });
  assert.equal(calm.wind, 'No wind');
  for (const e of ['open', 'wall', 'bounce', 'wrap']) {
    const words = stopDetails({ ...st, match: { ...st.match, edges: e } }).edges;
    assert.match(words, /^Shells /);
    assert.doesNotMatch(words, /walled|open edges/i);
  }
});

test('the rounds a fight was decided on, in words: a tie counts as a win', () => {
  const g = new Game({ players: [{ name: 'A' }, { name: 'B' }], resolution: 16, rounds: 2 });
  g.players[0].wins = 1; g.players[1].wins = 1;
  assert.deepEqual(fightRounds(g), { mine: 1, best: 1 });
  assert.equal(fightWon(g), true);
  assert.equal(roundsWords(fightRounds(g), true), 'Rounds 1-1: level, and a tie counts as a win');
  g.players[0].wins = 2; g.players[1].wins = 0;
  assert.equal(roundsWords(fightRounds(g), true), 'Rounds 2-0');
  g.players[0].wins = 0; g.players[1].wins = 1;
  assert.equal(fightWon(g), false);
  assert.match(roundsWords(fightRounds(g), false), /^Rounds 0-1: you won none/);
  g.players[1].wins = 0;
  assert.match(roundsWords(fightRounds(g), false), /nobody won a round/);
  assert.equal(roundsWords(null, true), null);
  assert.equal(fightRounds(new Game({ players: [{ name: 'A' }, { name: 'B' }], resolution: 16, boss: true })), null);
});

test('a lost fight records the reward it forfeited; a win and a lost boss have none', () => {
  const map = runMap(SEEDS[3]);
  const elite = map.stops.find((x) => x.kind === 'elite') || map.stops.find((x) => x.kind === 'fight');
  const s = atStop(SEEDS[3], elite);
  const lost = applyFightResult(s, { won: false, kit: s.kit, rounds: { mine: 0, best: 1 } });
  assert.equal(lost.state.done, true, 'you move on');
  assert.deepEqual(lost.outcome.forfeited, { ...elite.reward, points: (elite.reward.points || 0) + RUN.winPoints });
  assert.deepEqual(lost.outcome.rounds, { mine: 0, best: 1 });
  assert.equal(lost.outcome.reward, null);
  assert.equal(applyFightResult(s, { won: true, kit: s.kit }).outcome.forfeited, null);
  const boss = { ...startRun(SEEDS[3]), at: 'boss', done: false, path: ['boss'] };
  assert.equal(applyFightResult(boss, { won: false, kit: boss.kit }).outcome.forfeited, null);
  // A storm's double pay is forfeited as it would have paid.
  const storm = applyFightResult(atStop(SEEDS[3], elite, { pay: 2 }), { won: false, kit: s.kit });
  assert.equal(storm.outcome.forfeited.money, elite.reward.money * 2);
});

test('depotSteps counts the stops to the nearest Depot along the roads', () => {
  let withDepot = 0;
  for (const seed of SEEDS) {
    const s = startRun(seed);
    const map = runMap(seed);
    for (const st of map.stops) {
      const n = depotSteps(s, st.id);
      if (st.kind === 'depot') assert.equal(n, 0);
      else if (n != null) assert.ok(st.next.some((id) => depotSteps(s, id) === n - 1), 'one step nearer along a road');
      else assert.ok(st.next.every((id) => depotSteps(s, id) == null));
    }
    const near = Math.min(...map.tiers[0].map((x) => depotSteps(s, x.id)).filter((x) => x != null), Infinity);
    const ahead = depotAhead(s);
    if (near === Infinity) assert.equal(ahead, null); else { assert.equal(ahead.steps, near + 1); withDepot++; }
  }
  assert.ok(withDepot > 0);
  assert.equal(depotAhead({ ...startRun(SEEDS[0]), over: 'lost' }), null);
  assert.equal(depotWords(null), 'No Depot on the roads from here');
  assert.equal(depotWords(0), 'A Depot: spend your money here');
  assert.match(depotWords(1), /very next stop/);
  assert.match(depotWords(3), /3 stops after/);
  assert.match(depotAheadWords(null), /No Depot left/);
  assert.match(depotAheadWords({ steps: 2 }), /2 stops ahead/);
  assert.match(depotAheadWords({ steps: 1 }), /among your next stops/);
});

test('depotAhead from a stop not settled counts that stop itself', () => {
  for (const seed of SEEDS) {
    const depot = runMap(seed).stops.find((x) => x.kind === 'depot');
    if (depot) { assert.equal(depotAhead(atStop(seed, depot)).steps, 0); return; }
  }
  assert.fail('no seed has a depot');
});

test('the progress stays on this stop while its result is up, and the banner has a run line', () => {
  let s = startRun(SEEDS[2], 'Tester');
  s = chooseStop(s, reachable(s)[0]);
  assert.equal(runProgress(s).n, 1);
  const out = applyFightResult(s, { won: true, kit: s.kit }).state;
  assert.equal(runProgress(out).n, 2, 'on the map: the next stop');
  assert.equal(runProgress(out, { here: true }).n, 1, 'under its own result card: this one');
  assert.match(runLine(s), /^Run · Stop 1 of 7 · (Fight|Elite) · 2 spare hulls$/);
  assert.ok(runLine({ ...s, hulls: 1 }).endsWith('1 spare hull'));
  assert.match(runLine({ ...startRun(SEEDS[2]), at: 'boss', done: false, path: ['1', '2', '3', '4', '5', '6', 'boss'] }), /^Run · Stop 7 of 7 · The boss/);
});
