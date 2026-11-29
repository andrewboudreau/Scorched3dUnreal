// The launch screen's rules: which view opens, and which run choice is the headline.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LAUNCH_VIEWS, launchView, startView, runLaunch } from '../src/launchlogic.js';
import { startRun, startFight, chooseStop, mapOf } from '../src/core/run.js';

test('the menu opens on home; an invite link opens Online', () => {
  assert.equal(startView(), 'home');
  assert.equal(startView({ invite: false }), 'home');
  assert.equal(startView({ invite: true }), 'online');
});

test('a view is home, custom or online; anything else is home', () => {
  assert.deepEqual(LAUNCH_VIEWS, ['home', 'custom', 'online']);
  for (const v of LAUNCH_VIEWS) assert.equal(launchView(v), v);
  for (const v of [undefined, null, '', 'tabs', 'run', 7]) assert.equal(launchView(v), 'home');
});

test('no run yet: Start a run is the headline, nothing quiet under it', () => {
  const r = runLaunch(null, null);
  assert.equal(r.headline, 'new');
  assert.equal(r.progress, '');
  assert.equal(r.abandon, null);
  assert.equal(r.last, null);
});

test('a run in progress: Continue is the headline, with how far along, and Abandon under it', () => {
  const s = startRun(5, 'Ana');
  const r = runLaunch(s, null);
  assert.equal(r.headline, 'continue');
  assert.equal(r.progress, 'Stop 1 of 7 · 2 spare hulls');
  assert.equal(r.abandon, 'Abandon run');
  assert.equal(r.note, '', 'nothing to explain until the first tap');
  assert.equal(runLaunch({ ...s, hulls: 1 }, null).progress, 'Stop 1 of 7 · 1 spare hull');
  const armed = runLaunch(s, null, { confirmAbandon: true });
  assert.equal(armed.abandon, 'Tap again to abandon', 'the second tap ends it');
  assert.match(armed.note, /not kept as Last run/, 'and says the run is not recorded');
});

test('a fight cut off by a closed page says it starts over', () => {
  let s = startRun(5, 'Ana');
  const fight = mapOf(s).tiers[0].find((st) => st.match);
  s = startFight(chooseStop(s, fight.id));
  const r = runLaunch(s, null);
  assert.equal(r.headline, 'continue');
  assert.equal(r.progress, 'Stop 1 of 7 · its fight starts over');
});

test('a finished run is not continued: Start a run again, Last run says how it went', () => {
  const s = startRun(5, 'Ana');
  const lost = { ...s, over: 'lost' };
  const r = runLaunch(lost, lost);
  assert.equal(r.headline, 'new', 'an ended run is not in progress');
  assert.equal(r.abandon, null);
  assert.equal(r.last, 'lost at stop 1 · 0 of 0 fights won');
  assert.match(runLaunch(null, { ...s, over: 'won' }).last, /^won · /);
  // A run in progress and an older finished one: both show.
  const both = runLaunch(s, lost);
  assert.equal(both.headline, 'continue');
  assert.ok(both.last);
});
