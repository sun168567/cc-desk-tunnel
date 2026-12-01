import {
  checkForward,
  forwardsOf,
  newForwardId,
  readForwards,
  removeForward,
  saveForward,
  setForwarding,
} from '../../desktop/electron/forward-rules.mjs';
import { t } from './i18n.mjs';
import { pad, pick } from './picker.mjs';

// `ccdt forward`: the user's forwards to the service at `url`, kept on this computer in the desktop client's
// directory (`base`) for both of them (forward-rules.mjs); whichever carries this computer's commands offers them.
// Adding a forward or turning forwarding on asks the person at the terminal, and nothing else can answer: a program
// without one is refused, Claude over ssh among them, whose requests the desktop client puts to the user instead.
// Removing one and turning forwarding off take away access, and ask nothing.
export async function forwardCommand(
  base,
  url,
  [action = 'list', ...args],
  { say, out, input, output = process.stderr },
) {
  const confirm = async (question, yes) => {
    if (!input.isTTY) throw new Error(t('cli:forward.needsTerminal'));
    return (await pick(question, [yes, t('cli:forward.cancel')], input, output)) === 0;
  };
  if (action === 'list') {
    const { enabled } = readForwards(base);
    const lines = [
      enabled ? t('cli:forward.on') : t('cli:forward.off'),
      `${pad('SSH', 16)}${t('cli:forward.ssh')}`,
      ...forwardsOf(base, url).map(
        (forward) =>
          `${pad(forward.name || forward.id, 16)}${t('cli:forward.route', { port: forward.port, target: forward.target })}`,
      ),
    ];
    out(`${lines.join('\n')}\n`);
    return 0;
  }
  if (action === 'add') {
    const [port, target, ...words] = args;
    const name = words.join(' ');
    if (!/^\d{1,5}$/.test(port ?? '') || !target) {
      say(t('cli:forward.usage'));
      return 2;
    }
    const forward = { id: newForwardId(base, url, name), name, port: Number(port), target };
    // Checked before asking, so that the question is not put for a forward that cannot be kept.
    checkForward(base, url, forward);
    if (!(await confirm(t('cli:forward.addQuestion', { port, target }), t('cli:forward.add')))) {
      say(t('cli:cancelled'));
      return 1;
    }
    saveForward(base, url, forward);
    say(
      readForwards(base).enabled
        ? t('cli:forward.added', { port })
        : t('cli:forward.addedOff', { port }),
    );
    return 0;
  }
  if (action === 'remove' || action === 'rm') {
    const [which] = args;
    const found = forwardsOf(base, url).find(
      (forward) => forward.id === which || forward.name === which || String(forward.port) === which,
    );
    if (!found) throw new Error(t('cli:forward.unknown', { name: which ?? '' }));
    removeForward(base, url, found.id);
    say(t('cli:forward.removed', { name: found.name || found.id }));
    return 0;
  }
  if (action === 'on') {
    if (readForwards(base).enabled) return (say(t('cli:forward.on')), 0);
    if (!(await confirm(t('cli:forward.onQuestion'), t('cli:forward.turnOn')))) {
      say(t('cli:cancelled'));
      return 1;
    }
    setForwarding(base, true);
    say(t('cli:forward.on'));
    return 0;
  }
  if (action === 'off') {
    setForwarding(base, false);
    say(t('cli:forward.off'));
    return 0;
  }
  say(t('cli:forward.usage'));
  return 2;
}
