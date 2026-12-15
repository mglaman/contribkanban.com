import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import Column, { CollapsedColumns, useCollapsedColumns } from "./Column";
import EmbedButton, { embedCode } from "./EmbedButton";
import Filters, { byName } from "./Filters";
import { fetchIssuesByNid, fetchListIssues, fetchProjectNid } from "./drupalorg";
import { filterIds, issueProject, matchesText, readFilters, writeFilters } from "./filters";
import {
  fetchLabeledWorkItems,
  fetchMilestoneClosedWorkItems,
  fetchProjectBoardWorkItems,
  fetchWorkItemsByIid,
  filterIssues,
} from "./gitlab";

const LOADING = { state: "loading", issues: [], total: 0, partial: false };
const EMPTY = { ...LOADING, state: "ok" };

// Stable defaults, so an absent list doesn't reload the board on each render.
const NO_PROJECTS = [];
const NO_WORK_ITEMS = [];

const byPriority = (a, b) => Number(b.field_issue_priority) - Number(a.field_issue_priority);

export const inProject = (project) => (issue) => !project || issueProject(issue) === project;

/**
 * Loads a list's first page from drupal.org.
 *
 * Type, Priority, and Project go into the query, since a list only loads its
 * first page.
 *
 * @param {object} list The list from the board configuration.
 * @param {string|null} category
 * @param {string|null} priority
 * @param {string|null} [project] A project's node ID, replacing the list's.
 * @param {boolean} [enabled] Whether to load; false while a project is looked up.
 * @returns {{state: string, issues: object[], total: number, partial: boolean}}
 */
export function useListIssues(list, category, priority, project = null, enabled = true) {
  const key = `${category}:${priority}:${project}`;
  // Keyed by query so a changed filter shows loading, not the previous result.
  const [result, setResult] = useState({ key: null });

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    const controller = new AbortController();
    const resolve = (value) => {
      if (!controller.signal.aborted) {
        setResult({ key, ...value });
      }
    };
    fetchListIssues(list, { category, priority, project }, controller.signal)
      .then((data) => resolve({ state: "ok", ...data }))
      .catch(() => resolve({ ...LOADING, state: "error" }));
    return () => controller.abort();
  }, [list, key, category, priority, project, enabled]);

  return result.key === key ? result : LOADING;
}

/**
 * Looks up the node ID of the project filter on drupal.org.
 *
 * @param {string|null} project A project's machine name.
 * @returns {{state: string, nid: string|null}} A null `nid` once loaded means
 *   drupal.org has no such project.
 */
export function useProjectNid(project) {
  const [result, setResult] = useState({ project: null });
  useEffect(() => {
    if (!project) {
      return undefined;
    }
    let active = true;
    fetchProjectNid(project).then(
      (nid) => active && setResult({ project, state: "ok", nid }),
      () => active && setResult({ project, state: "error", nid: null })
    );
    return () => {
      active = false;
    };
  }, [project]);
  if (!project) {
    return { state: "ok", nid: null };
  }
  return result.project === project ? result : { state: "loading", nid: null };
}

/**
 * A list that queries drupal.org. The search text filters the loaded issues.
 */
function DrupalOrgColumn({ list, category, priority, text }) {
  const current = useListIssues(list, category, priority);
  const issues = current.issues.filter((issue) => matchesText(issue, text));
  return (
    <Column
      list={list}
      state={current.state}
      issues={issues}
      total={text ? issues.length : current.total}
      partial={!text && current.partial}
    />
  );
}

/**
 * Loads work items from GitLab once.
 *
 * @param {Function} load fetchProjectBoardWorkItems, fetchOpenWorkItems,
 *   fetchLabeledWorkItems, fetchProjectsWorkItems, or a milestone's loader.
 * @param {string|string[]} source The project path, label, or project paths to load.
 * @returns {{state: string, issues: object[], partial: boolean}}
 */
