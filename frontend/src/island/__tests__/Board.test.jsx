import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Board, { rouletteUrl } from "../Board";
import { fetchProjectsWorkItems } from "../gitlab";

const LISTS = [
  { title: "Active", tone: "active", statuses: ["1"], projects: ["17345"], tags: [], versions: [], component: null },
  { title: "Needs review", tone: "needs-review", statuses: ["8"], projects: ["17345"], tags: [], versions: [], component: null },
];

const ISSUES = [
  { nid: "101", title: "Bug in active", field_issue_status: "1", field_issue_category: "1", field_issue_priority: "300", field_issue_assigned: null },
  { nid: "102", title: "Task in active", field_issue_status: "1", field_issue_category: "2", field_issue_priority: "200", field_issue_assigned: { id: "1" } },
  { nid: "103", title: "Feature needing review", field_issue_status: "8", field_issue_category: "3", field_issue_priority: "400", field_issue_assigned: null },
].map((issue) => ({ ...issue, url: `https://www.drupal.org/node/${issue.nid}` }));

function jsonResponse(body, headers = {}) {
  return { ok: true, headers: new Headers(headers), json: async () => body };
}

// Answers api-d7 queries by status and category, like drupal.org does.
function drupalOrgFetch(url) {
  const params = new URL(url).searchParams;
  const status = params.get("field_issue_status[value][0]");
  const category = params.get("field_issue_category");
  const list = ISSUES.filter(
    (issue) => issue.field_issue_status === status && (!category || issue.field_issue_category === category)
  );
  return Promise.resolve(jsonResponse({ list }));
}

function column(name) {
  return screen.getByRole("region", { name: new RegExp(`^${name}`) });
}

