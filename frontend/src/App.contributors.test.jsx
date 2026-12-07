import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App.jsx";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const project = {
  id: 1,
  title: "AI-Based Project Monitoring System",
  description: "Academic monitoring and supervision platform",
  github_url: "https://github.com/example-org/actual-repository",
  status: "ACTIVE",
};

function analysisFor(repoUrl = project.github_url, defaultBranch = "develop") {
  return {
    repo_url: repoUrl,
    total_commits: 205,
    default_branch: defaultBranch,
    contributor_stats: [
      {
        name: "Repository Author A",
        username: "api-user-a",
        email: "author@example.test",
        commits: 205,
        avatar_url: "https://avatars.example.test/api-user-a.png",
        profile_url: "https://github.com/api-user-a",
        matched_member: null,
        match_confidence: "unmatched",
      },
    ],
    recent_activity: {
      default_branch: defaultBranch,
      inspected_commit_window: 205,
      last_commit_date: "2026-10-20T00:00:00Z",
    },
    limitations_disclaimer: "Commit data reflects the repository's default branch.",
  };
}

function metricValue(label) {
  const card = screen.getByText(label).closest(".metric-card");
  return card.querySelector(".metric-value").textContent;
}

async function openGitHubPage({
  currentProject = project,
  analysis = analysisFor(),
  analysisStatus = 200,
  analysisError = "GitHub API rate limit exceeded.",
  analyzeResult = analysisFor(),
  analyzeStatus = 201,
  analyzeError = "GitHub API rate limit exceeded.",
  analyzeResponsePromise = null,
} = {}) {
  const fetchMock = vi.fn(async (url) => {
    if (url === "/api/auth/login") return jsonResponse({ message: "Login code sent." }, 202);
    if (url === "/api/auth/otp/verify") {
      return jsonResponse({
        access_token: "faculty-token",
        account: { id: 1, role: "faculty", name: "Dr. Supervisor", email: "supervisor@university.edu" },
      });
    }
    if (url === "/api/projects/") return jsonResponse([currentProject]);
    if (url === "/api/students/") return jsonResponse([]);
    if (url === `/api/projects/${currentProject.id}/progress`) {
      return jsonResponse({
        project_id: currentProject.id,
        project_title: currentProject.title,
        overall_status: "ACTIVE",
        milestones: { total: 0, completed: 0, pending: 0, completion_percentage: 0 },
        submissions: { total: 0, details: [] },
      });
    }
    if (url === `/api/projects/${currentProject.id}/milestones/`) return jsonResponse([]);
    if (url === `/api/projects/${currentProject.id}/members/`) return jsonResponse([]);
    if (url === `/api/projects/${currentProject.id}/github/analysis`) {
      return analysisStatus === 200
        ? jsonResponse(analysis)
        : jsonResponse({ detail: analysisError }, analysisStatus);
    }
    if (url === `/api/projects/${currentProject.id}/github/analyze`) {
      if (analyzeResponsePromise) return analyzeResponsePromise;
      return analyzeStatus === 201
        ? jsonResponse(analyzeResult, analyzeStatus)
        : jsonResponse({ detail: analyzeError }, analyzeStatus);
    }
    if (url === `/api/projects/${currentProject.id}/ai-summary/`) {
      return jsonResponse({ provider_configured: false });
    }
    if (url.startsWith(`/api/projects/${currentProject.id}/documents`)) return jsonResponse([]);
    throw new Error(`Unexpected request to ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<App />);

  fireEvent.change(screen.getByLabelText("Institutional email"), {
    target: { value: "supervisor@university.edu" },
  });
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value: "secure-password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Continue to verification" }));

  await screen.findByLabelText("Six-digit verification code");
  fireEvent.change(screen.getByLabelText("Six-digit verification code"), {
    target: { value: "123456" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Verify email" }));
  await screen.findByRole("heading", { name: "Faculty Dashboard", level: 1 });

  window.location.hash = "#github";
  window.dispatchEvent(new Event("hashchange"));
  await screen.findByRole("heading", { name: "GitHub Insights", level: 1 });
  return fetchMock;
}

describe("GitHub analysis data", () => {
  beforeEach(() => {
    window.location.hash = "#dashboard";
  });

  afterEach(() => {
    cleanup();
    window.location.hash = "";
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders commit and contributor metrics from the backend for the formerly overridden project", async () => {
    await openGitHubPage();

    expect(metricValue("Total Commits")).toBe("205");
    expect(metricValue("Contributors")).toBe("1");
    expect(metricValue("Default Branch")).toBe("develop");
    expect(screen.getByRole("link", { name: /Repository Author A \(@api-user-a\)/i }).getAttribute("href"))
      .toBe("https://github.com/api-user-a");
    expect(screen.getByAltText("api-user-a's profile avatar").getAttribute("src"))
      .toBe("https://avatars.example.test/api-user-a.png");
    expect(document.querySelectorAll(".github-contributor-card")).toHaveLength(1);
  });

  it.each(["main", "master", "release/2026"])(
    "renders the actual %s default branch from the analysis response",
    async (branch) => {
      await openGitHubPage({ analysis: analysisFor(project.github_url, branch) });

      expect(metricValue("Default Branch")).toBe(branch);
      expect(screen.getByText("Total Commits").closest(".metric-card").textContent)
        .toContain(`Commits on ${branch}`);
    },
  );

  it("shows unavailable when neither response field contains a default branch", async () => {
    const analysis = analysisFor();
    delete analysis.default_branch;
    delete analysis.recent_activity.default_branch;
    await openGitHubPage({ analysis });

    expect(metricValue("Default Branch")).toBe("Unavailable");
  });

  it("renders multiple contributors without inventing a missing username or email", async () => {
    const analysis = {
      ...analysisFor(),
      contributor_stats: [
        {
          name: "Repository Author A",
          username: "api-user-a",
          email: "",
          commits: 4,
          avatar_url: "https://avatars.example.test/api-user-a.png",
          profile_url: "https://github.com/api-user-a",
          matched_member: null,
          match_confidence: "unmatched",
        },
        {
          name: "Unlinked Commit Author",
          username: "",
          email: "",
          commits: 2,
          avatar_url: "",
          profile_url: "https://github.com/not-confirmed",
          matched_member: null,
          match_confidence: "unmatched",
        },
      ],
    };
    await openGitHubPage({ analysis });

    expect(screen.getByRole("link", { name: /Repository Author A \(@api-user-a\)/i }).getAttribute("href"))
      .toBe("https://github.com/api-user-a");
    expect(screen.getByText("Unlinked Commit Author (GitHub username unavailable)")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /not-confirmed/i })).toBeNull();
    expect(screen.getAllByText(/No public email/)).toHaveLength(2);
    expect(screen.getAllByText("Unmatched")).toHaveLength(2);
    expect(document.querySelectorAll(".github-contributor-card")).toHaveLength(2);
  });

  it("shows a clear unavailable state when no analysis exists, without fallback statistics", async () => {
    await openGitHubPage({ analysis: null });

    expect(await screen.findByText("No GitHub analysis available yet")).toBeTruthy();
    expect(document.querySelectorAll(".metric-card")).toHaveLength(0);
    expect(document.querySelectorAll(".github-contributor-card")).toHaveLength(0);
  });

  it("shows GitHub API errors instead of stale or fabricated statistics", async () => {
    await openGitHubPage({
      analysisStatus: 502,
      analysisError: "GitHub API rate limit exceeded or access forbidden.",
    });

    expect(await screen.findByText("GitHub analysis unavailable")).toBeTruthy();
    expect(screen.getByText(/rate limit exceeded/i)).toBeTruthy();
    expect(document.querySelectorAll(".metric-card")).toHaveLength(0);
  });

  it("shows a loading state while a repository analysis request is pending", async () => {
    let resolveAnalysis;
    const pendingAnalysis = new Promise((resolve) => {
      resolveAnalysis = resolve;
    });
    await openGitHubPage({
      analysis: null,
      analyzeResponsePromise: pendingAnalysis,
    });

    fireEvent.click(screen.getByRole("button", { name: "Analyze Repository" }));
    expect(await screen.findByText("Loading GitHub analysis")).toBeTruthy();

    resolveAnalysis(jsonResponse(analysisFor()));
    expect(await screen.findByText(/Repository Author A \(@api-user-a\)/i)).toBeTruthy();
  });

  it("shows rate-limit errors from an analysis request without displaying statistics", async () => {
    await openGitHubPage({
      analysis: null,
      analyzeStatus: 502,
      analyzeError: "GitHub API rate limit exceeded or access forbidden.",
    });

    fireEvent.click(screen.getByRole("button", { name: "Analyze Repository" }));
    expect(await screen.findByText("GitHub analysis unavailable")).toBeTruthy();
    expect(screen.getAllByText(/rate limit exceeded/i).length).toBeGreaterThan(0);
    expect(document.querySelectorAll(".metric-card")).toHaveLength(0);
  });

  it("rejects a saved snapshot from another repository and displays fresh analysis after rerun", async () => {
    const newProject = {
      ...project,
      github_url: "https://github.com/new-owner/new-repository",
    };
    const oldAnalysis = {
      ...analysisFor("https://github.com/old-owner/old-repository"),
      total_commits: 999,
      contributor_stats: [{
        name: "Old Repository Author",
        username: "old-api-user",
        commits: 999,
        avatar_url: "",
      }],
    };
    const freshAnalysis = {
      ...analysisFor(newProject.github_url),
      total_commits: 7,
      contributor_stats: [{
        name: "New Repository Author",
        username: "new-api-user",
        commits: 7,
        avatar_url: "",
        profile_url: "https://github.com/new-api-user",
        matched_member: null,
        match_confidence: "unmatched",
      }],
    };
    const fetchMock = await openGitHubPage({
      currentProject: newProject,
      analysis: oldAnalysis,
      analyzeResult: freshAnalysis,
    });

    expect(await screen.findByText("The saved analysis is for a different repository")).toBeTruthy();
    expect(screen.queryByText("999")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Analyze Repository" }));

    expect(await screen.findByText(/New Repository Author \(@new-api-user\)/i)).toBeTruthy();
    expect(metricValue("Total Commits")).toBe("7");
    expect(screen.queryByText(/Old Repository Author/i)).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/projects/${newProject.id}/github/analyze`,
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("displays an actual empty API result as zero commits with an empty state", async () => {
    await openGitHubPage({
      analysis: {
        ...analysisFor(),
        total_commits: 0,
        contributor_stats: [],
        recent_activity: {
          default_branch: "main",
          inspected_commit_window: 0,
          last_commit_date: null,
        },
      },
    });

    expect(metricValue("Total Commits")).toBe("0");
    expect(await screen.findByText("No commits found")).toBeTruthy();
    expect(document.querySelectorAll(".github-contributor-card")).toHaveLength(0);
  });
});