export function useWorkItems(load, source) {
  const [result, setResult] = useState(LOADING);
  useEffect(() => {
    // Boards that don't read GitLab pass no source.
    if (!source) {
      return undefined;
    }
    const controller = new AbortController();
    const resolve = (value) => {
      if (!controller.signal.aborted) {
        setResult(value);
      }
    };
    load(source, (issues, partial = false) => resolve({ state: "ok", issues, partial }), controller.signal).catch(() =>
      resolve({ ...LOADING, state: "error" })
    );
    return () => controller.abort();
  }, [load, source]);
  return result;
}

/**
 * Adds every closed work item in the milestone filter's milestone.
 *
 * A project board only loads work items that closed in the last two weeks,
 * so this shows everything done in a milestone, however long ago.
 *
 * @param {{state: string, issues: object[], partial: boolean}} workItems The
 *   board's work items.
 * @param {string|null} project The GitLab project path.
 * @param {string|null} milestone The milestone's title.
 * @returns {{state: string, issues: object[], partial: boolean}}
 */
export function useMilestoneWorkItems(workItems, project, milestone) {
  const load = useCallback(
    (title, onPage, signal) => fetchMilestoneClosedWorkItems(project, title, onPage, signal),
    [project]
  );
  const closed = useWorkItems(load, project && milestone ? milestone : null);
  return useMemo(() => {
    if (!project || !milestone) {
      return workItems;
    }
    // The board's recently closed work items can be in the milestone too.
    const nids = new Set(workItems.issues.map((issue) => issue.nid));
    const issues = workItems.issues.concat(closed.issues.filter((issue) => !nids.has(issue.nid)));
    const states = [workItems.state, closed.state];
    const state = states.includes("error") ? "error" : states.includes("loading") ? "loading" : "ok";
    return { ...workItems, state, issues };
  }, [workItems, closed, project, milestone]);
}

/**
 * Every list on a board that reads GitLab, sharing one load.
 */
function GitLabColumns({ workItems, lists, category, priority, milestone, text }) {
  return lists.map((list, index) => {
    const issues = filterIssues(workItems.issues, {
      statuses: list.statuses,
      category,
      priority,
      version: list.versions,
      milestone,
    }).filter((issue) => matchesText(issue, text));
    return (
      <Column
        key={index}
        list={list}
        state={workItems.state}
        issues={issues}
        total={issues.length}
        partial={false}
      />
    );
  });
}

/**
 * A list on a board spanning projects: drupal.org issues merged with GitLab
 * work items.
 *
 * Projects that moved to GitLab leave their issues on drupal.org, frozen, so
 * those come from GitLab only. Drupal lists the moved projects.
 *
 * The Project filter queries drupal.org by the project's node ID, and filters
 * the loaded work items by the project in their URL.
 */
function SpanningColumn({ list, workItems, movedProjects, category, priority, project, projectNid, text, showProject, onIssues }) {
  // A GitLab label's board has no drupal.org tag, a viewer whose projects all
  // moved has none on drupal.org, and a project drupal.org doesn't know has no
  // drupal.org issues to load. An empty query would match every issue.
  const onDrupalOrg = list.tags.length > 0 || list.projects.length > 0;
  const enabled = onDrupalOrg && (!project || projectNid.nid !== null);
  const loaded = useListIssues(list, category, priority, projectNid.nid, enabled);
  const drupalorg = enabled
    ? loaded
    : !onDrupalOrg || projectNid.state === "ok"
      ? EMPTY
      : { ...LOADING, state: projectNid.state };
  useEffect(() => {
    onIssues(drupalorg.issues.filter((issue) => !movedProjects.has(issue.field_project?.id)));
  }, [drupalorg.issues, movedProjects, onIssues]);
  const gitlab = filterIssues(workItems.issues, {
    statuses: list.statuses,
    category,
    priority,
    version: list.versions,
  }).filter(inProject(project));
  const gitlabNids = new Set(gitlab.map((issue) => issue.nid));
  const fromDrupalOrg = drupalorg.issues.filter(
    (issue) => !gitlabNids.has(issue.nid) && !movedProjects.has(issue.field_project?.id)
  );
  const issues = gitlab
    .concat(fromDrupalOrg)
    .sort(byPriority)
    .filter((issue) => matchesText(issue, text));
  const states = [drupalorg.state, workItems.state];
  const state = states.includes("error") ? "error" : states.includes("loading") ? "loading" : "ok";
  const total = gitlab.length + drupalorg.total - (drupalorg.issues.length - fromDrupalOrg.length);
  return (
    <Column
      list={list}
      state={state}
      issues={issues}
      total={text ? issues.length : total}
      partial={!text && (drupalorg.partial || workItems.partial)}
      showProject={showProject}
    />
  );
}

