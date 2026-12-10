// Every catalog, by language and namespace. A namespace is one part of the program's text; adding one is a file
// in each language's folder and a line for each here.
import zhCommon from './locales/zh-CN/common.json' with { type: 'json' };
import zhAccount from './locales/zh-CN/account.json' with { type: 'json' };
import zhBrowser from './locales/zh-CN/browser.json' with { type: 'json' };
import zhCli from './locales/zh-CN/cli.json' with { type: 'json' };
import zhConnection from './locales/zh-CN/connection.json' with { type: 'json' };
import zhDesktop from './locales/zh-CN/desktop.json' with { type: 'json' };
import zhFiles from './locales/zh-CN/files.json' with { type: 'json' };
import zhHelp from './locales/zh-CN/help.json' with { type: 'json' };
import zhNav from './locales/zh-CN/nav.json' with { type: 'json' };
import zhSchedules from './locales/zh-CN/schedules.json' with { type: 'json' };
import zhService from './locales/zh-CN/service.json' with { type: 'json' };
import zhSession from './locales/zh-CN/session.json' with { type: 'json' };
import zhSettings from './locales/zh-CN/settings.json' with { type: 'json' };
import enCommon from './locales/en/common.json' with { type: 'json' };
import enAccount from './locales/en/account.json' with { type: 'json' };
import enBrowser from './locales/en/browser.json' with { type: 'json' };
import enCli from './locales/en/cli.json' with { type: 'json' };
import enConnection from './locales/en/connection.json' with { type: 'json' };
import enDesktop from './locales/en/desktop.json' with { type: 'json' };
import enFiles from './locales/en/files.json' with { type: 'json' };
import enHelp from './locales/en/help.json' with { type: 'json' };
import enNav from './locales/en/nav.json' with { type: 'json' };
import enSchedules from './locales/en/schedules.json' with { type: 'json' };
import enService from './locales/en/service.json' with { type: 'json' };
import enSession from './locales/en/session.json' with { type: 'json' };
import enSettings from './locales/en/settings.json' with { type: 'json' };

// common: words used all over the window
// account: the Claude account, its quota and usage, the call log and the run stats
// browser: the built-in browser: its panel, its sites and data, and its pages' own menu
// cli: ccdt, the terminal client: its commands, help, prompts and the agent and ACP modes
// connection: connecting and signing in, requests and their failures
// desktop: the desktop program outside its page: menus, tray, dialogs, and what the main process and the connection bridge say
// files: the file panel
// help: the help: its articles, pictures and pages, the prompts it offers
// nav: the window frame: sidebar, rail, title bar, notifications
// schedules: scheduled tasks: their file, editor and runs
// service: what the service says, sent as phrases (see src/phrase.ts)
// session: a session: the conversation, its runs, tools and controls
// settings: the settings pages, and the setting fields shared with ccdt
export const namespaces = [
  'common',
  'account',
  'browser',
  'cli',
  'connection',
  'desktop',
  'files',
  'help',
  'nav',
  'schedules',
  'service',
  'session',
  'settings',
] as const;
export const catalogs = {
  'zh-CN': {
    common: zhCommon,
    account: zhAccount,
    browser: zhBrowser,
    cli: zhCli,
    connection: zhConnection,
    desktop: zhDesktop,
    files: zhFiles,
    help: zhHelp,
    nav: zhNav,
    schedules: zhSchedules,
    service: zhService,
    session: zhSession,
    settings: zhSettings,
  },
  en: {
    common: enCommon,
    account: enAccount,
    browser: enBrowser,
    cli: enCli,
    connection: enConnection,
    desktop: enDesktop,
    files: enFiles,
    help: enHelp,
    nav: enNav,
    schedules: enSchedules,
    service: enService,
    session: enSession,
    settings: enSettings,
  },
} as const;
