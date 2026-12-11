import { createWorkspaceTools } from "./workspace.js";
import { createProjectTools, createDelegateTool } from "./project-tools.js";
import { createShellTool, createServerTools } from "./shell.js";
import { createWebTools } from "./web.js";
import { createGithubTool } from "./github.js";
import { createHttpTool, createDatabaseTool } from "./api-tools.js";

/**
 * Every DI tool for one project directory.
 *
 * `readOnly` withholds anything that changes the project; `shell` and `web`
 * can be turned off by a host that does not want them. Pass `delegate` a
 * provider and runAgent to enable the research sub-agent.
 */
export function createTools({ root, home, cliPath, readOnly = false, shell = true, web = true, delegate = null }) {
  const workspace = createWorkspaceTools({ root, home, readOnly });
  const project = createProjectTools({ root, cliPath, readOnly });
  const online = web ? [...createWebTools(), createGithubTool(), createHttpTool()] : [];
  const command = shell && !readOnly ? [createShellTool({ cwd: root }), ...createServerTools({ cwd: root })] : [];
  const tools = [...workspace, ...project, ...online, createDatabaseTool({ root }), ...command];
  if (!delegate) return tools;
  const readTools = tools.filter(tool => !["write_file", "patch_file", "delete_file", "move_file", "run_tests", "run_command"].includes(tool.name));
  return [...tools, createDelegateTool({ ...delegate, readTools })];
}
