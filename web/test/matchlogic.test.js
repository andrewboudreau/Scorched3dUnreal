import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  matchOrder, roundOrder, matchTitle, roundTitle, nextStep, continueText, hotseatStep, handoffTitle, handoffDoing, handoffText,
  draftDoing, draftSkipText, shopDoneText, shopOpenNote, boughtNote, standingsTable, statsTable, awards, SHOP_HINT,
  leaveWords, spectating, needsPass, passTitle, passDoing, passText, rematchOn,
} from '../src/matchlogic.js';

const stats = (o = {}) => ({ shots: 0, hits: 0, damage: 0, kills: 0, longest: 0, probes: 0, ...o });
const tank = (id, name, o = {}) => ({ id, name, color: '#fff', wins: 0, money: 0, alive: true, stats: stats(), ...o });

test('the match card lists by wins, then money; the round card by wins', () => {
  const a = tank(0, 'Ana', { wins: 1, money: 50 }), b = tank(1, 'Bo', { wins: 2, money: 0 }), c = tank(2, 'Cy', { wins: 1, money: 90 });
  assert.deepEqual(matchOrder([a, b, c]).map((p) => p.name), ['Bo', 'Cy', 'Ana']);
  assert.deepEqual(roundOrder([a, b, c]).map((p) => p.name), ['Bo', 'Ana', 'Cy']);   // a stable sort keeps Ana first
  assert.equal(matchTitle(b), 'Match winner: Bo');
  assert.equal(roundTitle(2, a), 'Round 2: Ana wins');
  assert.equal(roundTitle(3, null), 'Round 3 is a draw');
});

test('after the round card: the next round, the skills or the armory', () => {
  const me = tank(0, 'You');
  assert.equal(nextStep({ localHumans: [], round: 1 }), 'round');
  assert.equal(continueText({ localHumans: [], round: 1 }), 'Start round 2');
  assert.equal(nextStep({ localHumans: [me], draftOn: true }), 'skills');
  assert.equal(continueText({ localHumans: [me], draftOn: true }), 'Continue to your skills');
  assert.equal(continueText({ localHumans: [me], draftOn: false }), 'Continue to the armory');
});

test('hot seat: whose go it is, the hand-off card', () => {
  const a = tank(0, 'Ana'), b = tank(1, 'Bo');
  assert.equal(hotseatStep([a, b], b, 'volley 2'), 'Player 2 of 2 · volley 2');
  assert.equal(hotseatStep([a], a, 'shopping for round 2'), 'shopping for round 2');
  assert.equal(handoffTitle(b), 'Bo, plan your shot');
  assert.equal(handoffDoing(0), 'volley 1');
  assert.match(handoffText(true), /tap Lock in\./);
  assert.match(handoffText(false), /press Space to lock it in\./);
});