/**
 * Every list on a tag board or My projects, sharing one load of work items.
 *
 * With a list of projects as the source, the Project filter can name one that
 * moved to GitLab. Its drupal.org issues are frozen, so they don't load.
 */
function SpanningColumns({ load, source, movedProjects, lists, category, priority, project, text, showProject, onIssues }) {
  const workItems = useWorkItems(load, source);
  const moved = useMemo(() => new Set(movedProjects.map(String)), [movedProjects]);
  const onGitLab = Array.isArray(source) && source.includes(`project/${project}`);
  const projectNid = useProjectNid(onGitLab ? null : project);
  useEffect(() => {
    onIssues(workItems.issues);
  }, [workItems.issues, onIssues]);
  return lists.map((list, index) => (
    <SpanningColumn
      key={index}
      list={list}
      workItems={workItems}
      movedProjects={moved}
      category={category}
      priority={priority}
      project={project}
      projectNid={projectNid}
      text={text}
      showProject={showProject}
      onIssues={onIssues}
    />
  ));
}

// A drupal.org issue URL names its project, which is also its GitLab path.
const ISSUE_PROJECT = /^https:\/\/www\.drupal\.org\/project\/([^/]+)\/issues\//;

/**
 * Replaces issues from projects that moved to GitLab with their work items.
 *
 * Drupal.org keeps moved issues frozen, and each keeps its node ID as its
 * IID. A project that GitLab can't answer for keeps its drupal.org copies.
 *
 * @param {object[]} issues Issues from drupal.org.
 * @param {Set<string>} movedProjects Node IDs of projects on GitLab.
 * @param {AbortSignal} signal
 * @returns {Promise<object[]>}
 */
export async function withGitLabWorkItems(issues, movedProjects, signal) {
  const iidsByProject = new Map();
  for (const issue of issues) {
    const match = ISSUE_PROJECT.exec(issue.url ?? "");
    if (match && movedProjects.has(issue.field_project?.id)) {
      const path = `project/${match[1]}`;
      iidsByProject.set(path, [...(iidsByProject.get(path) ?? []), issue.nid]);
    }
  }
  const workItems = await Promise.all(
    [...iidsByProject].map(([path, iids]) => fetchWorkItemsByIid(path, iids, signal).catch(() => []))
  );
  const byNid = new Map(workItems.flat().map((issue) => [issue.nid, issue]));
  return issues.map((issue) => byNid.get(issue.nid) ?? issue).sort(byPriority);
}

/**
 * Fetches work items by IID, one request per project.
 *
 * @param {{path: string, iid: string}[]} workItems
 * @param {AbortSignal} signal
 * @returns {Promise<object[]>}
 */
async function fetchWorkItems(workItems, signal) {
  const iidsByProject = new Map();
  for (const { path, iid } of workItems) {
    iidsByProject.set(path, [...(iidsByProject.get(path) ?? []), iid]);
  }
  const issues = await Promise.all(
    [...iidsByProject].map(([path, iids]) => fetchWorkItemsByIid(path, iids, signal))
  );
  return issues.flat();
}

/**
 * Loads an issue collection's issues once.
 *
 * @param {string[]} nids Drupal.org issue node IDs.
 * @param {{path: string, iid: string}[]} workItems GitLab work items.
 * @param {Set<string>} movedProjects Node IDs of projects on GitLab.
 * @returns {{state: string, issues: object[]}}
 */
