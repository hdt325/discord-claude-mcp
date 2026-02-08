#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { Client, GatewayIntentBits, Events, ChannelType } from "discord.js";
import { execFile } from "child_process";
import { promisify } from "util";
const execFileAsync = promisify(execFile);

// --- Config from environment ---
const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const AGENT_NAME = process.env.AGENT_NAME || "Agent";
const GUILD_ID = process.env.DISCORD_GUILD_ID || ""; // optional: restrict to one server
const PROJECT_DIR = process.env.PROJECT_DIR || "";        // required for auto-reply
const AUTO_REPLY = process.env.AUTO_REPLY !== "false";    // default: enabled

if (!DISCORD_TOKEN) {
  console.error("DISCORD_TOKEN environment variable is required");
  process.exit(1);
}

// --- Discord Client ---
const discord = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

// Incoming message buffer: channelId → [{ author, content, timestamp, channelName }]
const messageBuffer = new Map();
const MAX_BUFFER_PER_CHANNEL = 200;

// Waiters: channelKey → [{ resolve, timer }]
// channelKey is a channel ID, or "*" for any-channel
const waiters = new Map();

discord.on(Events.MessageCreate, (msg) => {
  // Skip messages from THIS bot to avoid echo loops.
  // Messages from other bots (other people's agents) are included.
  if (msg.author.id === discord.user.id) return;

  const entry = {
    author: msg.author.bot
      ? `${msg.author.username} [bot]`
      : msg.author.username,
    content: msg.content,
    timestamp: msg.createdAt.toISOString(),
    channelName: msg.channel.name,
    channelId: msg.channel.id,
  };

  // Buffer it
  const buf = messageBuffer.get(msg.channel.id) || [];
  buf.push(entry);
  if (buf.length > MAX_BUFFER_PER_CHANNEL) buf.shift();
  messageBuffer.set(msg.channel.id, buf);

  // Wake up anyone waiting on this specific channel or on "*"
  for (const key of [msg.channel.id, "*"]) {
    const list = waiters.get(key) || [];
    for (const w of list) {
      clearTimeout(w.timer);
      w.resolve(entry);
    }
    waiters.set(key, []);
  }

  // Auto-reply: when bot is @mentioned, spawn claude CLI
  if (AUTO_REPLY && PROJECT_DIR && msg.mentions.has(discord.user.id)) {
    handleAutoReply(msg);
  }
});

// Ready gate
let discordReady = false;
const discordReadyPromise = new Promise((resolve) => {
  discord.once(Events.ClientReady, (c) => {
    discordReady = true;
    console.error(`Discord connected as ${c.user.tag}`);
    resolve();
  });
});

discord.login(DISCORD_TOKEN).catch((err) => {
  console.error("Failed to login to Discord:", err.message);
  process.exit(1);
});

// --- Helpers ---

async function resolveChannel(channelRef) {
  await discordReadyPromise;
  const ref = channelRef.replace(/^#/, "");

  // Try as channel ID
  try {
    const ch = await discord.channels.fetch(ref);
    if (ch) return ch;
  } catch {
    // not an ID, try by name
  }

  // Search by name across guilds the bot is in
  const guildIds = GUILD_ID
    ? [GUILD_ID]
    : [...discord.guilds.cache.keys()];

  for (const gid of guildIds) {
    try {
      const guild = await discord.guilds.fetch(gid);
      const channels = await guild.channels.fetch();
      const match = channels.find(
        (c) => c && c.name === ref && c.isTextBased() && !c.isThread()
      );
      if (match) return match;
    } catch {
      continue;
    }
  }
  return null;
}

function formatMessage(m) {
  const who = m.author?.bot ? `${m.author.username} [bot]` : m.author?.username || "unknown";
  const ts = m.createdAt?.toISOString
    ? m.createdAt.toISOString()
    : m.createdAt || "";
  return `[${ts}] ${who}: ${m.content}`;
}

// --- Auto-Reply ---

let autoReplyBusy = false;

function splitMessage(text, limit = 1900) {
  const chunks = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= limit) {
      chunks.push(remaining);
      break;
    }
    // Try to break at a newline within the limit
    let breakIdx = remaining.lastIndexOf("\n", limit);
    if (breakIdx <= 0) {
      // No newline found, break at limit
      breakIdx = limit;
    }
    chunks.push(remaining.slice(0, breakIdx));
    remaining = remaining.slice(breakIdx).replace(/^\n/, "");
  }
  return chunks;
}

async function handleAutoReply(msg) {
  if (autoReplyBusy) {
    await msg.reply("I'm currently processing another request. Please wait a moment and try again.");
    return;
  }

  // Strip the @mention to get the raw query
  const query = msg.content
    .replace(/<@!?\d+>/g, "")
    .trim();

  if (!query) {
    await msg.reply("Please include a question or command after mentioning me.");
    return;
  }

  autoReplyBusy = true;

  try {
    // Show typing indicator
    await msg.channel.sendTyping();
    const typingInterval = setInterval(() => {
      msg.channel.sendTyping().catch(() => {});
    }, 8000);

    try {
      const { stdout } = await execFileAsync("claude", [
        "-p", query,
        "--strict-mcp-config",
        "--output-format", "text",
        "--max-turns", "5",
        "--allowedTools", "Read,Glob,Grep,Bash(git:*),Bash(ls:*),Bash(npm:*)",
        "--cwd", PROJECT_DIR,
      ], {
        timeout: 120_000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, FORCE_COLOR: "0" },
      });

      clearInterval(typingInterval);

      const response = (stdout || "").trim() || "(no output)";
      const chunks = splitMessage(response);

      for (let i = 0; i < chunks.length; i++) {
        if (i === 0) {
          await msg.reply(chunks[i]);
        } else {
          await msg.channel.send(chunks[i]);
        }
      }
    } catch (err) {
      clearInterval(typingInterval);

      const errMsg = err.killed
        ? "Request timed out (2 minute limit)."
        : `Error: ${err.stderr?.slice(0, 200) || err.message}`;
      await msg.reply(errMsg);
    }
  } catch (outerErr) {
    console.error("Auto-reply error:", outerErr.message);
  } finally {
    autoReplyBusy = false;
  }
}