test('hot seat between rounds: the pass card before each human but the first', () => {
  const a = tank(0, 'You'), b = tank(1, 'Marlow');
  assert.equal(needsPass([a, b], null, 0), false, 'the first shopper: the round card was everyone\'s');
  assert.equal(needsPass([a, b], 0, 1), true, 'You to Marlow');
  assert.equal(needsPass([a, b], 1, 1), false, 'the same human, skills to armory');
  assert.equal(needsPass([a, b], 1, null), false, 'nobody left: the round starts');
  assert.equal(needsPass([a], null, 0), false);
  assert.equal(needsPass([a], 0, 0), false);
  assert.equal(passTitle(b), 'Pass to Marlow');
  assert.equal(passDoing(1, true), 'skills and armory for round 2');
  assert.equal(passDoing(2, false), 'armory for round 3');
  assert.equal(hotseatStep([a, b], b, passDoing(1, true)), 'Player 2 of 2 · skills and armory for round 2');
  assert.match(passText(b, true), /^Everyone else, look away: Marlow's kit and money are next\. Tap Ready when Marlow has the screen\.$/);
  assert.match(passText(b, false), /Press Ready when Marlow has the keyboard/);
});

test('skills and armory lines', () => {
  assert.equal(draftDoing(3), '3 skill points to spend');
  assert.equal(draftDoing(1), '1 skill point to spend');
  assert.equal(draftDoing(0), 'all points spent');
  assert.equal(draftSkipText(2), 'Keep 2 points for later · Armory');
  assert.equal(draftSkipText(1), 'Keep 1 point for later · Armory');
  assert.equal(draftSkipText(0), 'Go to the armory');
  assert.equal(shopDoneText(tank(1, 'Bo'), false, 1), 'Done · pass to Bo');
  assert.equal(shopDoneText(null, true, 1), 'Done · ready for the next round');
  assert.equal(shopDoneText(null, false, 1), 'Done · start round 2');
  assert.equal(shopOpenNote(true, false), SHOP_HINT);
  assert.equal(shopOpenNote(true, true), `${SHOP_HINT} Haggler prices applied.`);
  assert.equal(shopOpenNote(false, true), `Nothing in reach this time. ${SHOP_HINT}`);
  assert.equal(boughtNote({ name: 'Shield' }, 2, 300, 50), 'Bought Shield level 2 for $300. $50 left.');
  assert.equal(boughtNote({ name: 'Shell', bundle: 5 }, 0, 40, 10), 'Bought 5 × Shell for $40. $10 left.');
  assert.equal(boughtNote({ name: 'Nuke' }, 0, 900, 0), 'Bought Nuke for $900. $0 left.');
});

test('the match-over tables escape names and mark the destroyed', () => {
  const html = standingsTable([tank(0, '<Ana>', { wins: 2, money: 120, alive: false })]);
  assert.match(html, /&lt;Ana&gt; <span style="color:#9aa6b2">\(destroyed\)<\/span>/);
  assert.match(html, /<td>2<\/td><td>\$120<\/td>/);
  const st = statsTable([tank(0, 'Bo', { stats: stats({ shots: 4, hits: 1, damage: 80.4, kills: 1, longest: 212.6, probes: 2 }) }), tank(1, 'Cy')]);
  assert.match(st, /<td>1 \/ 4<\/td><td>25%<\/td><td>80<\/td><td>1<\/td>\s*<td>213 m<\/td><td>2<\/td>/);
  assert.match(st, /<td>0 \/ 0<\/td><td>–<\/td><td>0<\/td><td>0<\/td>\s*<td>–<\/td><td>–<\/td>/);
});

test('awards: the best at each, only when someone earned it', () => {
  assert.equal(awards([tank(0, 'Ana'), tank(1, 'Bo')]), '');
  const a = tank(0, 'Ana', { stats: stats({ shots: 3, hits: 2, damage: 50, longest: 100 }) });
  const b = tank(1, 'Bo', { stats: stats({ shots: 5, hits: 2, damage: 90, kills: 1, longest: 300 }) });
  const html = awards([a, b]);
  assert.match(html, /Sharpshooter: <b style="color:#fff">Ana<\/b>, 2 of 3 shots hit/);
  assert.match(html, /Longest hit: <b style="color:#fff">Bo<\/b>, 300 m/);
  assert.match(html, /Most damage: <b style="color:#fff">Bo<\/b>, 90/);
  assert.match(html, /Most kills: <b style="color:#fff">Bo<\/b>, 1/);
  // Two shots are too few for the sharpshooter.
  assert.doesNotMatch(awards([tank(0, 'Cy', { stats: stats({ shots: 2, hits: 2 }) })]), /Sharpshooter/);
});

test('leave match: what it asks, offline, in a room and in a run', () => {
  const off = leaveWords();
  assert.equal(off.label, 'Leave match');
  assert.match(off.ask, /menu/);
  assert.match(leaveWords({ online: true }).ask, /others see you go.*CPU takes over/);
  assert.match(leaveWords({ online: true, host: true }).ask, /ends for everyone/);
  const run = leaveWords({ run: true });
  assert.equal(run.label, 'Leave the fight');
  assert.match(run.ask, /run map.*starts over/);
  for (const w of [off, run, leaveWords({ online: true })]) assert.ok(w.yes && w.no);
});

test('the match-over card offers Rematch only for this screen\'s own matches', () => {
  const config = { rounds: 3 };
  assert.equal(rematchOn({ config }), true);
  assert.equal(rematchOn({ online: true, config }), false, 'online, the rematch is the host\'s call');
  assert.equal(rematchOn({ run: true, config }), false);
  assert.equal(rematchOn({}), false, 'nothing to play again');
});

test('the Leave chip: only while nobody plays on this screen', () => {
  const me = tank(0, 'You');
  assert.equal(spectating(null), false);
  assert.equal(spectating({ localHumans: [me], phase: 'aim' }), false);
  assert.equal(spectating({ localHumans: [], phase: 'aim' }), true);
  assert.equal(spectating({ localHumans: [], phase: 'matchOver' }), false, 'the match-over card has its own buttons');
});
