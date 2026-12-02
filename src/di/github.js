/**
 * Reading public GitHub repositories without cloning.
 *
 * A repository's web page is rendered in the browser, so fetching it returns
 * navigation chrome rather than code. The REST API returns the same
 * information as JSON, which is both cheaper and actually readable.
 *
 * Public repositories only: no token is sent, so nothing private is reachable
 * and the request carries none of the user's credentials.
 */

const API = "https://api.github.com";
const MAX_FILE = 64 * 1024;
const MAX_ENTRIES = 300;

/** Parse the owner/repo forms a user is likely to paste. */
export function parseRepo(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const direct = text.match(/^([\w.-]+)\/([\w.-]+?)(?:\.git)?$/);
  if (direct) return { owner: direct[1], repo: direct[2] };
  let url;
  try { url = new URL(text); } catch { return null; }
  if (!/^(?:www\.)?github\.com$/i.test(url.hostname)) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  return { owner: parts[0], repo: parts[1].replace(/\.git$/, "") };
}

function describe(status) {
  if (status === 404) return "That repository was not found. It may be private, renamed or misspelled; only public repositories are readable.";
  if (status === 403) return "GitHub refused the request, usually its hourly rate limit for unauthenticated clients. Try again later, or clone the repository instead.";
  if (status === 451) return "GitHub has made that repository unavailable.";
  return `GitHub returned HTTP ${status}.`;
}

async function call(path, { signal, fetchImpl = globalThis.fetch, missing }) {
  const response = await fetchImpl(`${API}${path}`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "niral-di" },
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(response.status === 404 && missing ? missing : describe(response.status));
  }
  return response.json();
}

/**
 * Three read-only actions over a public repository: its summary, its file
 * tree, and the contents of one file.
 */
export function createGithubTool({ fetchImpl = globalThis.fetch } = {}) {
  return {
    name: "read_github",
    description: "Read a PUBLIC GitHub repository without cloning it: its description and languages, its file tree, or one file's contents. Use this when the user shares a GitHub link, because the repository's web page is rendered in the browser and contains no code. To work on the code rather than read it, clone it with run_command instead.",
    parameters: {
      type: "object", additionalProperties: false, required: ["repo", "action"],
      properties: {
        repo: { type: "string", minLength: 1, maxLength: 300, description: "A GitHub URL or owner/repo, for example https://github.com/vercel/next.js or vercel/next.js." },
        action: { type: "string", enum: ["info", "tree", "file"], description: "info for the summary and README, tree for the file list, file for one file's contents." },
        path: { type: "string", maxLength: 1024, description: "Required for action 'file': the repository-relative path." },
        ref: { type: "string", maxLength: 200, description: "Optional branch, tag or commit. Defaults to the repository's default branch." },
      },
    },
    validationIssue(args) {
      if (!args || typeof args !== "object" || Array.isArray(args)) return "fields";
      if (Object.keys(args).some(key => !["repo", "action", "path", "ref"].includes(key))) return "fields";
      if (typeof args.repo !== "string" || !parseRepo(args.repo)) return "fields";
      if (!["info", "tree", "file"].includes(args.action)) return "fields";
      if (args.action === "file" && (typeof args.path !== "string" || !args.path.trim())) return "fields";
      if (args.path !== undefined && (typeof args.path !== "string" || args.path.length > 1024)) return "fields";
      if (args.ref !== undefined && (typeof args.ref !== "string" || !/^[\w./-]{1,200}$/.test(args.ref))) return "fields";
      return null;
    },
    validate(args) { return this.validationIssue(args) === null; },
    async execute({ repo, action, path, ref }, { signal } = {}) {
      signal?.throwIfAborted();
      const target = parseRepo(repo);
      if (!target) throw new Error("DI: expected a GitHub URL or owner/repo");
      const { owner, repo: name } = target;
      const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      const options = { signal, fetchImpl };

      if (action === "info") {
        const info = await call(base, options);
        let readme = null;
        try {
          const file = await call(`${base}/readme${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`, options);
          if (file.encoding === "base64") readme = Buffer.from(file.content, "base64").toString("utf8").slice(0, 12000);
        } catch { /* a repository without a README is ordinary */ }
        return {
          repo: info.full_name, description: info.description, language: info.language,
          topics: (info.topics || []).slice(0, 12), stars: info.stargazers_count,
          defaultBranch: info.default_branch, license: info.license?.spdx_id ?? null,
          archived: info.archived === true, pushedAt: info.pushed_at,
          homepage: info.homepage || null,
          ...(readme ? { readme, readmeTruncated: readme.length >= 12000 } : {}),
        };
      }

      if (action === "tree") {
        const branch = ref || (await call(base, options)).default_branch;
        const tree = await call(`${base}/git/trees/${encodeURIComponent(branch)}?recursive=1`, options);
        const files = (tree.tree || [])
          .filter(entry => entry.type === "blob")
          .slice(0, MAX_ENTRIES)
          .map(entry => ({ path: entry.path, bytes: entry.size ?? null }));
        return {
          repo: `${owner}/${name}`, ref: branch, files,
          total: (tree.tree || []).filter(entry => entry.type === "blob").length,
          truncated: tree.truncated === true || files.length === MAX_ENTRIES,
        };
      }

      const file = await call(
        `${base}/contents/${path.split("/").map(encodeURIComponent).join("/")}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`,
        { ...options, missing: `No file at ${path} in that repository. Use action 'tree' to list what is there.` },
      );
      if (Array.isArray(file)) {
        return { repo: `${owner}/${name}`, path, directory: true, entries: file.slice(0, MAX_ENTRIES).map(entry => ({ path: entry.path, type: entry.type, bytes: entry.size ?? null })) };
      }
      if (file.encoding !== "base64" || typeof file.content !== "string") {
        return { repo: `${owner}/${name}`, path, error: "That file is not readable as text through the API. It may be binary or too large." };
      }
      const content = Buffer.from(file.content, "base64");
      if (content.includes(0)) return { repo: `${owner}/${name}`, path, error: "That file is binary." };
      const text = content.toString("utf8");
      return {
        repo: `${owner}/${name}`, path, bytes: file.size,
        content: text.slice(0, MAX_FILE), truncated: text.length > MAX_FILE,
        untrusted: true,
      };
    },
  };
}
