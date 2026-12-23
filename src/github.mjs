// The few GitHub REST calls the crew needs.
export function createGitHub({ repo, token, api = "https://api.github.com", fetchImpl = globalThis.fetch }) {
  async function call(method, path, body) {
    const response = await fetchImpl(`${api}/repos/${repo}${path}`, {
      method,
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "gate-medic" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const error = new Error(`GitHub ${method} ${path} returned ${response.status}: ${data?.message ?? text.slice(0, 200)}`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  const shape = (pull) => ({
    number: pull.number,
    title: pull.title,
    headRef: pull.head.ref,
    headSha: pull.head.sha,
    baseRef: pull.base.ref,
    author: pull.user?.login ?? "unknown",
    isBot: pull.user?.type === "Bot",
    labels: (pull.labels ?? []).map((label) => label.name),
    url: pull.html_url,
    sameRepo: pull.head.repo?.full_name === repo
  });

  return {
    listOpenPulls: async () => (await call("GET", "/pulls?state=open&per_page=100&sort=created&direction=asc")).map(shape),
    getPull: async (number) => shape(await call("GET", `/pulls/${number}`)),
    listFiles: async (number) => (await call("GET", `/pulls/${number}/files?per_page=100`)).map((file) => file.filename),
    comment: (number, body) => call("POST", `/issues/${number}/comments`, { body }),
    addLabel: (number, label) => call("POST", `/issues/${number}/labels`, { labels: [label] }),
    merge: (number, sha) => call("PUT", `/pulls/${number}/merge`, { merge_method: "squash", sha })
  };
}