function useCollection(nids, workItems, movedProjects) {
  const [result, setResult] = useState(LOADING);
  useEffect(() => {
    if (nids.length === 0 && workItems.length === 0) {
      setResult({ ...LOADING, state: "ok" });
      return undefined;
    }
    const controller = new AbortController();
    const resolve = (value) => {
      if (!controller.signal.aborted) {
        setResult(value);
      }
    };
    const fromDrupalOrg = nids.length
      ? fetchIssuesByNid(nids, controller.signal).then((issues) =>
          withGitLabWorkItems(issues, movedProjects, controller.signal)
        )
      : Promise.resolve([]);
    Promise.all([fromDrupalOrg, fetchWorkItems(workItems, controller.signal)])
      .then(([issues, gitlab]) => {
        // A moved drupal.org issue and its work item can both be listed.
        const byUrl = new Map(issues.concat(gitlab).map((issue) => [issue.url, issue]));
        resolve({ state: "ok", issues: [...byUrl.values()].sort(byPriority) });
      })
      .catch(() => resolve({ ...LOADING, state: "error" }));
    return () => controller.abort();
  }, [nids, workItems, movedProjects]);
  return result;
}

/**
 * Every list on an issue collection, sharing one load.
 */
function CollectionColumns({ nids, workItems, movedProjects, lists, category, priority, project, text, showProject, onIssues }) {
  const moved = useMemo(() => new Set(movedProjects.map(String)), [movedProjects]);
  const collection = useCollection(nids, workItems, moved);
  useEffect(() => {
    onIssues(collection.issues);
  }, [collection.issues, onIssues]);
  return lists.map((list, index) => {
    const issues = collection.issues.filter(
      (issue) =>
        list.statuses.includes(issue.field_issue_status) &&
        (!category || issue.field_issue_category === category) &&
        (!priority || issue.field_issue_priority === priority) &&
        inProject(project)(issue) &&
        matchesText(issue, text)
    );
    return (
      <Column
        key={index}
        list={list}
        state={collection.state}
        issues={issues}
        total={issues.length}
        partial={false}
        showProject={showProject}
      />
    );
  });
}

/**
 * Collects the projects of every issue the board has loaded.
 *
 * Projects stay once seen, so filtering by one keeps the others to pick.
 *
 * @param {string[]} [known] Projects to offer before any of their issues load.
 *   A list only loads its first page from drupal.org, so a project's issues
 *   might never load unless it's picked.
 * @returns {{names: string[], add: (issues: object[]) => void}}
 */
export function useProjects(known = NO_PROJECTS) {
  const [names, setNames] = useState(() => new Set(known));
  const add = useCallback((issues) => {
    setNames((previous) => {
      let next = previous;
      for (const issue of issues) {
        const name = issueProject(issue);
        if (name && !next.has(name)) {
          next = next === previous ? new Set(previous) : next;
          next.add(name);
        }
      }
      return next;
    });
  }, []);
  return { names: useMemo(() => [...names].sort(), [names]), add };
}

/**
 * Adds a board's filters to its roulette URL.
 *
 * A project board's roulette URL names the project, which the filters must
 * keep; a tag board's names the tag, and its Project filter narrows it.
 *
 * @param {string} base The roulette URL, like `/roulette?project=tool`.
 * @param {object} filters The board's filters.
 * @returns {string}
 */
export function rouletteUrl(base, filters) {
  const [path, search = ""] = base.split("?");
  const project = filters.project ?? new URLSearchParams(search).get("project");
  const query = writeFilters({ ...filters, project }, search);
  return query ? `${path}?${query}` : path;
}

/**
 * The board island.
 *
 * @param {object} props
 * @param {object} props.config The board configuration from the board shell.
 * @param {Element|null} props.filtersSlot Where the board shell wants the filters.
 * @param {Element|null} [props.rouletteLink] The board shell's "Roll for an
 *   issue" link, which gets the filters too.
 * @param {boolean} [props.embed] Whether the board is embedded on another
 *   site. Embedded boards keep the filters in their URL but don't show them.
 * @param {HTMLElement|null} [props.embedSlot] Where the board shell wants the
 *   Embed button, with the embed path and board title in its data attributes.
 * @param {Function} [props.loadProjects] Loads the work items of the projects
 *   in `config.gitlabProjects`, with the viewer's token.
 */
