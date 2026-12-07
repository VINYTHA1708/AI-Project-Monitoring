import json
import re
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from app.core.config import settings

GITHUB_API_URL = "https://api.github.com"
REQUEST_TIMEOUT_SECONDS = 15
COMMITS_PER_PAGE = 100

LIMITATIONS_DISCLAIMER = (
    "Limitations Notice: Commit indicators and repository statistics reflect recorded "
    "Git commit history only. They do not measure software architecture quality, "
    "problem difficulty, documentation, or offline student collaboration."
)


class GitHubServiceError(RuntimeError):
    """Raised when GitHub data cannot be retrieved or processed safely."""


class GitHubEmptyRepositoryError(GitHubServiceError):
    """Raised when GitHub reports that a repository has no commits."""


def parse_github_url(url: str) -> tuple[str, str]:
    """Validate and parse a GitHub repository URL into (owner, repo)."""
    if not url or not isinstance(url, str):
        raise ValueError("A valid repository URL is required.")
    
    clean_url = url.strip()
    match = re.match(
        r"^https?://(?:www\.)?github\.com/([a-zA-Z0-9_.-]+)/([a-zA-Z0-9_.-]+?)(?:\.git)?(?:/.*)?$",
        clean_url,
    )
    if not match:
        raise ValueError("Invalid GitHub repository URL. Must be in format https://github.com/owner/repo")

    owner, repo = match.groups()
    if owner in (".", "..") or repo in (".", ".."):
        raise ValueError("Invalid repository owner or name.")
    return owner, repo


def _github_request(endpoint: str, token: str | None = None) -> Any:
    url = f"{GITHUB_API_URL}/{endpoint.lstrip('/')}"
    headers = {
        "Accept": "application/vnd.github.v3+json",
        "User-Agent": "AI-Project-Monitoring-System",
    }
    auth_token = token or getattr(settings, "GITHUB_TOKEN", None)
    if auth_token:
        headers["Authorization"] = f"Bearer {auth_token.strip()}"

    req = Request(url, headers=headers)
    try:
        with urlopen(req, timeout=REQUEST_TIMEOUT_SECONDS) as response:
            payload = response.read().decode("utf-8")
            return json.loads(payload)
    except HTTPError as exc:
        if exc.code == 404:
            raise GitHubServiceError("Repository not found or access is restricted.") from None
        if exc.code in (403, 429):
            raise GitHubServiceError("GitHub API rate limit exceeded or access forbidden.") from None
        if exc.code == 409 and "/commits?" in endpoint:
            raise GitHubEmptyRepositoryError("Repository contains no commits.") from None
        raise GitHubServiceError(f"GitHub API request failed with status {exc.code}.") from None
    except (URLError, TimeoutError) as exc:
        raise GitHubServiceError("Failed to connect to GitHub API.") from exc
    except json.JSONDecodeError as exc:
        raise GitHubServiceError("Invalid JSON received from GitHub API.") from exc


def fetch_github_default_branch(repo_url: str, token: str | None = None) -> str | None:
    """Fetch the current default branch from GitHub repository metadata."""
    owner, repo = parse_github_url(repo_url)
    repo_data = _github_request(f"/repos/{owner}/{repo}", token=token)
    if not isinstance(repo_data, dict):
        raise GitHubServiceError("GitHub API returned invalid repository metadata.")

    default_branch = repo_data.get("default_branch")
    if not isinstance(default_branch, str) or not default_branch.strip():
        return None
    return default_branch