describe("Board", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/board/pathauto");
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("loads each list from drupal.org", async () => {
    const fetch = vi.fn(drupalOrgFetch);
    vi.stubGlobal("fetch", fetch);
    render(<Board config={{ source: "drupalorg", gitlabProject: null, lists: LISTS }} filtersSlot={null} />);

    expect(await within(column("Active")).findByText("Bug in active")).toBeInTheDocument();
    expect(within(column("Active")).getByText("Task in active")).toBeInTheDocument();
    expect(await within(column("Needs review")).findByText("Feature needing review")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][0]).toContain("field_project%5Btarget_id%5D%5B0%5D=17345");
  });

  it("shows priority only when it needs attention", async () => {
    vi.stubGlobal("fetch", vi.fn(drupalOrgFetch));
    render(<Board config={{ source: "drupalorg", gitlabProject: null, lists: LISTS }} filtersSlot={null} />);

    const bug = (await screen.findByText("Bug in active")).closest("article");
    expect(within(bug).getByText("Major")).toBeInTheDocument();
    expect(within(bug).getByText("Bug")).toHaveClass("issue-card__category--bug");
    const task = screen.getByText("Task in active").closest("article");
    expect(within(task).queryByText("Normal")).not.toBeInTheDocument();
    expect(within(task).getByRole("img", { name: "Assigned" })).toBeInTheDocument();
  });

  it("queries drupal.org again when the type changes and writes it to the URL", async () => {
    const fetch = vi.fn(drupalOrgFetch);
    vi.stubGlobal("fetch", fetch);
    render(<Board config={{ source: "drupalorg", gitlabProject: null, lists: LISTS }} filtersSlot={null} />);
    await screen.findByText("Task in active");

    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Type" }), "bug");

    await waitFor(() => expect(screen.queryByText("Task in active")).not.toBeInTheDocument());
    expect(screen.getByText("Bug in active")).toBeInTheDocument();
    expect(fetch.mock.calls.at(-1)[0]).toContain("field_issue_category=1");
    expect(window.location.search).toBe("?type=bug");
  });

  it("filters cards by search text from the URL", async () => {
    window.history.replaceState(null, "", "/board/pathauto?q=%23102");
    vi.stubGlobal("fetch", vi.fn(drupalOrgFetch));
    render(<Board config={{ source: "drupalorg", gitlabProject: null, lists: LISTS }} filtersSlot={null} />);

    expect(await screen.findByText("Task in active")).toBeInTheDocument();
    expect(screen.queryByText("Bug in active")).not.toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "Find a card" })).toHaveValue("#102");
    expect(within(column("Needs review")).getByText("Nothing here right now")).toBeInTheDocument();
  });

  it("shows a plus when drupal.org has more pages", async () => {
    const page = Array.from({ length: 50 }, (_, index) => ({ ...ISSUES[0], nid: String(1000 + index) }));
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          jsonResponse({
            list: page,
            next: "https://www.drupal.org/api-d7/node?page=1",
            last: "https://www.drupal.org/api-d7/node?page=3",
          })
        )
      )
    );
    render(<Board config={{ source: "drupalorg", gitlabProject: null, lists: [LISTS[0]] }} filtersSlot={null} />);

    expect(await within(column("Active")).findByText("150+")).toBeInTheDocument();
    expect(within(column("Active")).getAllByRole("article")).toHaveLength(20);
    await userEvent.click(screen.getByRole("button", { name: "Show 20 more" }));
    expect(within(column("Active")).getAllByRole("article")).toHaveLength(40);
  });

  it("shows a GitLab assignee's avatar, and the icon if it doesn't load", async () => {
    const workItem = (iid, assignees) => ({
      iid,
      title: `Work item ${iid}`,
      web_url: `https://git.drupalcode.org/project/canvas/-/work_items/${iid}`,
      labels: ["state::active"],
      assignees,
    });
    const avatar = { username: "f0ns", avatar_url: "https://git.drupalcode.org/uploads/f0ns.png" };
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(jsonResponse([workItem(1, [avatar]), workItem(2, [{ ...avatar, avatar_url: null }]), workItem(3, [])], { "X-Total-Pages": "1" }))
      )
    );
    render(<Board config={{ source: "gitlab", gitlabProject: "project/canvas", lists: LISTS }} filtersSlot={null} />);

    const card = (title) => screen.getByText(title).closest("article");
    await screen.findByText("Work item 1");
    const image = within(card("Work item 1")).getByRole("img", { name: "Assigned to f0ns" });
    expect(image).toHaveAttribute("src", "https://git.drupalcode.org/uploads/f0ns.png");
    expect(within(card("Work item 2")).getByRole("img", { name: "Assigned to f0ns" })).not.toHaveAttribute("src");
    expect(within(card("Work item 3")).queryByRole("img")).not.toBeInTheDocument();

    fireEvent.error(image);
    const icon = within(card("Work item 1")).getByRole("img", { name: "Assigned to f0ns" });
    expect(icon.tagName).toBe("SPAN");
  });

  it("loads GitLab work items once for every list", async () => {
    const workItem = (iid, state, category) => ({
      iid,
      title: `Work item ${iid}`,
      web_url: `https://git.drupalcode.org/project/canvas/-/work_items/${iid}`,
      labels: [`state::${state}`, `category::${category}`],
      assignees: [],
    });
    const fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse([workItem(1, "active", "bug"), workItem(2, "needsReview", "task"), workItem(3, "active", "task")], {
          "X-Total-Pages": "1",
        })
      )
    );
    vi.stubGlobal("fetch", fetch);
    render(<Board config={{ source: "gitlab", gitlabProject: "project/canvas", lists: LISTS }} filtersSlot={null} />);

    expect(await within(column("Active")).findByText("Work item 1")).toBeInTheDocument();
    expect(within(column("Active")).getByText("Work item 3")).toBeInTheDocument();
    expect(within(column("Needs review")).getByText("Work item 2")).toBeInTheDocument();
    // One request for open work items and one for recently closed ones.
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.map(([url]) => new URL(url).searchParams.get("state")).sort()).toEqual(["closed", "opened"]);
    expect(fetch.mock.calls[0][0]).toContain("/projects/project%2Fcanvas/issues");

    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Type" }), "bug");
    expect(screen.queryByText("Work item 3")).not.toBeInTheDocument();
    expect(within(column("Active")).getByText("1")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("loads an issue collection in chunks and sorts it into lists by status", async () => {
    const nids = Array.from({ length: 60 }, (_, index) => String(5000 + index));
    const issueFor = (nid) => ({
      ...ISSUES[0],
      nid,
      title: `Issue ${nid}`,
      url: `https://www.drupal.org/node/${nid}`,
      field_issue_status: nid === "5059" ? "8" : "1",
      field_issue_category: nid === "5001" ? "2" : "1",
    });
    const fetch = vi.fn((url) => {
      const params = new URL(url).searchParams;
      const requested = [...params.entries()].filter(([key]) => key.startsWith("nid[")).map(([, nid]) => nid);
      return Promise.resolve(jsonResponse({ list: requested.map(issueFor) }));
    });
    vi.stubGlobal("fetch", fetch);
    render(<Board config={{ source: "drupalorg", gitlabProject: null, nids, lists: LISTS }} filtersSlot={null} />);

    expect(await within(column("Active")).findByText("59")).toBeInTheDocument();
    expect(within(column("Needs review")).getByText("Issue 5059")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][0]).toContain("nid%5B0%5D=5050");

    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Type" }), "task");
    expect(within(column("Active")).getByText("Issue 5001")).toBeInTheDocument();
    expect(within(column("Active")).getByText("1")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("loads a collection's issues from GitLab when their project moved", async () => {
    const issue = (nid, project, status) => ({
      ...ISSUES[0],
      nid,
      title: `Drupal.org ${nid}`,
      url: `https://www.drupal.org/project/${project}/issues/${nid}`,
      field_issue_status: status,
      field_project: { id: project === "copyscape" ? "2350161" : "17345" },
    });
    const fetch = vi.fn((url) => {
      if (url.startsWith("https://git.drupalcode.org")) {
        return Promise.resolve(
          jsonResponse([
            {
              iid: 3549178,
              title: "GitLab 3549178",
              web_url: "https://git.drupalcode.org/project/copyscape/-/work_items/3549178",
              labels: ["state::needsReview"],
              assignees: [],
              state: "opened",
            },
          ])
        );
      }
      return Promise.resolve(
        jsonResponse({ list: [issue("3549178", "copyscape", "13"), issue("101", "pathauto", "1")] })
      );
    });
    vi.stubGlobal("fetch", fetch);
    render(
      <Board
        config={{
          source: "drupalorg",
          gitlabProject: null,
          movedProjects: [2350161],
          nids: ["3549178", "101"],
          lists: [...LISTS, { ...LISTS[0], title: "Needs work", tone: "needs-work", statuses: ["13"] }],
        }}
        filtersSlot={null}
      />
    );

    // The frozen drupal.org copy says Needs work; GitLab says Needs review.
    expect(await within(column("Needs review")).findByText("GitLab 3549178")).toBeInTheDocument();
    expect(within(column("Active")).getByText("Drupal.org 101")).toBeInTheDocument();
    expect(screen.queryByText("Drupal.org 3549178")).not.toBeInTheDocument();
    const gitlab = fetch.mock.calls.map(([url]) => url).filter((url) => url.includes("drupalcode"));
    expect(gitlab).toEqual([
      "https://git.drupalcode.org/api/v4/projects/project%2Fcopyscape/issues?state=all&per_page=100&iids%5B%5D=3549178",
    ]);
  });

  it("loads a collection's GitLab work items by project and IID", async () => {
    const workItem = (iid, project, state) => ({
      iid,
      title: `GitLab ${project} ${iid}`,
      web_url: `https://git.drupalcode.org/project/${project}/-/work_items/${iid}`,
      labels: [`state::${state}`],
      assignees: [],
      state: "opened",
    });
    const fetch = vi.fn((url) => {
      if (url.includes("project%2Ftool")) {
        return Promise.resolve(jsonResponse([workItem(3583123, "tool", "active"), workItem(3583122, "tool", "needsReview")]));
      }
      if (url.includes("project%2Fmcp")) {
        return Promise.resolve(jsonResponse([workItem(3587791, "mcp", "active")]));
      }
      return Promise.resolve(jsonResponse({ list: [ISSUES[0]] }));
    });
    vi.stubGlobal("fetch", fetch);
    render(
      <Board
        config={{
          source: "drupalorg",
          gitlabProject: null,
          nids: ["101"],
          workItems: [
            { path: "project/tool", iid: "3583123" },
            { path: "project/mcp", iid: "3587791" },
            { path: "project/tool", iid: "3583122" },
          ],
          lists: LISTS,
        }}
        filtersSlot={null}
      />
    );

    expect(await within(column("Active")).findByText("GitLab tool 3583123")).toBeInTheDocument();
    expect(within(column("Active")).getByText("GitLab mcp 3587791")).toBeInTheDocument();
    expect(within(column("Active")).getByText("Bug in active")).toBeInTheDocument();
    expect(within(column("Needs review")).getByText("GitLab tool 3583122")).toBeInTheDocument();
    const gitlab = fetch.mock.calls.map(([url]) => url).filter((url) => url.includes("drupalcode"));
    expect(gitlab).toEqual([
      "https://git.drupalcode.org/api/v4/projects/project%2Ftool/issues?state=all&per_page=100&iids%5B%5D=3583123&iids%5B%5D=3583122",
      "https://git.drupalcode.org/api/v4/projects/project%2Fmcp/issues?state=all&per_page=100&iids%5B%5D=3587791",
    ]);
  });

  it("shows empty lists for an empty issue collection", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    render(<Board config={{ source: "drupalorg", gitlabProject: null, nids: [], lists: LISTS }} filtersSlot={null} />);

    expect(within(column("Active")).getByText("Nothing here right now")).toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("merges a tag's GitLab work items with drupal.org issues from projects that didn't move", async () => {
    const tagLists = LISTS.map((list) => ({ ...list, projects: [], tags: ["772"] }));
    const doIssue = (nid, project, status) => ({
      ...ISSUES[0],
      nid,
      title: `Drupal.org ${nid}`,
      field_issue_status: status,
      field_project: { id: project },
    });
    const drupalOrgIssues = [doIssue("100", "10", "1"), doIssue("200", "20", "1"), doIssue("300", "20", "8")];
    const workItem = (iid, state) => ({
      iid,
      title: `GitLab ${iid}`,
      web_url: `https://git.drupalcode.org/project/moved/-/work_items/${iid}`,
      labels: ["Novice", `state::${state}`],
      assignees: [],
    });
    const fetch = vi.fn((url) => {
      if (url.startsWith("https://git.drupalcode.org")) {
        return Promise.resolve(jsonResponse([workItem(300, "active"), workItem(400, "needsReview")]));
      }
      const status = new URL(url).searchParams.get("field_issue_status[value][0]");
      return Promise.resolve(
        jsonResponse({ list: drupalOrgIssues.filter((issue) => issue.field_issue_status === status) })
      );
    });
    vi.stubGlobal("fetch", fetch);
    render(
      <Board
        config={{ source: "drupalorg", gitlabProject: null, gitlabLabel: "Novice", movedProjects: [20], lists: tagLists }}
        filtersSlot={null}
      />
    );

    expect(await within(column("Active")).findByText("Drupal.org 100")).toBeInTheDocument();
    // Frozen copies from the moved project give way to GitLab.
    expect(within(column("Active")).getByText("GitLab 300")).toBeInTheDocument();
    expect(screen.queryByText("Drupal.org 200")).not.toBeInTheDocument();
    expect(screen.queryByText("Drupal.org 300")).not.toBeInTheDocument();
    expect(within(column("Needs review")).getByText("GitLab 400")).toBeInTheDocument();
    expect(within(column("Active")).getByText("2")).toBeInTheDocument();
    expect(fetch.mock.calls.filter(([url]) => url.includes("labels=Novice"))).toHaveLength(1);
    // Two lists from drupal.org and one GitLab load; Drupal lists the moved projects.
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  describe("Board across a list of projects", () => {
    const workItem = (iid, project, state) => ({
      iid,
      title: `GitLab ${iid}`,
      web_url: `https://git.drupalcode.org/project/${project}/-/work_items/${iid}`,
      labels: [`state::${state}`],
      assignees: [],
    });
    const config = (lists, gitlabProjects) => ({
      source: "drupalorg",
      gitlabProject: null,
      gitlabProjects,
      gitlabLabel: null,
      movedProjects: [],
      showProject: true,
      lists,
    });

    it("merges GitLab projects with the projects still on drupal.org", async () => {
      const fetch = vi.fn((url) => {
        if (url.includes("git.drupalcode.org")) {
          return Promise.resolve(jsonResponse([workItem(300, url.includes("project%2Fcanvas") ? "canvas" : "geoip", "active")]));
        }
        const status = new URL(url).searchParams.get("field_issue_status[value][0]");
        return Promise.resolve(
          jsonResponse({
            list:
              status === "1"
                ? [
                    {
                      nid: "100",
                      title: "Drupal.org 100",
                      url: "https://www.drupal.org/project/retrofit/issues/100",
                      field_project: { id: "200" },
                      field_issue_status: "1",
                      field_issue_priority: "200",
                      field_issue_assigned: null,
                    },
                  ]
                : [],
          })
        );
      });
      vi.stubGlobal("fetch", fetch);
      const lists = LISTS.map((list) => ({ ...list, projects: ["200"] }));

      render(<Board config={config(lists, ["project/canvas"])} filtersSlot={null} loadProjects={fetchProjectsWorkItems} />);

      expect(await within(column("Active")).findByText("Drupal.org 100")).toBeInTheDocument();
      expect(await within(column("Active")).findByText("GitLab 300")).toBeInTheDocument();
      const drupalOrgQueries = fetch.mock.calls.filter(([url]) => url.includes("www.drupal.org"));
      expect(new URL(drupalOrgQueries[0][0]).searchParams.get("field_project[target_id][0]")).toBe("200");
    });

    it("doesn't query drupal.org when every project moved", async () => {
      const fetch = vi.fn(() => Promise.resolve(jsonResponse([workItem(300, "canvas", "active")])));
      vi.stubGlobal("fetch", fetch);
      const lists = LISTS.map((list) => ({ ...list, projects: [] }));

      render(<Board config={config(lists, ["project/canvas"])} filtersSlot={null} loadProjects={fetchProjectsWorkItems} />);

      expect(await within(column("Active")).findByText("GitLab 300")).toBeInTheDocument();
      expect(fetch.mock.calls.filter(([url]) => url.includes("www.drupal.org"))).toHaveLength(0);
    });

    it("doesn't load frozen drupal.org issues when filtering by a moved project", async () => {
      const fetch = vi.fn(() => Promise.resolve(jsonResponse([workItem(300, "canvas", "active")])));
      vi.stubGlobal("fetch", fetch);
      window.history.replaceState(null, "", "/my-projects?project=canvas");
      const lists = LISTS.map((list) => ({ ...list, projects: ["200"] }));

      render(<Board config={config(lists, ["project/canvas"])} filtersSlot={null} loadProjects={fetchProjectsWorkItems} />);

      expect(await within(column("Active")).findByText("GitLab 300")).toBeInTheDocument();
      expect(fetch.mock.calls.filter(([url]) => url.includes("www.drupal.org"))).toHaveLength(0);
      window.history.replaceState(null, "", "/");
    });

    it("counts with a plus when a project couldn't load", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn((url) =>
          Promise.resolve(
            url.includes("project%2Fbad")
              ? { ok: false, status: 429, headers: new Headers() }
              : jsonResponse([workItem(300, "canvas", "active")])
          )
        )
      );
      const lists = LISTS.map((list) => ({ ...list, projects: [] }));

      render(<Board config={config(lists, ["project/canvas", "project/bad"])} filtersSlot={null} loadProjects={fetchProjectsWorkItems} />);

      expect(await within(column("Active")).findByText("1+")).toBeInTheDocument();
    });
  });

  it("loads only GitLab for a label drupal.org has no tag for", async () => {
    const labelLists = LISTS.map((list) => ({ ...list, projects: [], tags: [] }));
    const fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse([
          {
            iid: 500,
            title: "Track product analytics",
            web_url: "https://git.drupalcode.org/project/drupal_cms/-/work_items/500",
            labels: ["cms::product-analytics", "state::active"],
            assignees: [],
          },
        ])
      )
    );
    vi.stubGlobal("fetch", fetch);
    render(
      <Board
        config={{ source: "drupalorg", gitlabProject: null, gitlabLabel: "cms::product-analytics", showProject: true, lists: labelLists }}
        filtersSlot={null}
      />
    );

    expect(await within(column("Active")).findByText("Track product analytics")).toBeInTheDocument();
    expect(within(column("Needs review")).getByText("Nothing here right now")).toBeInTheDocument();
    expect(fetch.mock.calls.map(([url]) => new URL(url).host)).toEqual(["git.drupalcode.org"]);
  });

  it("names each card's project on boards that span projects", async () => {
    const tagLists = LISTS.map((list) => ({ ...list, projects: [], tags: ["772"] }));
    const fetch = vi.fn((url) => {
      if (url.startsWith("https://git.drupalcode.org")) {
        return Promise.resolve(
          jsonResponse([
            {
              iid: 400,
              title: "GitLab 400",
              web_url: "https://git.drupalcode.org/project/canvas/-/work_items/400",
              labels: ["Novice", "state::needsReview"],
              assignees: [],
            },
          ])
        );
      }
      const status = new URL(url).searchParams.get("field_issue_status[value][0]");
      const list = status === "1" ? [{ ...ISSUES[0], url: "https://www.drupal.org/project/token/issues/101" }] : [];
      return Promise.resolve(jsonResponse({ list }));
    });
    vi.stubGlobal("fetch", fetch);
    render(
      <Board
        config={{ source: "drupalorg", gitlabProject: null, gitlabLabel: "Novice", showProject: true, lists: tagLists }}
        filtersSlot={null}
      />
    );

    expect(await within(column("Active")).findByText("token")).toBeInTheDocument();
    expect(await within(column("Needs review")).findByText("canvas")).toBeInTheDocument();
  });

  describe("Project filter", () => {
    const tagLists = LISTS.map((list) => ({ ...list, projects: [], tags: ["772"] }));
    const tagConfig = { source: "drupalorg", gitlabProject: null, gitlabLabel: "Novice", showProject: true, lists: tagLists };
    const doIssue = (nid, project, projectNid) => ({
      ...ISSUES[0],
      nid,
      title: `Drupal.org ${nid}`,
      url: `https://www.drupal.org/project/${project}/issues/${nid}`,
      field_project: { id: projectNid },
    });
    const workItem = (iid, project) => ({
      iid,
      title: `GitLab ${iid}`,
      web_url: `https://git.drupalcode.org/project/${project}/-/work_items/${iid}`,
      labels: ["Novice", "state::active"],
      assignees: [],
    });

    // Answers api-d7 project lookups and issue queries, and GitLab label queries.
    function tagFetch({ projects, issues, workItems }) {
      return vi.fn((url) => {
        if (url.startsWith("https://git.drupalcode.org")) {
          return Promise.resolve(jsonResponse(workItems));
        }
        const params = new URL(url).searchParams;
        const machineName = params.get("field_project_machine_name");
        if (machineName) {
          return Promise.resolve(jsonResponse({ list: projects[machineName] ? [{ nid: projects[machineName] }] : [] }));
        }
        if (params.get("field_issue_status[value][0]") !== "1") {
          return Promise.resolve(jsonResponse({ list: [] }));
        }
        const projectNid = params.get("field_project[target_id][0]");
        return Promise.resolve(
          jsonResponse({ list: issues.filter((issue) => !projectNid || issue.field_project.id === projectNid) })
        );
      });
    }

    it("lists every project on a tag board and queries drupal.org for the one picked", async () => {
      const fetch = tagFetch({
        projects: { webform: "7404" },
        issues: [doIssue("101", "webform", "7404"), doIssue("102", "pathauto", "17345")],
        workItems: [workItem(300, "canvas")],
      });
      vi.stubGlobal("fetch", fetch);
      render(<Board config={tagConfig} filtersSlot={null} />);

      expect(await within(column("Active")).findByText("Drupal.org 102")).toBeInTheDocument();
      const select = screen.getByRole("combobox", { name: "Project" });
      await waitFor(() =>
        expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual([
          "All",
          "canvas",
          "pathauto",
          "webform",
        ])
      );

      await userEvent.selectOptions(select, "webform");

      expect(await within(column("Active")).findByText("Drupal.org 101")).toBeInTheDocument();
      expect(within(column("Active")).queryByText("Drupal.org 102")).not.toBeInTheDocument();
      expect(within(column("Active")).queryByText("GitLab 300")).not.toBeInTheDocument();
      expect(fetch.mock.calls.some(([url]) => url.includes("field_project%5Btarget_id%5D%5B0%5D=7404"))).toBe(true);
      expect(window.location.search).toBe("?project=webform");
      // Every project stays pickable while one is picked.
      expect(within(select).getAllByRole("option")).toHaveLength(4);
    });

    it("skips drupal.org for a project from the URL that drupal.org doesn't have", async () => {
      window.history.replaceState(null, "", "/sprint/Novice?project=canvas_new");
      const fetch = tagFetch({
        projects: {},
        issues: [doIssue("102", "pathauto", "17345")],
        workItems: [workItem(300, "canvas_new"), workItem(301, "other")],
      });
      vi.stubGlobal("fetch", fetch);
      render(<Board config={tagConfig} filtersSlot={null} />);

      expect(await within(column("Active")).findByText("GitLab 300")).toBeInTheDocument();
      expect(within(column("Active")).queryByText("GitLab 301")).not.toBeInTheDocument();
      expect(within(column("Active")).queryByText("Drupal.org 102")).not.toBeInTheDocument();
      expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("canvas_new");
      expect(fetch.mock.calls.some(([url]) => url.includes("field_issue_status"))).toBe(false);
    });

    it("filters an issue collection by project", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(jsonResponse({ list: [doIssue("101", "webform", "7404"), doIssue("102", "pathauto", "17345")] }))
        )
      );
      render(
        <Board
          config={{ source: "drupalorg", gitlabProject: null, showProject: true, nids: ["101", "102"], lists: LISTS }}
          filtersSlot={null}
        />
      );

      expect(await within(column("Active")).findByText("Drupal.org 102")).toBeInTheDocument();
      // Projects join the filter after their issues render.
      await screen.findByRole("option", { name: "webform" });
      await userEvent.selectOptions(screen.getByRole("combobox", { name: "Project" }), "webform");

      expect(within(column("Active")).getByText("Drupal.org 101")).toBeInTheDocument();
      expect(within(column("Active")).queryByText("Drupal.org 102")).not.toBeInTheDocument();
    });

    it("isn't offered on a project board", async () => {
      window.history.replaceState(null, "", "/board/pathauto?project=token");
      vi.stubGlobal("fetch", vi.fn(drupalOrgFetch));
      render(<Board config={{ source: "drupalorg", gitlabProject: null, lists: LISTS }} filtersSlot={null} />);

      expect(await within(column("Active")).findByText("Bug in active")).toBeInTheDocument();
      expect(screen.queryByRole("combobox", { name: "Project" })).not.toBeInTheDocument();
      expect(window.location.search).toBe("");
    });
  });

  describe("Milestone filter", () => {
    const workItem = (iid, state, milestone) => ({
      iid,
      title: `GitLab ${iid}`,
      web_url: `https://git.drupalcode.org/project/tool/-/work_items/${iid}`,
      labels: [`state::${state}`],
      assignees: [],
      milestone: milestone ? { title: milestone } : null,
    });
    const config = { source: "gitlab", gitlabProject: "project/tool", lists: LISTS };

    it("lists a GitLab project's milestones and filters its work items", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(
            jsonResponse([
              workItem(1, "active", "1.10.0"),
              workItem(2, "active", "1.9.0"),
              workItem(3, "needsReview", "1.9.0"),
              workItem(4, "active", null),
            ])
          )
        )
      );
      render(<Board config={config} filtersSlot={null} />);
      expect(await within(column("Active")).findByText("GitLab 4")).toBeInTheDocument();

      const select = screen.getByRole("combobox", { name: "Milestone" });
      expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual([
        "Any",
        "1.9.0",
        "1.10.0",
      ]);
      await userEvent.selectOptions(select, "1.9.0");

      expect(within(column("Active")).getByText("GitLab 2")).toBeInTheDocument();
      expect(within(column("Active")).queryByText("GitLab 1")).not.toBeInTheDocument();
      expect(within(column("Active")).queryByText("GitLab 4")).not.toBeInTheDocument();
      expect(within(column("Needs review")).getByText("GitLab 3")).toBeInTheDocument();
      expect(window.location.search).toBe("?milestone=1.9.0");
    });

    it("shows everything closed in the milestone as Fixed, however long ago", async () => {
      const fixed = { title: "Fixed", tone: "fixed", statuses: ["2"], projects: [], tags: [], versions: [], component: null };
      const closed = (iid, closedAt, milestone, labels = []) => ({
        ...workItem(iid, "fixed", milestone),
        labels: [`state::fixed`, ...labels],
        state: "closed",
        closed_at: closedAt,
      });
      vi.stubGlobal(
        "fetch",
        vi.fn((url) => {
          const params = new URL(url).searchParams;
          if (params.get("state") === "opened") {
            return Promise.resolve(jsonResponse([workItem(1, "active", "1.9.0")]));
          }
          if (params.get("milestone") === "1.9.0") {
            return Promise.resolve(
              jsonResponse([
                closed(2, "2026-01-05T10:00:00Z", "1.9.0"),
                closed(3, "2026-01-06T10:00:00Z", "1.9.0", ["why::duplicate"]),
              ])
            );
          }
          // Recently closed.
          return Promise.resolve(jsonResponse([closed(4, new Date().toISOString(), "1.10.0")]));
        })
      );
      render(<Board config={{ ...config, lists: [...LISTS, fixed] }} filtersSlot={null} />);

      expect(await within(column("Fixed")).findByText("GitLab 4")).toBeInTheDocument();
      expect(within(column("Fixed")).queryByText("GitLab 2")).not.toBeInTheDocument();

      await userEvent.selectOptions(screen.getByRole("combobox", { name: "Milestone" }), "1.9.0");

      expect(await within(column("Fixed")).findByText("GitLab 2")).toBeInTheDocument();
      expect(within(column("Fixed")).queryByText("GitLab 3")).not.toBeInTheDocument();
      expect(within(column("Fixed")).queryByText("GitLab 4")).not.toBeInTheDocument();
      expect(within(column("Active")).getByText("GitLab 1")).toBeInTheDocument();
    });

    it("isn't offered when no work item has a milestone", async () => {
      vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse([workItem(4, "active", null)]))));
      render(<Board config={config} filtersSlot={null} />);

      expect(await within(column("Active")).findByText("GitLab 4")).toBeInTheDocument();
      expect(screen.queryByRole("combobox", { name: "Milestone" })).not.toBeInTheDocument();
    });

    it("isn't offered on a drupal.org board", async () => {
      window.history.replaceState(null, "", "/board/pathauto?milestone=1.0.0");
      vi.stubGlobal("fetch", vi.fn(drupalOrgFetch));
      render(<Board config={{ source: "drupalorg", gitlabProject: null, lists: LISTS }} filtersSlot={null} />);

      expect(await within(column("Active")).findByText("Bug in active")).toBeInTheDocument();
      expect(screen.queryByRole("combobox", { name: "Milestone" })).not.toBeInTheDocument();
      expect(window.location.search).toBe("");
    });

    it("keeps an embedded board to the milestone in its URL, without filters", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve(jsonResponse([workItem(1, "active", "Product analytics"), workItem(2, "active", null)])))
      );
      window.history.replaceState(null, "", "/board/drupal_cms/embed?milestone=Product%20analytics");
      render(<Board config={config} filtersSlot={null} embed />);

      expect(await within(column("Active")).findByText("GitLab 1")).toBeInTheDocument();
      expect(within(column("Active")).queryByText("GitLab 2")).not.toBeInTheDocument();
      expect(screen.queryByRole("search")).not.toBeInTheDocument();
    });
  });

  describe("Collapsing a column", () => {
    const config = { source: "drupalorg", gitlabProject: null, lists: LISTS };

    it("hides its cards, keeps its count, and remembers it for the board", async () => {
      vi.stubGlobal("fetch", vi.fn(drupalOrgFetch));
      const { unmount } = render(<Board config={config} filtersSlot={null} />);
      expect(await within(column("Active")).findByText("Bug in active")).toBeInTheDocument();

      const toggle = within(column("Active")).getByRole("button", { name: /^Active/ });
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      await userEvent.click(toggle);

      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(within(column("Active")).queryByText("Bug in active")).not.toBeInTheDocument();
      expect(within(column("Active")).getByText("2")).toBeInTheDocument();
      expect(within(column("Needs review")).getByText("Feature needing review")).toBeInTheDocument();

      // Reloading the board keeps it collapsed.
      unmount();
      render(<Board config={config} filtersSlot={null} />);
      expect(await within(column("Needs review")).findByText("Feature needing review")).toBeInTheDocument();
      expect(within(column("Active")).getByRole("button", { name: /^Active/ })).toHaveAttribute("aria-expanded", "false");
      expect(within(column("Active")).queryByText("Bug in active")).not.toBeInTheDocument();

      await userEvent.click(within(column("Active")).getByRole("button", { name: /^Active/ }));
      expect(within(column("Active")).getByText("Bug in active")).toBeInTheDocument();
      expect(window.localStorage.length).toBe(0);
    });

    it("keeps each board's columns separate", async () => {
      vi.stubGlobal("fetch", vi.fn(drupalOrgFetch));
      const { unmount } = render(<Board config={config} filtersSlot={null} />);
      await userEvent.click(within(column("Active")).getByRole("button", { name: /^Active/ }));
      unmount();

      window.history.replaceState(null, "", "/board/token");
      render(<Board config={config} filtersSlot={null} />);
      expect(await within(column("Active")).findByText("Bug in active")).toBeInTheDocument();
    });

    it("still collapses when storage is blocked", async () => {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new DOMException("Blocked", "SecurityError");
      });
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("Blocked", "SecurityError");
      });
      vi.stubGlobal("fetch", vi.fn(drupalOrgFetch));
      render(<Board config={config} filtersSlot={null} />);
      expect(await within(column("Active")).findByText("Bug in active")).toBeInTheDocument();

      await userEvent.click(within(column("Active")).getByRole("button", { name: /^Active/ }));
      expect(within(column("Active")).queryByText("Bug in active")).not.toBeInTheDocument();
    });
  });

  it("doesn't name the project on a project board", async () => {
    const issues = ISSUES.map((issue) => ({ ...issue, url: `https://www.drupal.org/project/pathauto/issues/${issue.nid}` }));
    vi.stubGlobal(
      "fetch",
      vi.fn((url) => {
        const status = new URL(url).searchParams.get("field_issue_status[value][0]");
        return Promise.resolve(jsonResponse({ list: issues.filter((issue) => issue.field_issue_status === status) }));
      })
    );
    render(<Board config={{ source: "drupalorg", gitlabProject: null, lists: LISTS }} filtersSlot={null} />);

    expect(await within(column("Active")).findByText("Bug in active")).toBeInTheDocument();
    expect(screen.queryByText("pathauto")).not.toBeInTheDocument();
  });

  it("renders the filters into the board shell's slot", async () => {
    vi.stubGlobal("fetch", vi.fn(drupalOrgFetch));
    const slot = document.createElement("div");
    document.body.append(slot);
    render(<Board config={{ source: "drupalorg", gitlabProject: null, lists: LISTS }} filtersSlot={slot} />);

    expect(within(slot).getByRole("search")).toBeInTheDocument();
    await screen.findByText("Feature needing review");
    slot.remove();
  });

  describe("Embed button", () => {
    function embedSlot() {
      const slot = document.createElement("span");
      slot.dataset.boardEmbed = "/board/pathauto/embed";
      slot.dataset.boardEmbedTitle = 'Pathauto "beta"';
      document.body.append(slot);
      return slot;
    }

    function stubClipboard(writeText) {
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    }

    afterEach(() => {
      delete navigator.clipboard;
      document.body.replaceChildren();
    });

    it("copies an iframe for the board with its filters", async () => {
      vi.stubGlobal("fetch", vi.fn(drupalOrgFetch));
      const writeText = vi.fn(() => Promise.resolve());
      stubClipboard(writeText);
      window.history.replaceState(null, "", "/board/pathauto?priority=major");
      const slot = embedSlot();
      render(<Board config={{ source: "drupalorg", gitlabProject: null, lists: LISTS }} filtersSlot={null} embedSlot={slot} />);

      fireEvent.click(within(slot).getByRole("button", { name: "Embed" }));
      expect(await within(slot).findByRole("button", { name: "Copied" })).toBeInTheDocument();
      expect(writeText).toHaveBeenCalledWith(
        `<iframe title="Pathauto &quot;beta&quot;" src="${window.location.origin}/board/pathauto/embed?priority=major" width="100%" height="600"></iframe>`
      );
      expect(within(slot).getByRole("status")).toHaveTextContent("Copied the embed code.");
    });

    it("shows the code to copy by hand when the browser won't copy it", async () => {
      vi.stubGlobal("fetch", vi.fn(drupalOrgFetch));
      stubClipboard(vi.fn(() => Promise.reject(new Error("Denied"))));
      const slot = embedSlot();
      render(<Board config={{ source: "drupalorg", gitlabProject: null, lists: LISTS }} filtersSlot={null} embedSlot={slot} />);

      fireEvent.click(within(slot).getByRole("button", { name: "Embed" }));
      const field = await within(slot).findByRole("textbox", { name: "Embed code" });
      expect(field.value).toContain(`src="${window.location.origin}/board/pathauto/embed"`);
      expect(field).toHaveFocus();
    });
  });

  describe("Roll for an issue", () => {
    it("carries the board's filters to the roulette", async () => {
      vi.stubGlobal("fetch", vi.fn(drupalOrgFetch));
      window.history.replaceState(null, "", "/board/pathauto?priority=major");
      const link = document.createElement("a");
      link.setAttribute("href", "/roulette?project=pathauto");
      render(<Board config={{ source: "drupalorg", gitlabProject: null, lists: LISTS }} filtersSlot={null} rouletteLink={link} />);

      expect(link.getAttribute("href")).toBe("/roulette?project=pathauto&priority=major");
      await userEvent.selectOptions(screen.getByRole("combobox", { name: "Type" }), "bug");
      expect(link.getAttribute("href")).toBe("/roulette?project=pathauto&type=bug&priority=major");
      await userEvent.selectOptions(screen.getByRole("combobox", { name: "Priority" }), "");
      expect(link.getAttribute("href")).toBe("/roulette?project=pathauto&type=bug");
    });

    it("keeps a project board's project and adds a tag board's Project filter", () => {
      const filters = { type: null, priority: null, project: null, milestone: "1.0.0-rc1", text: "" };
      expect(rouletteUrl("/roulette?project=tool", filters)).toBe("/roulette?project=tool&milestone=1.0.0-rc1");
      expect(rouletteUrl("/roulette?tag=Novice", { ...filters, milestone: null, project: "token" })).toBe(
        "/roulette?tag=Novice&project=token"
      );
      expect(rouletteUrl("/roulette?tag=Novice", { ...filters, milestone: null })).toBe("/roulette?tag=Novice");
    });
  });
});
