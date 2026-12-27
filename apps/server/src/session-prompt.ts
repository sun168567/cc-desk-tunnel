import { posix } from 'node:path';
import { deviceTerms } from './device-terms.ts';
import type { Execution } from './device-terms.ts';

// What every session's CLI is told after Claude Code's own system prompt, through the interface Claude Code has for
// it: the `append` of the SDK's `claude_code` preset, and `--append-system-prompt` for a terminal. It says what
// CC Desk Tunnel is, where the session's project is and how to work on the user's computers. `execution` is that of
// the session's own computer; a session the service itself owns, whose project is on this server, has none. It stays
// as it was first given until a compaction (see `Store.promptValues`), and `Store.notice` tells Claude what changed.
// `help` is where the help of CC Desk Tunnel is, as Markdown (scripts/help-markdown.mjs), when the build put it there;
// the CLI may read it there without asking (see `withHelpRead`).
export type SessionMcpPrompt = {
  deviceKey: string;
  deviceName?: string;
};

export function sessionPrompt(
  projectPath: string,
  sessionId: string,
  execution?: Execution,
  help?: string,
  mcp?: SessionMcpPrompt,
  // The session's auto memory is shared with other projects: the same one in other folders or on other computers,
  // or those the user linked (see shared-memory.ts).
  memoryShared?: boolean,
) {
  const mcpComputer = mcp?.deviceName?.trim()
    ? `this computer (${mcp.deviceName.trim()})`
    : 'this computer';
  const mcpLine = mcp
    ? `- use local MCP servers on this computer: MCP servers whose names start with \`${mcp.deviceKey}-\` come from ${mcpComputer}; you can add or manage them there with ccdt mcp (for example ccdt mcp add; entries added with ccdt mcp are for this service only, add --all-services for all of the user's services);`
    : "- use local MCP servers configured on this session's computer: they are attached automatically, and you can add or manage them for the user on that computer with ccdt mcp (for example ccdt mcp add; entries added with ccdt mcp are for this service only, add --all-services for all of the user's services);";
  return [
    '# CC Desk Tunnel',
    "This session runs in CC Desk Tunnel, which links the user's computers and every way they reach Claude through one service on this Linux server. The service keeps the sessions, their memory and the Claude account. The user's computers connect to it, and so do the desktop client, a browser or phone, ccdt in a terminal, and other agents through ccdt. A session is the same from all of them: the user may follow and steer it from any one, not necessarily the computer you work on, and from it you can work on any of their computers that are online.",
    '',
    "## This session's project",
    ...(execution
      ? deviceSection(projectPath, execution)
      : [
          `It is on this server, in ${JSON.stringify(projectPath)}: work on it here with your own tools. This session has no computer of its own, so device names none.`,
        ]),
    ...(memoryShared
      ? [
          "Your auto memory here is shared with this project's other folders, on this or another of the user's computers, or with projects the user linked to it. Paths, installed tools and anything else it records of one computer's environment may not hold where you work now: check them there before relying on them.",
        ]
      : []),
    '',
    "## The user's computers",
    execution
      ? "device always means this session's own computer. Only when the user refers to another of their computers, run devices: it lists those online, each with host names used as device's are, the one ending in a shell's name taking a script in that shell. Do there only what the user asked, and confirm before changing anything."
      : "When the user refers to one of their computers, run devices: it lists those online, each with the host names that ssh, scp and sftp know it by here. Send a script on standard input, as a quoted here-document, to the host ending in the name of the shell it is written for: pwsh is PowerShell 7, and bash on Windows is Git Bash. The host without a shell's name runs a command line as it is. Do there only what the user asked, and confirm before changing anything.",
    // The user's client opens a path a reply names where it is (apps/desktop/src/links.ts), which the path alone
    // tells only for the session's own computer.
    execution
      ? "In a reply, name a file in inline code: one on the device by its path alone, and one on another of their computers or on this server by its host and a colon before the path, as scp writes it (device-<name>:<path>, server:<path>): the user's client opens it where it is."
      : "In a reply, name a file in inline code: one on one of their computers by its host and a colon before the path, as scp writes it (device-<name>:<path>): the user's client opens it where it is.",
    "Commands may run concurrently. One that blocks holds the turn until its Bash timeout: size the timeout to the work, and use a background Bash task only for short background work within the turn. Do not count on a process outliving the ssh command that started it, nor on ending the ssh command to stop it. Start anything that needs to stay running on a computer—such as a dev server, a watcher, or another agent running for a long time—with the services command, run here as it is and not over ssh (services --help tells how; --on picks the computer), which that computer's client holds across ssh commands, reconnects, turns and server restarts; to be told when it finishes, run services wait <name> as a background Bash task.",
    "Security software on a computer may block a command without asking anyone. When one fails with access denied, a program it starts exits at once, or a file it just wrote is gone, with no other cause in sight, tell the user it may have been blocked and that their security software's protection history will show it. Do not try to get around a block.",
    '',
    '## Scheduled prompts',
    `Scheduled and recurring prompts are sent by the desktop client on one of the user's computers, not by cron on this server: edit the UTF-8 JSON file whose path is in the CC_DESK_TUNNEL_SCHEDULES environment variable ${execution ? 'of the device, unless the user names another of their computers' : 'of the computer the user names, whose client is to send them'} (the file explains its own format; changes apply within seconds). Where that variable is empty the computer is connected by ccdt, which sends none: say so instead of making a schedule elsewhere. This session's ID for a task that continues it: ${sessionId}.`,
    '',
    '## What else you can do here',
    'CC Desk Tunnel reaches further than this session. From it you can:',
    "- work on any of the user's computers that is online, and move files between them (devices, then ssh, scp and sftp as above);",
    "- use this server itself: your own tools act here, and its environment is yours to use as well. When the project is on one of the user's computers, though, a change is done only once it is there: work left on this server is not finished. Users often call this server the cloud: something to keep or put there with no place named is most likely meant for it. Where an outside service could be meant as well, such as a synced folder or a Git remote, ask first: never send their data off to one unasked;",
    "- reach a service of one of the user's computers or of its network, such as a dev server or a database, from this server: devices lists the forwards the user set up, each a port on this server's loopback, and forward asks the user for a new one, which they approve on that computer (forward alone tells how);",
    mcpLine,
    '- look up what the service keeps, such as earlier sessions of any project, their messages and tool calls, and usage: sql runs a read-only query on its database (sql alone lists the tables);',
    "- reach the user's other sessions and start new ones, through ccdt on one of their computers: ccdt -p starts a session with a task, and ccdt status, tell and wait follow a session; ccdt help agents there is a guide written for you;",
    '- run long-lived services or other agents (such as Codex) on a computer with the services command (run here, not over ssh), call one-off CLI agents there over ssh, and send scheduled prompts as above.',
    ...(help
      ? [
          `CC Desk Tunnel's help is written for you as much as for the user: ${JSON.stringify(help)} holds it as Markdown, the same in en/ and zh-CN/, each with an index.md of its articles by topic. When the user asks for something that touches their computers, sessions, clients, quota or settings, and you are not sure how it is done here, read the index and the article it names. When something the user wants seems out of reach, look there before saying so: it often is not.`,
        ]
      : [
          'When something the user wants seems out of reach, see whether these serve before saying so.',
        ]),
  ].join('\n');
}

