// What the `sql` command may read of the service's database. A table is out of reach unless it is named here: one
// added later stays so until someone looked at what is written to it. test/sql.test.ts holds every table of the
// database against these two lists.

// Each table open, with what a reader has to know that its columns do not say.
export const OPEN_TABLES: Record<string, string> = {
  sessions:
    'Every session of every project. metadata: JSON with title, projectPath, device (the computer: id, name, platform), model, permissionMode, createdAt, updatedAt, archivedAt, activeRun.',
  events:
    "What happened in each session, in order. data: JSON with createdAt (ISO 8601) and payload, whose type says what it is: message.user (text), text.delta (Claude's words, the whole stretch), thinking.delta, tool.requested (toolId, name, input), tool.result (toolId, status, output), run.status, run.error, turn.stats, native.compact and others.",
  subagents:
    "The subagents of each session. data: JSON with description, agentType, status and toolUseId, the call in events that started it. Their own messages are in Claude Code's records, not here.",
  queues:
    'The messages waiting to be sent in a session. data: JSON with paused and items (text). A session without any has no row.',
  usage_waits:
    'The sessions that go on by themselves once the plan quota resets. resets_at: Unix milliseconds.',
  api_requests:
    "Every model request, for 35 days: tokens, cost_usd (at API prices, no bill), duration_ms and ttft_ms (to the first token). at: Unix milliseconds. source: sdk for the main conversation, agent:… for a subagent's.",
  usage_windows:
    'The current period of each quota window (five_hour, seven_day…), utilization in percent. Times: Unix milliseconds.',
  usage_falls:
    'Falls of a quota window without a new reset time; held = 1 is taken for an early reset. Times: Unix milliseconds.',
  quota_readings:
    'Each reading of the quota as it came, for 35 days. source: reply, terminal or query. windows: a JSON array of name, utilization (percent), resetsAt (ISO 8601); or error, why a query brought none. at: Unix milliseconds.',
  projects:
    "The folders the user keeps as projects, of all computers. path_key is the path as it is compared (lowercase on Windows). device: JSON of the computer. name: the user's, if any.",
  project_memory:
    'The Git remote of a project (host/path, without any credentials) and the group whose memory it shares, if any.',
  native_roots:
    "The directory on this server, under the data directory's native/, that Claude Code works in for each folder of a computer.",
  device_names:
    "The user's computers: hostname (its own name), alias (the user's name for it) and host (the name ssh reaches it by).",
  device_shells: 'The shells of each computer (a JSON array) and the one the user prefers.',
  device_mcp_keys: "The prefix of each computer's MCP servers in Claude Code. A name, no secret.",
  migrations: 'The one-time changes made to this database.',
  history_meta: 'The name under which clients keep the history they have read.',
};

// Each table that stays closed, and why.
export const CLOSED_TABLES: Record<string, string> = {
  web_settings:
    'Holds the secret of the two-step verification of browser sign-ins, and the path of the web entry.',
  web_sessions:
    'Holds the hashes of the secrets browsers are signed in with, and of the service token.',
};