def fetch_github_contributions(
    repo_url: str,
    token: str | None = None,
    project_members: list[dict] | None = None,
) -> dict[str, Any]:
    """Fetch commits and contributor statistics from GitHub repository."""
    owner, repo = parse_github_url(repo_url)
    
    # 1. Fetch repo metadata
    default_branch = fetch_github_default_branch(repo_url, token=token)
    if default_branch is None:
        raise GitHubServiceError("GitHub API response did not include a default branch.")

    # 2. Fetch every page while aggregating so large histories stay bounded in memory.
    contributor_map: dict[str, dict[str, Any]] = {}
    total_commits = 0
    last_commit_date = None
    page = 1
    while True:
        commits_endpoint = (
            f"/repos/{owner}/{repo}/commits"
            f"?per_page={COMMITS_PER_PAGE}&page={page}"
        )
        try:
            page_data = _github_request(commits_endpoint, token=token)
        except GitHubEmptyRepositoryError:
            if page != 1:
                raise
            page_data = []

        if not isinstance(page_data, list) or not all(
            isinstance(commit, dict) for commit in page_data
        ):
            raise GitHubServiceError("GitHub API returned an invalid commit list.")

        if page == 1 and page_data:
            first_commit_details = page_data[0].get("commit")
            first_author = (
                first_commit_details.get("author")
                if isinstance(first_commit_details, dict)
                else None
            )
            if isinstance(first_author, dict):
                last_commit_date = first_author.get("date")

        for commit_index, commit in enumerate(page_data):
            author_info = commit.get("author")
            if author_info is None:
                author_info = {}
            commit_details = commit.get("commit")
            if not isinstance(author_info, dict) or not isinstance(commit_details, dict):
                raise GitHubServiceError("GitHub API returned malformed commit data.")
            git_author = commit_details.get("author") or {}
            if not isinstance(git_author, dict):
                raise GitHubServiceError("GitHub API returned malformed commit author data.")

            login = author_info.get("login")
            username = login.strip() if isinstance(login, str) else ""
            author_name = git_author.get("name")
            name = (
                author_name.strip()
                if isinstance(author_name, str) and author_name.strip()
                else username or "Unknown contributor"
            )
            author_email = git_author.get("email")
            email = author_email.strip() if isinstance(author_email, str) else ""
            if username:
                key = f"login:{username.lower()}"
            elif email:
                key = f"email:{email.lower()}"
            elif name != "Unknown contributor":
                key = f"name:{name.lower()}"
            else:
                key = f"commit:{commit.get('sha') or f'{page}:{commit_index}'}"

            if key not in contributor_map:
                contributor_map[key] = {
                    "username": username,
                    "name": name,
                    "email": email,
                    "commits": 0,
                    "avatar_url": author_info.get("avatar_url") or "",
                    "profile_url": author_info.get("html_url") or "",
                    "matched_member": None,
                    "match_confidence": "unmatched",
                }
            contributor_map[key]["commits"] += 1

        total_commits += len(page_data)
        if len(page_data) < COMMITS_PER_PAGE:
            break
        page += 1

    # 3. Match contributors with enrolled project members.
    stats = list(contributor_map.values())
    if project_members:
        for stat in stats:
            stat_name = stat["name"].lower().strip()
            stat_email = stat["email"].lower().strip()
            stat_user = stat["username"].lower().strip()

            for member in project_members:
                m_name = (member.get("name") or "").lower().strip()
                m_email = (member.get("email") or "").lower().strip()

                if stat_email and stat_email == m_email:
                    stat["matched_member"] = member.get("name")
                    stat["match_confidence"] = "verified"
                    break
                elif m_name and (stat_name == m_name or stat_user == m_name.replace(" ", "")):
                    stat["matched_member"] = member.get("name")
                    stat["match_confidence"] = "probable"
                    break

    # Sort contributors by commit count descending
    stats.sort(key=lambda s: s["commits"], reverse=True)

    return {
        "repo_url": repo_url,
        "repo_name": f"{owner}/{repo}",
        "default_branch": default_branch,
        "total_commits": total_commits,
        "contributor_stats": stats,
        "recent_activity": {
            "last_commit_date": last_commit_date,
            "inspected_commit_window": total_commits,
            "default_branch": default_branch,
        },
        "limitations_disclaimer": LIMITATIONS_DISCLAIMER,
    }
