// SonarQube Cloud Web API: the quality gate is the crew's work order and its referee.
export const GATE = { green: "OK", red: "ERROR", none: "NONE" };

const LABELS = {
  new_coverage: "coverage on new code",
  new_duplicated_lines_density: "duplicated lines on new code",
  new_violations: "new issues",
  new_security_hotspots_reviewed: "security hotspots reviewed",
  new_reliability_rating: "reliability rating on new code",
  new_security_rating: "security rating on new code",
  new_maintainability_rating: "maintainability rating on new code"
};

export function describeCondition(condition) {
  const label = LABELS[condition.metricKey] ?? condition.metricKey;
  const op = condition.comparator === "LT" ? "at least" : "at most";
  return `${label}: ${condition.actualValue ?? "n/a"} (needs ${op} ${condition.errorThreshold})`;
}

export function createSonar({ host = "https://sonarcloud.io", token, project, fetchImpl = globalThis.fetch }) {
  async function get(path, params) {
    const query = new URLSearchParams(params).toString();
    const response = await fetchImpl(`${host}${path}?${query}`, { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok) {
      const error = new Error(`SonarQube ${path} returned ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  }

  // The latest analysis SonarQube holds for a pull request: which commit it covers and the gate status.
  async function pullAnalysis(number) {
    const data = await get("/api/project_pull_requests/list", { project });
    const found = (data.pullRequests ?? []).find((pull) => String(pull.key) === String(number));
    if (!found) return { analysed: false, status: GATE.none, sha: null, analysisDate: null };
    return { analysed: true, status: found.status?.qualityGateStatus ?? GATE.none, sha: found.commit?.sha ?? null, analysisDate: found.analysisDate ?? null };
  }

  async function gate(number) {
    const data = await get("/api/qualitygates/project_status", { projectKey: project, pullRequest: String(number) });
    const conditions = data.projectStatus?.conditions ?? [];
    return {
      status: data.projectStatus?.status ?? GATE.none,
      conditions,
      failed: conditions.filter((condition) => condition.status === "ERROR")
    };
  }

  async function issues(number) {
    const data = await get("/api/issues/search", { componentKeys: project, pullRequest: String(number), resolved: "false", ps: "100" });
    return (data.issues ?? []).map((issue) => ({
      rule: issue.rule,
      severity: issue.severity,
      file: String(issue.component ?? "").split(":").slice(1).join(":"),
      line: issue.line ?? null,
      message: issue.message
    }));
  }

  async function uncoveredFiles(number) {
    const data = await get("/api/measures/component_tree", {
      component: project,
      pullRequest: String(number),
      metricKeys: "new_coverage,new_uncovered_lines",
      qualifiers: "FIL",
      ps: "200"
    });
    const read = (component, key) => {
      const measure = (component.measures ?? []).find((item) => item.metric === key);
      const value = measure?.period?.value ?? measure?.periods?.[0]?.value ?? measure?.value;
      return value === undefined ? null : Number(value);
    };
    return (data.components ?? [])
      .map((component) => ({ file: component.path, coverage: read(component, "new_coverage"), uncovered: read(component, "new_uncovered_lines") }))
      .filter((file) => file.uncovered !== null && file.uncovered > 0);
  }

  return { pullAnalysis, gate, issues, uncoveredFiles };
}

// Has SonarQube analysed this exact commit? Falls back to the analysis date when no commit is reported.
export function coversCommit(analysis, sha, pushedAt) {
  if (!analysis.analysed) return false;
  if (analysis.sha) return analysis.sha === sha;
  return Boolean(analysis.analysisDate && pushedAt && new Date(analysis.analysisDate) > new Date(pushedAt));
}