function Board({ config, filtersSlot, rouletteLink = null, embed = false, embedSlot = null, loadProjects = null }) {
  const showProject = config.showProject ?? false;
  const gitlabProject = config.source === "gitlab" ? config.gitlabProject : null;
  const [filters, setFilters] = useState(() => {
    const read = readFilters(window.location.search);
    // Only boards that span projects filter by project, and only GitLab
    // project boards by milestone.
    return { ...read, project: showProject ? read.project : null, milestone: gitlabProject ? read.milestone : null };
  });
  const projects = useProjects(config.projectNames);
  const boardWorkItems = useWorkItems(fetchProjectBoardWorkItems, gitlabProject);
  const workItems = useMilestoneWorkItems(boardWorkItems, gitlabProject, filters.milestone);
  const milestones = useMemo(
    () =>
      [...new Set(workItems.issues.map((issue) => issue.milestone).filter(Boolean))].sort(byName),
    [workItems.issues]
  );
  const collapsedColumns = useCollapsedColumns(window.location.pathname);
  // The link's URL from Drupal, before any filters.
  const [rouletteBase] = useState(() => rouletteLink?.getAttribute("href") ?? null);

  // Filters live in the URL, so a filtered board can be shared.
  useEffect(() => {
    const query = writeFilters(filters, window.location.search);
    const url = `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`;
    window.history.replaceState(window.history.state, "", url);
  }, [filters]);

  // The roulette rolls within the board's filters. The link lives outside the
  // island, in the board shell's header.
  useEffect(() => {
    if (rouletteLink && rouletteBase) {
      rouletteLink.setAttribute("href", rouletteUrl(rouletteBase, filters));
    }
  }, [rouletteLink, rouletteBase, filters]);

  const { category, priority } = filterIds(filters);
  const toolbar = (
    <Filters
      filters={filters}
      onChange={setFilters}
      projects={showProject ? projects.names : null}
      milestones={gitlabProject ? milestones : null}
    />
  );
  return (
    <>
      {embed ? null : filtersSlot ? createPortal(toolbar, filtersSlot) : toolbar}
      {embedSlot
        ? createPortal(
            <EmbedButton code={embedCode(embedSlot.dataset.boardEmbed, embedSlot.dataset.boardEmbedTitle ?? "", filters)} />,
            embedSlot
          )
        : null}
      <CollapsedColumns.Provider value={collapsedColumns}>
        {config.nids ? (
          <CollectionColumns
            nids={config.nids}
            workItems={config.workItems ?? NO_WORK_ITEMS}
            movedProjects={config.movedProjects ?? NO_PROJECTS}
            lists={config.lists}
            category={category}
            priority={priority}
            project={filters.project}
            text={filters.text}
            showProject={showProject}
            onIssues={projects.add}
          />
        ) : config.gitlabLabel || config.gitlabProjects ? (
          <SpanningColumns
            load={config.gitlabLabel ? fetchLabeledWorkItems : loadProjects}
            source={config.gitlabLabel || config.gitlabProjects}
            movedProjects={config.movedProjects ?? NO_PROJECTS}
            lists={config.lists}
            category={category}
            priority={priority}
            project={filters.project}
            text={filters.text}
            showProject={showProject}
            onIssues={projects.add}
          />
        ) : config.source === "gitlab" ? (
          <GitLabColumns
            workItems={workItems}
            lists={config.lists}
            category={category}
            priority={priority}
            milestone={filters.milestone}
            text={filters.text}
          />
        ) : (
          config.lists.map((list, index) => (
            <DrupalOrgColumn
              key={index}
              list={list}
              category={category}
              priority={priority}
              text={filters.text}
            />
          ))
        )}
      </CollapsedColumns.Provider>
    </>
  );
}
export default Board;
