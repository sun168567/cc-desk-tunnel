import type { Command } from '@cc-desk-tunnel/protocol';

// New protocol commands stay desktop-only until explicitly admitted here.
export const browserCommands = new Set<Command['type']>([
  'server.session.create',
  // Only into a project of a connected computer: a browser has no computer of its own.
  'session.create',
  'session.subscribe',
  'session.history',
  'session.status',
  'session.stats',
  'session.rename',
  'session.delete',
  'session.configure',
  'session.mute',
  'session.compact',
  'message.send',
  'message.withdraw',
  'queue.add',
  'queue.remove',
  'queue.move',
  'queue.send',
  'queue.resume',
  'run.cancel',
  'run.continue',
  'run.task.stop',
  'run.task.background',
  'approval.reply',
  'approval.hold',
  // A browser opens no terminal, but writes to one open elsewhere or takes up its session.
  'terminal.close',
  'terminal.send',
  'usage.summary',
  'usage.query',
  'quota.watch',
  'presence',
  'account.status',
  'compaction.get',
  // As on the desktop: no window reads a plugin's secrets back, and whoever holds a browser's login can have commands
  // run on the user's computers already.
  'plugin.enable',
  'plugin.configure',
  'plugin.try',
  'plugin.log',
  // Browser and mobile windows may inspect background service logs and stop running services, never start them.
  'bg.stop',
  'bg.log',
  'web.settings.get',
  'web.settings.update',
  'web.sessions.revoke',
  'web.totp.setup',
  'web.totp.enable',
  'web.totp.disable',
]);

// What a browser changes is its user's doing; reading is told apart by the page with \web.activity\.
export const browserActivity = new Set<Command['type']>([
  'server.session.create',
  'session.create',
  'session.rename',
  'session.delete',
  'session.configure',
  'session.mute',
  'session.compact',
  'message.send',
  'message.withdraw',
  'queue.add',
  'queue.remove',
  'queue.move',
  'queue.send',
  'queue.resume',
  'run.cancel',
  'run.continue',
  'run.task.stop',
  'run.task.background',
  'approval.reply',
  'approval.hold',
  'terminal.close',
  'terminal.send',
  'plugin.enable',
  'plugin.configure',
  'plugin.try',
  'bg.stop',
  'web.settings.update',
  'web.sessions.revoke',
  'web.totp.setup',
  'web.totp.enable',
  'web.totp.disable',
]);

// Web settings, browser logins and the domain certificate are answered by WebAccess.
export const isWebCommand = (
  command: Command,
): command is Extract<Command, { type: `web.${string}` }> => command.type.startsWith('web.');
