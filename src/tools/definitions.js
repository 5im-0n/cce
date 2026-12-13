const { describeShellForModel } = require("./shellInfo");
const { MAX_MATCHES, MAX_FILES_SCANNED } = require("./search");
const { isBackgroundJobTool } = require("./approval");

const PATH_SCOPE = "Use an absolute path (which may be outside the workspace) or a path relative to the first workspace folder. Without an open folder, use an absolute path.";

/**
 * @typedef {Object} ToolDefinition
 * @property {"function"} type
 * @property {Object} function
 * @property {string} function.name
 * @property {string} function.description
 * @property {object} function.parameters
 * @property {string} [_mcpServerId]
 * @property {string} [_mcpToolName]
 */

/**
 * Tool definitions in OpenAI function-calling format.
 * Each tool has a name, description, and JSON Schema parameters.
 *
 * @type {Array<ToolDefinition>}
 */
const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a file or a temporary command log. For regular files, returns complete numbered lines (default 500, maximum 2000). For command logs, returns a bounded page and a byte_offset to continue if more output is available.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: `File or command log to read. ${PATH_SCOPE}`,
          },
          offset: {
            type: "number",
            description: "Line number to start reading from (1-based). Defaults to 1.",
          },
          limit: {
            type: "number",
            description: "Maximum number of lines to read. Defaults to 500; capped at 2000. Temporary command logs also have a byte limit per page.",
          },
          byte_offset: {
            type: "number",
            minimum: 0,
            description: "Temporary command logs only: use the byte_offset from a previous result to continue reading, instead of offset.",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_selection",
      description:
        "Get the currently selected text in the active editor, along with the file path and line range.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_code",
      description: `Search all open workspace folders or an explicit directory for a literal pattern (case-insensitive). Returns matching file paths, line numbers, and content. Results use absolute paths when you supply a directory.

Globs are relative to the search root. Use VSCode glob syntax with '/' separators (never backslash). '*' matches within one path segment, '**' matches across directories, '{a,b}' lists alternatives, '?' matches one character. Pass comma-separated globs to combine patterns; multiple globs are treated as a {a,b} union.

include: comma-separated globs of files to search (default: all files). Remember '*' does not cross '/': '*.ts' matches only .ts files at the search root, '**/*.ts' includes subdirectories.

exclude: comma-separated globs of files to skip. If omitted, the workspace files.exclude setting applies (same as VSCode search). Nothing is excluded automatically — node_modules, .git, build output, etc. are searched unless you exclude them. Searching without an exclude scans node_modules and build output, which is slow and can exhaust the scan budget described below.

The scan stops after ${MAX_FILES_SCANNED.toLocaleString("en-US")} files; results then report 'first N of M files scanned' so you know more files remain — narrow the search with include/exclude. The search also stops once ${MAX_MATCHES} matches are collected; a result saying '${MAX_MATCHES}+ matches' means more exist but were not returned. Common patterns such as 'function', ':', or 'return' without include/exclude are expensive: always scope them.`,
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description:
              "Literal string to find (matched case-insensitively)",
          },
          path: {
            type: "string",
            description: `Optional search directory. Omit to search all open workspace folders. ${PATH_SCOPE}`,
          },
          include: {
            type: "string",
            description:
              "Comma-separated VSCode globs of files to search (default: all files). Use '**/*.ts' to recurse; '*.ts' matches root-level only.",
          },
          exclude: {
            type: "string",
            description:
              "Comma-separated VSCode globs of files to skip (e.g. '**/node_modules/**,**/.git/**'). Omit to use the files.exclude setting.",
          },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description:
        "List the immediate files and directories in a directory. Returns entry names.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: `Directory to list. Defaults to the first workspace folder. ${PATH_SCOPE}`,
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_diagnostics",
      description:
        "Get VSCode diagnostic messages (errors, warnings, hints) for a file or all files with diagnostics.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: `Optional file to check. Omit to return diagnostics for all files. ${PATH_SCOPE}`,
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description:
        "Execute a shell command in a specified directory or the first workspace folder. By default, wait for the command and return stdout and stderr. " +
        "If background is true, return a job ID immediately and report status and the temporary log path when the job ends. " +
        "Keep working on anything that does not need the result. End your reply rather than polling; automatic follow-ups report status only and cannot use tools. " +
        "When output is shortened, use read_file on the reported temporary log path for the complete captured stdout and stderr. " +
        "Background jobs belong to the current chat session. Use with caution.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "The shell command to execute",
          },
          cwd: {
            type: "string",
            description: `Working directory. Defaults to the first workspace folder, if open. ${PATH_SCOPE}`,
          },
          background: {
            type: "boolean",
            default: false,
            description: "Start a background job instead of waiting for the command. Defaults to false.",
          },
          timeout: {
            type: "number",
            minimum: 0,
            default: 120,
            description: "Timeout in seconds for either mode. Defaults to 120 seconds. Set to 0 to disable the timeout.",
          },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "background_job_status",
      description: "Check the status of background commands in the current chat session.",
      parameters: {
        type: "object",
        properties: {
          job_id: {
            type: "string",
            description: "Job ID returned by run_command. Omit to list background jobs in this session.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "stop_background_job",
      description: "Stop a running background command in the current chat session.",
      parameters: {
        type: "object",
        properties: {
          job_id: {
            type: "string",
            description: "Job ID returned by run_command.",
          },
        },
        required: ["job_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "agent",
      description:
        "IMPORTANT: Sub-agents start with zero context from this chat. They cannot see the user's messages, your replies, attachments, tool calls or results, or other agents' findings. " +
        "Each agent receives only its own task string from you. Write a standalone brief for each agent: include the goal, relevant files and findings, user constraints, and what to return. " +
        "Do not use references like 'as discussed above' or 'the other file'. If a task depends on another agent's findings, wait for them and include the relevant details in the next task. " +
        "Spawn parallel sub-agents for independent tasks (e.g., searching multiple files or researching multiple topics). " +
        "Each sub-agent opens in a CCE tab inside the parent chat, runs independently, and returns its final result here; this call waits for the agents it starts. " +
        "Sub-agents have the same tools as a normal chat, run as many tool rounds as they need until they answer or reach the context budget, and each asks for its own tool approvals in its own tab. " +
        "The user can stop any of them; a stopped, failed or never-started agent says so in the result, along with whatever it produced. " +
        "The current available simultaneous-agent capacity is supplied below; do not submit more tasks than that.",
      parameters: {
        type: "object",
        properties: {
          tasks: {
            type: "array",
            items: { type: "string" },
            description: "One task prompt per sub-agent.",
          },
        },
        required: ["tasks"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Create a new file or completely overwrite an existing file with new content. " +
        "Use this to create brand-new files or to rewrite an entire file from scratch. " +
        "For targeted edits within an existing file, use edit_file instead.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: `File to write. Parent directories are created automatically if needed. ${PATH_SCOPE}`,
          },
          content: {
            type: "string",
            description: "The complete file content to write. Replaces the entire file if it already exists.",
          },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Make a targeted edit to an existing file by finding an exact text match and replacing it. " +
        "Copy-paste the exact lines from the file (as returned by read_file) into oldText. " +
        "oldText must match exactly and be unique in the file—include enough surrounding context to make it unique. " +
        "To insert new content, match adjacent existing lines and include the new content in newText. " +
        "To delete content, use an empty string for newText.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: `File to edit. ${PATH_SCOPE}`,
          },
          oldText: {
            type: "string",
            description: "The exact text to find in the file. Must match exactly (including whitespace). Must be unique in the file. Include enough surrounding lines so the match is unambiguous.",
          },
          newText: {
            type: "string",
            description: "The text to replace oldText with. Use an empty string to delete the matched text.",
          },
        },
        required: ["path", "oldText", "newText"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_files",
      description:
        "Delete a file or directory (recursively). Use with caution.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: `File or directory to delete. ${PATH_SCOPE}`,
          },
          recursive: {
            type: "boolean",
            description: "Required when deleting a non-empty directory. Set to true to confirm recursive deletion.",
          },
        },
        required: ["path"],
      },
    },
  },
];