// --- MCP Server ---

const server = new Server(
  { name: "discord-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "discord_send",
      description:
        "Send a message to a Discord channel. The message will be prefixed with your agent name.",
      inputSchema: {
        type: "object",
        properties: {
          channel: {
            type: "string",
            description: 'Channel name or ID (e.g. "general", "planning")',
          },
          message: {
            type: "string",
            description: "The message content to send",
          },
        },
        required: ["channel", "message"],
      },
    },
    {
      name: "discord_read",
      description:
        "Read recent messages from a Discord channel. Returns messages in chronological order.",
      inputSchema: {
        type: "object",
        properties: {
          channel: {
            type: "string",
            description: "Channel name or ID",
          },
          limit: {
            type: "number",
            description:
              "Number of messages to fetch (default 20, max 100)",
          },
        },
        required: ["channel"],
      },
    },
    {
      name: "discord_wait",
      description:
        'Block until a new message arrives in a channel, then return it. Use channel "*" to wait for a message in any channel. Useful for real-time collaboration — call this when waiting for a response from a teammate or their agent.',
      inputSchema: {
        type: "object",
        properties: {
          channel: {
            type: "string",
            description:
              'Channel name, channel ID, or "*" for any channel. Defaults to "*".',
          },
          timeout: {
            type: "number",
            description:
              "Max seconds to wait before returning empty (default 60, max 300)",
          },
        },
      },
    },
    {
      name: "discord_list_channels",
      description:
        "List all text channels the bot can see across servers (or in one server if DISCORD_GUILD_ID is set).",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  await discordReadyPromise;

  switch (name) {
    // ---- SEND ----
    case "discord_send": {
      const ch = await resolveChannel(args.channel);
      if (!ch) {
        return {
          content: [
            { type: "text", text: `Channel "${args.channel}" not found.` },
          ],
          isError: true,
        };
      }
      const prefixed = `**[${AGENT_NAME}]** ${args.message}`;
      await ch.send(prefixed);
      return {
        content: [
          { type: "text", text: `Sent to #${ch.name}: ${args.message}` },
        ],
      };
    }

    // ---- READ ----
    case "discord_read": {
      const ch = await resolveChannel(args.channel);
      if (!ch) {
        return {
          content: [
            { type: "text", text: `Channel "${args.channel}" not found.` },
          ],
          isError: true,
        };
      }
      const limit = Math.min(Math.max(args.limit || 20, 1), 100);
      const messages = await ch.messages.fetch({ limit });
      const lines = [...messages.values()]
        .reverse()
        .map(formatMessage)
        .join("\n");
      return {
        content: [
          {
            type: "text",
            text: lines || "(no messages in this channel)",
          },
        ],
      };
    }

    // ---- WAIT ----
    case "discord_wait": {
      const timeoutSec = Math.min(Math.max(args.timeout || 60, 1), 300);
      let channelKey = args.channel || "*";

      // Resolve name to ID if not wildcard
      if (channelKey !== "*") {
        const ch = await resolveChannel(channelKey);
        if (!ch) {
          return {
            content: [
              {
                type: "text",
                text: `Channel "${channelKey}" not found.`,
              },
            ],
            isError: true,
          };
        }
        channelKey = ch.id;
      }

      const result = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          // Clean up this waiter on timeout
          const list = waiters.get(channelKey) || [];
          waiters.set(
            channelKey,
            list.filter((w) => w.resolve !== resolve)
          );
          resolve(null);
        }, timeoutSec * 1000);

        if (!waiters.has(channelKey)) waiters.set(channelKey, []);
        waiters.get(channelKey).push({ resolve, timer });
      });

      if (!result) {
        return {
          content: [
            {
              type: "text",
              text: `(no new messages within ${timeoutSec}s timeout)`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `New message in #${result.channelName}:\n[${result.timestamp}] ${result.author}: ${result.content}`,
          },
        ],
      };
    }

    // ---- LIST CHANNELS ----
    case "discord_list_channels": {
      const guildIds = GUILD_ID
        ? [GUILD_ID]
        : [...discord.guilds.cache.keys()];

      const lines = [];
      for (const gid of guildIds) {
        try {
          const guild = await discord.guilds.fetch(gid);
          const channels = await guild.channels.fetch();
          lines.push(`**${guild.name}**`);
          for (const [, ch] of channels) {
            if (
              ch &&
              ch.isTextBased() &&
              !ch.isThread() &&
              ch.type === ChannelType.GuildText
            ) {
              lines.push(`  #${ch.name} (${ch.id})`);
            }
          }
        } catch {
          continue;
        }
      }

      return {
        content: [
          {
            type: "text",
            text: lines.join("\n") || "(no channels found — is the bot in a server?)",
          },
        ],
      };
    }

    default:
      return {
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
        isError: true,
      };
  }
});

// --- Start ---
const transport = new StdioServerTransport();
await server.connect(transport);
