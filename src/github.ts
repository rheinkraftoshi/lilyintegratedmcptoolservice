// GitHub tools for the hub. One personal access token per account/org, stored as a Worker secret:
//   GITHUB_PAT_<OWNER>   e.g. GITHUB_PAT_RHEINKRAFTOSHI, GITHUB_PAT_SEIZETHEWIND (owner upper-cased, non-alphanumerics -> _)
//   GITHUB_PAT           optional fallback for any owner
// Deliberately NOT included: deleting repositories, reading or listing secrets.
type Env = Record<string, any>;
type Tool = { name: string; description: string; inputSchema: unknown };

const API = "https://api.github.com";
const NAME_RE = /^[A-Za-z0-9_.-]+$/;
// "." and ".." would collapse inside a URL path and reach a different API endpoint
const okName = (s: string) => NAME_RE.test(s) && s !== "." && s !== "..";

export function patFor(env: Env, owner: string): string | null {
  const key = "GITHUB_PAT_" + owner.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  return env[key] || env.GITHUB_PAT || null;
}
export const githubConfigured = (env: Env) => Object.keys(env).some((k) => k === "GITHUB_PAT" || k.startsWith("GITHUB_PAT_"));

async function gh(env: Env, owner: string, method: string, path: string, body?: unknown, raw = false): Promise<any> {
  const pat = patFor(env, owner);
  if (!pat) throw new Error(`No GitHub token for owner "${owner}". Set the secret GITHUB_PAT_${owner.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`);
  const res = await fetch(API + path, {
    method,
    headers: {
      authorization: `Bearer ${pat}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "lily-mcp-hub",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  if (raw) return res;
  const t = await res.text();
  let data: any;
  try {
    data = t ? JSON.parse(t) : null;
  } catch {
    data = t;
  }
  if (!res.ok) {
    const extra = data?.errors ? " " + JSON.stringify(data.errors).slice(0, 200) : "";
    throw new Error(`GitHub ${res.status} ${method} ${path}: ${data?.message ?? String(t).slice(0, 200)}${extra}`);
  }
  return data;
}

const toB64 = (s: string) => {
  let bin = "";
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b);
  return btoa(bin);
};
const fromB64 = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\n/g, "")), (c) => c.charCodeAt(0)));
const seg = (s: string) => s.split("/").map(encodeURIComponent).join("/");

function str(a: Record<string, any>, k: string, required = true): string {
  const v = a[k];
  if (v === undefined || v === null || v === "") {
    if (required) throw new Error(`"${k}" is required`);
    return "";
  }
  if (typeof v !== "string") throw new Error(`"${k}" must be a string`);
  return v;
}
function repoArgs(a: Record<string, any>) {
  const owner = str(a, "owner");
  const repo = str(a, "repo");
  if (!okName(owner) || !okName(repo)) throw new Error("owner/repo may only contain letters, digits, . _ -");
  return { owner, repo, base: `/repos/${owner}/${repo}` };
}
function cleanPath(p: string): string {
  if (p.startsWith("/") || p.split("/").some((s) => s === ".." || s === "")) throw new Error(`Bad path "${p}"`);
  return p;
}

const S = (description: string) => ({ type: "string", description });
const repoProps = { owner: S("Account or org that owns the repo"), repo: S("Repository name") };

export const githubTools: Tool[] = [
  {
    name: "github_create_repo",
    description: "Create a repository under the account/org `owner` (private by default, with an initial README).",
    inputSchema: {
      type: "object",
      properties: { owner: S("Account or org"), name: S("New repository name"), description: S("Optional"), private: { type: "boolean" }, auto_init: { type: "boolean" } },
      required: ["owner", "name"],
    },
  },
  {
    name: "github_get_file",
    description: "Read a file (returns text and sha) or list a directory.",
    inputSchema: { type: "object", properties: { ...repoProps, path: S("File or directory path, empty for root"), ref: S("Branch, tag or sha") }, required: ["owner", "repo"] },
  },
  {
    name: "github_write_file",
    description: "Create or update one file with a commit on `branch`. Looks up the current sha automatically when updating.",
    inputSchema: {
      type: "object",
      properties: { ...repoProps, path: S("File path"), content: S("Full new file text"), message: S("Commit message"), branch: S("Branch to commit to") },
      required: ["owner", "repo", "path", "content", "message", "branch"],
    },
  },
  {
    name: "github_push_files",
    description: "Commit several text files in ONE commit on `branch` (created from the default branch if it doesn't exist).",
    inputSchema: {
      type: "object",
      properties: {
        ...repoProps,
        branch: S("Branch to commit to"),
        message: S("Commit message"),
        files: { type: "array", items: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
      },
      required: ["owner", "repo", "branch", "message", "files"],
    },
  },
  {
    name: "github_create_branch",
    description: "Create a branch from `from` (default: the repo's default branch).",
    inputSchema: { type: "object", properties: { ...repoProps, branch: S("New branch name"), from: S("Source branch") }, required: ["owner", "repo", "branch"] },
  },
  {
    name: "github_create_pr",
    description: "Open a pull request.",
    inputSchema: {
      type: "object",
      properties: { ...repoProps, title: S("Title"), head: S("Branch with the changes"), base: S("Target branch (default: default branch)"), body: S("Description"), draft: { type: "boolean" } },
      required: ["owner", "repo", "title", "head"],
    },
  },
  {
    name: "github_get_pr",
    description: "Pull request state, mergeability and head sha.",
    inputSchema: { type: "object", properties: { ...repoProps, number: { type: "integer" } }, required: ["owner", "repo", "number"] },
  },
  {
    name: "github_merge_pr",
    description: "Merge a pull request. Irreversible and changes the target branch: only call when the user has asked for this exact merge. Requires confirm=true.",
    inputSchema: {
      type: "object",
      properties: { ...repoProps, number: { type: "integer" }, method: { type: "string", enum: ["merge", "squash", "rebase"] }, commit_title: S("Optional"), confirm: { type: "boolean", description: "Must be true" } },
      required: ["owner", "repo", "number", "confirm"],
    },
  },
  {
    name: "github_list_runs",
    description: "List recent GitHub Actions workflow runs (CI).",
    inputSchema: { type: "object", properties: { ...repoProps, branch: S("Filter by branch"), status: S("e.g. completed, in_progress, failure"), per_page: { type: "integer" } }, required: ["owner", "repo"] },
  },
  {
    name: "github_get_run",
    description: "One workflow run with its jobs and the failed steps.",
    inputSchema: { type: "object", properties: { ...repoProps, run_id: { type: "integer" } }, required: ["owner", "repo", "run_id"] },
  },
  {
    name: "github_get_job_logs",
    description: "Tail of a job's log (use github_get_run to find job ids).",
    inputSchema: { type: "object", properties: { ...repoProps, job_id: { type: "integer" }, tail_chars: { type: "integer", description: "Default 6000" } }, required: ["owner", "repo", "job_id"] },
  },
  {
    name: "github_dispatch_workflow",
    description: "Trigger a workflow that has a workflow_dispatch trigger.",
    inputSchema: {
      type: "object",
      properties: { ...repoProps, workflow: S("Workflow file name (e.g. deploy.yml) or id"), ref: S("Branch or tag to run on"), inputs: { type: "object", additionalProperties: { type: "string" } } },
      required: ["owner", "repo", "workflow", "ref"],
    },
  },
  {
    name: "github_set_variable",
    description: "Create or update a GitHub Actions repository VARIABLE (not a secret; its value is visible).",
    inputSchema: { type: "object", properties: { ...repoProps, name: S("Variable name"), value: S("Value") }, required: ["owner", "repo", "name", "value"] },
  },
];

async function defaultBranch(env: Env, owner: string, base: string): Promise<string> {
  return (await gh(env, owner, "GET", base)).default_branch;
}

export async function callGithubTool(env: Env, name: string, a: Record<string, any>): Promise<unknown> {
  switch (name) {
    case "github_create_repo": {
      const owner = str(a, "owner");
      const repoName = str(a, "name");
      if (!okName(owner) || !okName(repoName)) throw new Error("Bad owner or name");
      const me = await gh(env, owner, "GET", "/user");
      const self = String(me.login).toLowerCase() === owner.toLowerCase();
      const r = await gh(env, owner, "POST", self ? "/user/repos" : `/orgs/${owner}/repos`, {
        name: repoName,
        description: a.description,
        private: a.private !== false,
        auto_init: a.auto_init !== false,
      });
      return { full_name: r.full_name, html_url: r.html_url, default_branch: r.default_branch, private: r.private };
    }
    case "github_get_file": {
      const { owner, base } = repoArgs(a);
      const path = a.path ? cleanPath(String(a.path)) : "";
      const q = a.ref ? `?ref=${encodeURIComponent(String(a.ref))}` : "";
      const r = await gh(env, owner, "GET", `${base}/contents/${path ? seg(path) : ""}${q}`);
      if (Array.isArray(r)) return { type: "dir", entries: r.map((e: any) => ({ name: e.name, path: e.path, type: e.type, size: e.size })) };
      if (r.encoding !== "base64" || r.content === undefined) return { type: r.type, note: "Content not inline (file over 1 MB?)", size: r.size, sha: r.sha };
      return { type: "file", path: r.path, sha: r.sha, size: r.size, content: fromB64(r.content) };
    }
    case "github_write_file": {
      const { owner, base } = repoArgs(a);
      const path = cleanPath(str(a, "path"));
      const branch = str(a, "branch");
      let sha: string | undefined;
      try {
        const cur = await gh(env, owner, "GET", `${base}/contents/${seg(path)}?ref=${encodeURIComponent(branch)}`);
        if (!Array.isArray(cur)) sha = cur.sha;
      } catch (e) {
        if (!String((e as Error).message).includes("GitHub 404")) throw e;
      }
      const r = await gh(env, owner, "PUT", `${base}/contents/${seg(path)}`, {
        message: str(a, "message"),
        content: toB64(str(a, "content")),
        branch,
        sha,
      });
      return { commit: r.commit?.sha, html_url: r.commit?.html_url, updated: Boolean(sha) };
    }
    case "github_push_files": {
      const { owner, base } = repoArgs(a);
      const branch = str(a, "branch");
      const files = a.files;
      if (!Array.isArray(files) || files.length === 0 || files.length > 100) throw new Error("files must be 1-100 items");
      const tree = files.map((f: any) => ({ path: cleanPath(String(f?.path ?? "")), mode: "100644", type: "blob", content: String(f?.content ?? "") }));
      const refPath = `${base}/git/ref/heads/${seg(branch)}`;
      let head: string;
      try {
        head = (await gh(env, owner, "GET", refPath)).object.sha;
      } catch (e) {
        if (!String((e as Error).message).includes("GitHub 404")) throw e;
        const def = await defaultBranch(env, owner, base);
        head = (await gh(env, owner, "GET", `${base}/git/ref/heads/${seg(def)}`)).object.sha;
        await gh(env, owner, "POST", `${base}/git/refs`, { ref: `refs/heads/${branch}`, sha: head });
      }
      const baseTree = (await gh(env, owner, "GET", `${base}/git/commits/${head}`)).tree.sha;
      const newTree = await gh(env, owner, "POST", `${base}/git/trees`, { base_tree: baseTree, tree });
      const commit = await gh(env, owner, "POST", `${base}/git/commits`, { message: str(a, "message"), tree: newTree.sha, parents: [head] });
      await gh(env, owner, "PATCH", `${base}/git/refs/heads/${seg(branch)}`, { sha: commit.sha });
      return { branch, commit: commit.sha, files: tree.length };
    }
    case "github_create_branch": {
      const { owner, base } = repoArgs(a);
      const from = a.from ? String(a.from) : await defaultBranch(env, owner, base);
      const sha = (await gh(env, owner, "GET", `${base}/git/ref/heads/${seg(from)}`)).object.sha;
      await gh(env, owner, "POST", `${base}/git/refs`, { ref: `refs/heads/${str(a, "branch")}`, sha });
      return { branch: a.branch, from, sha };
    }
    case "github_create_pr": {
      const { owner, base } = repoArgs(a);
      const target = a.base ? String(a.base) : await defaultBranch(env, owner, base);
      const r = await gh(env, owner, "POST", `${base}/pulls`, { title: str(a, "title"), head: str(a, "head"), base: target, body: a.body, draft: Boolean(a.draft) });
      return { number: r.number, html_url: r.html_url, state: r.state };
    }
    case "github_get_pr": {
      const { owner, base } = repoArgs(a);
      const r = await gh(env, owner, "GET", `${base}/pulls/${Number(a.number)}`);
      return { number: r.number, title: r.title, state: r.state, merged: r.merged, mergeable: r.mergeable, mergeable_state: r.mergeable_state, head: r.head?.ref, head_sha: r.head?.sha, base: r.base?.ref, changed_files: r.changed_files, html_url: r.html_url };
    }
    case "github_merge_pr": {
      if (a.confirm !== true) throw new Error("Refusing to merge: confirm must be true, and only after the user asked for this merge.");
      const { owner, base } = repoArgs(a);
      const r = await gh(env, owner, "PUT", `${base}/pulls/${Number(a.number)}/merge`, { merge_method: a.method ?? "merge", commit_title: a.commit_title });
      return { merged: r.merged, sha: r.sha, message: r.message };
    }
    case "github_list_runs": {
      const { owner, base } = repoArgs(a);
      const q = new URLSearchParams({ per_page: String(Math.min(Number(a.per_page) || 10, 50)) });
      if (a.branch) q.set("branch", String(a.branch));
      if (a.status) q.set("status", String(a.status));
      const r = await gh(env, owner, "GET", `${base}/actions/runs?${q}`);
      return (r.workflow_runs ?? []).map((w: any) => ({ id: w.id, name: w.name, title: w.display_title, status: w.status, conclusion: w.conclusion, branch: w.head_branch, event: w.event, sha: String(w.head_sha).slice(0, 7), url: w.html_url, created_at: w.created_at }));
    }
    case "github_get_run": {
      const { owner, base } = repoArgs(a);
      const id = Number(a.run_id);
      const [run, jobs] = await Promise.all([gh(env, owner, "GET", `${base}/actions/runs/${id}`), gh(env, owner, "GET", `${base}/actions/runs/${id}/jobs?per_page=50`)]);
      return {
        id: run.id, name: run.name, status: run.status, conclusion: run.conclusion, branch: run.head_branch, url: run.html_url,
        jobs: (jobs.jobs ?? []).map((j: any) => ({ id: j.id, name: j.name, status: j.status, conclusion: j.conclusion, failed_steps: (j.steps ?? []).filter((s: any) => s.conclusion === "failure").map((s: any) => s.name) })),
      };
    }
    case "github_get_job_logs": {
      const { owner, base } = repoArgs(a);
      const res: Response = await gh(env, owner, "GET", `${base}/actions/jobs/${Number(a.job_id)}/logs`, undefined, true);
      if (!res.ok) throw new Error(`GitHub ${res.status} fetching logs (logs may have expired or the token lacks Actions: read)`);
      const t = await res.text();
      const n = Math.min(Number(a.tail_chars) || 6000, 20000);
      return { truncated: t.length > n, log: t.slice(-n) };
    }
    case "github_dispatch_workflow": {
      const { owner, base } = repoArgs(a);
      await gh(env, owner, "POST", `${base}/actions/workflows/${encodeURIComponent(str(a, "workflow"))}/dispatches`, { ref: str(a, "ref"), inputs: a.inputs });
      return { dispatched: true };
    }
    case "github_set_variable": {
      const { owner, base } = repoArgs(a);
      const name = str(a, "name");
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error("Bad variable name");
      try {
        await gh(env, owner, "POST", `${base}/actions/variables`, { name, value: str(a, "value") });
        return { name, created: true };
      } catch (e) {
        if (!String((e as Error).message).includes("GitHub 409")) throw e;
        await gh(env, owner, "PATCH", `${base}/actions/variables/${name}`, { name, value: str(a, "value") });
        return { name, updated: true };
      }
    }
    default:
      throw new Error(`Unknown GitHub tool "${name}"`);
  }
}
