// The menu of the documentation website. packages/testkit/src/docs.test.ts checks that every page of docs/ is in it or
// in `notBuilt`, and that every entry has its page. A link is the path of the Markdown file without ".md".
export type Entry = { text: string; link: string };
export type Group = { text: string; items: Entry[]; collapsed?: boolean };

// Pages that are not on the website. A link to them goes to GitHub.
export const notBuilt = [/^reports\//];

// docs/README.md is the list of all pages on GitHub.
export const overview = "/overview";

export const menu: Group[] = [
  {
    text: "Get started",
    items: [
      { text: "Quick start", link: "/guides/quick-start" },
      { text: "Install with Docker", link: "/guides/docker" },
      { text: "Is BRT for you?", link: "/is-brt-for-you" },
      { text: "Concepts", link: "/concepts" },
      { text: "Compared with other tools", link: "/comparison" },
      { text: "Roadmap", link: "/roadmap" },
      { text: "What is new", link: "/whats-new" },
      { text: "All pages", link: overview },
    ],
  },
  {
    text: "Daily work",
    items: [
      { text: "Ticket runs", link: "/guides/ticket-runs" },
      { text: "Schedules", link: "/guides/schedules" },
      { text: "Evaluate a run", link: "/guides/evaluate-a-run" },
      { text: "Approve a plan first", link: "/guides/plan-first" },
      { text: "A typed task, without GitHub", link: "/guides/typed-task" },
      { text: "A harder example", link: "/examples/retry-failed-payments" },
      { text: "Workspace runs", link: "/guides/workspace-runs" },
      { text: "Presets", link: "/guides/presets" },
      { text: "Projects", link: "/guides/projects" },
      { text: "Memory", link: "/guides/memory" },
      { text: "Suggestions", link: "/guides/suggestions" },
      { text: "Terminal sessions", link: "/guides/terminal-sessions" },
      { text: "Start a new application", link: "/guides/new-application" },
    ],
  },
  {
    text: "Automatic delivery",
    items: [{ text: "Automatic delivery", link: "/guides/automatic-delivery" }],
  },
  {
    text: "Set up and operate",
    items: [
      { text: "Set up for a team", link: "/guides/team" },
      { text: "Deploy the orchestrator", link: "/guides/deploy-orchestrator" },
      { text: "Add a worker", link: "/guides/add-a-worker" },
      { text: "Runner image", link: "/guides/runner-image" },
      { text: "Other coding agents", link: "/guides/coding-agents" },
      { text: "Jira, and GitLab (not ready)", link: "/guides/gitlab-jira" },
      { text: "Gates from a template", link: "/guides/gates-from-a-template" },
      { text: "Users and logins", link: "/guides/users" },
      { text: "Ask BRT from Claude Code", link: "/guides/claude-code" },
      { text: "Upgrade", link: "/guides/upgrading" },
      { text: "Troubleshooting", link: "/guides/troubleshooting" },
    ],
  },
  {
    text: "Reference",
    items: [
      { text: "Configuration", link: "/reference/configuration" },
      { text: "Command line", link: "/reference/cli" },
      { text: "Workspace kit files", link: "/reference/workspace-kit" },
      { text: "HTTP API", link: "/reference/rest-api" },
      { text: "Events", link: "/reference/events" },
      { text: "Security model", link: "/reference/security" },
      { text: "Memory nodes", link: "/reference/memory" },
    ],
  },
  {
    text: "Architecture",
    collapsed: true,
    items: [
      { text: "Overview", link: "/architecture" },
      { text: "Protocol between server and runner", link: "/architecture/protocol" },
      { text: "Claude Code sessions", link: "/architecture/sessions" },
      { text: "Other coding agents", link: "/architecture/coding-agents" },
      { text: "Machines and the queue", link: "/architecture/fleet" },
      { text: "Pipeline of a ticket run", link: "/architecture/run-pipeline" },
      { text: "What the server knows", link: "/architecture/trust" },
      { text: "Sandbox and policy", link: "/architecture/sandbox" },
      { text: "Environment of commands", link: "/architecture/environment" },
      { text: "Forge and tracker", link: "/architecture/forge-and-tracker" },
      { text: "Workspace runs", link: "/architecture/workspace-runs" },
      { text: "Automatic delivery", link: "/architecture/automatic-delivery" },
      { text: "Merge step and revert", link: "/architecture/merge-and-revert" },
      { text: "Projects and presets", link: "/architecture/projects" },
      { text: "Login and users", link: "/architecture/users" },
      { text: "Terminal sessions", link: "/architecture/terminal-sessions" },
      { text: "Web UI and interfaces", link: "/architecture/web-ui" },
    ],
  },
  {
    text: "Development",
    collapsed: true,
    items: [
      { text: "Contributing", link: "/development/contributing" },
      { text: "Work on the web UI", link: "/development/web-ui-dev" },
      { text: "Design of the web UI", link: "/development/ui-design" },
      { text: "The website", link: "/development/website" },
      { text: "The public repository", link: "/development/public-repo" },
    ],
  },
];