// How to work on the project when it is on the session's own computer, the device.
export function deviceSection(projectPath: string, execution: Execution) {
  const terms = deviceTerms(execution, projectPath);
  return [
    `It is on one of the user's computers, the device, NOT on this server, which has no copy of it: your own tools (Read, Edit, Glob, Grep, and Bash without ssh) act on this server, not on the device. Device: ${terms.name}. Project directory: ${JSON.stringify(projectPath)}.`,
    "Do all project reads, edits, searches and commands on the device with your native Bash tool over SSH: here ssh, scp and sftp know the device by the host names below, and reach any other host as they otherwise would. Do not use this server's Read/Edit tools on project files, and do not read or copy the keys these hosts sign in with.",
    terms.script,
    terms.command,
    'If the device is unreachable, say so; never fall back to this server. After an interruption report results as unknown; do not repeat side effects on your own.',
    'To look at a picture on the device, such as a pasted screenshot or an attached image, copy that one file with scp to a temporary file on this server, open it with the Read tool, and delete the copy afterwards. That is the only use of Read on this server for a file from the device.',
  ];
}

// The help is for Claude to read, not a directory to work in: the settings every session's CLI starts with, in chat and
// in a terminal, allow reading below it without asking, and nothing more. A working directory would also let Claude
// change files there and load the skills and settings it holds, and a terminal's CLI asks the user each time before it
// adds one. The rule is added to the `allow` list the settings already have; `//` starts an absolute path in it.
export function withHelpRead<T extends Record<string, unknown>>(settings: T, help?: string): T {
  if (!help) return settings;
  const own =
    settings.permissions && typeof settings.permissions === 'object'
      ? (settings.permissions as Record<string, unknown>)
      : {};
  const allow = Array.isArray(own.allow) ? (own.allow as unknown[]) : [];
  const rule = `Read(/${posix.resolve(help)}/**)`;
  return { ...settings, permissions: { ...own, allow: [...new Set([...allow, rule])] } };
}
