// The launch screen's rules, with no DOM (tested in test/launchlogic.test.js).
//
// The screen (index.html #setup) is a main menu and two pages:
//
//   home     Single player: the run (a solo campaign, core/run.js) is the
//            headline, Start a run or Continue run, with Last run and Abandon
//            quieter under it. Then More ways to play: Quick match, Custom
//            match and Online.
//   custom   the match builder (local, hot seat, every option), with a way back
//   online   rooms, with a way back
//
// In an online room both pages show at once as the room's lobby (CSS, under
// body.net-lobby), whatever the view. The menu always opens on home, except an
// invite link (?room=CODE), which opens Online.

import { runProgress, fightCutOff, runSummary } from './core/run.js';

export const LAUNCH_VIEWS = ['home', 'custom', 'online'];

// Any other value is the main menu.
export const launchView = (v) => (LAUNCH_VIEWS.includes(v) ? v : 'home');

// What the menu opens on.
export const startView = ({ invite = false } = {}) => (invite ? 'online' : 'home');

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// The single-player block for the run in progress (`state`, or null) and the
// last finished run (`finished`, or null):
//   headline  'continue' while a run is in progress, else 'new' (Start a run)
//   progress  Continue's second line: how far along, and what is left
//   abandon   the quiet Abandon button's words, or null when there is no run
//   note      what the second tap of Abandon does, shown while it waits for it
//   last      Last run's second line, or null when no run has finished
export function runLaunch(state, finished, { confirmAbandon = false } = {}) {
  const live = !!state && !state.over;
  let progress = '';
  if (live) {
    const pr = runProgress(state);
    progress = fightCutOff(state)
      ? `Stop ${pr.n} of ${pr.of} · its fight starts over`
      : `Stop ${pr.n} of ${pr.of} · ${plural(state.hulls, 'spare hull')}`;
  }
  let last = null;
  if (finished) {
    const sum = runSummary(finished);
    const f = sum.fights.won + sum.fights.lost;
    last = `${finished.over === 'won' ? 'won' : `lost at stop ${runProgress(finished).n}`} · ${sum.fights.won} of ${plural(f, 'fight')} won`;
  }
  return {
    headline: live ? 'continue' : 'new',
    progress,
    abandon: live ? (confirmAbandon ? 'Tap again to abandon' : 'Abandon run') : null,
    note: live && confirmAbandon
      ? 'Abandoning throws this run away: it is not kept as Last run.'
      : '',
    last,
  };
}