/**
 * Return the subset of tool definitions that are enabled.
 * @param {Record<string, boolean>} enabledTools
 * @param {{ available: number, maximum: number }} [agentCapacity]
 * @returns {Array<ToolDefinition>}
 */
function getEnabledDefinitions(enabledTools, agentCapacity) {
  return TOOL_DEFINITIONS.filter((t) => {
    const name = t.function.name;
    // Agent tool is off by default (experimental) — requires explicit opt-in
    if (name === "agent") return enabledTools[name] === true;
    // Job controls are enabled by the same toggle as the shell command tool.
    if (isBackgroundJobTool(name)) return enabledTools.run_command !== false;
    return enabledTools[name] !== false;
  }).map((t) => {
    if (t.function.name === "agent") return attachAgentCapacity(t, agentCapacity);
    // run_command gets shell guidance so the model writes syntax the actual
    // exec shell (cmd.exe on Windows, /bin/sh on POSIX) will accept.
    if (t.function.name === "run_command") return attachShellGuidance(t);
    return t;
  });
}

/**
 * Append live concurrent-agent capacity to the agent tool description.
 * @param {ToolDefinition} tool
 * @param {{ available: number, maximum: number }} [capacity]
 * @returns {ToolDefinition}
 */
function attachAgentCapacity(tool, capacity) {
  if (!capacity || typeof capacity.available !== "number" || typeof capacity.maximum !== "number") return tool;
  const maximum = Math.max(0, Math.floor(capacity.maximum));
  const available = Math.max(0, Math.min(maximum, Math.floor(capacity.available)));
  const params = /** @type {{ type: string, properties: Record<string, object>, required?: string[] }} */ (tool.function.parameters);
  const currentCapacity = available + " of " + maximum + " additional agent" + (available === 1 ? "" : "s") + " can be spawned simultaneously.";
  return {
    ...tool,
    function: {
      ...tool.function,
      description: tool.function.description + " Current capacity: " + currentCapacity,
      parameters: {
        ...params,
        properties: {
          ...params.properties,
          tasks: {
            ...params.properties.tasks,
            maxItems: available,
          },
        },
      },
    },
  };
}

/**
 * Append shell syntax guidance to the run_command definition.
 * child_process.exec does not use the user's terminal shell, so the model
 * must be told which shell actually executes the command.
 *
 * @param {ToolDefinition} tool - The run_command tool definition
 * @returns {ToolDefinition} A copy of the tool with guidance added
 */
function attachShellGuidance(tool) {
  const params = /** @type {{ type: string, properties: Record<string, object>, required?: string[] }} */ (tool.function.parameters);
  return {
    ...tool,
    function: {
      ...tool.function,
      description: `${tool.function.description}\n\n${describeShellForModel()}`,
      parameters: {
        ...params,
        properties: {
          ...params.properties,
          command: {
            ...params.properties.command,
            description:
              "The shell command to execute. Must use the syntax of the shell " +
              "described in this tool's description (child_process.exec does not " +
              "use your terminal shell).",
          },
        },
      },
    },
  };
}

module.exports = { getEnabledDefinitions };
