import {
  AUTO_DELIVERY_LIMITS,
  settingsVersion,
  type DeleteProjectRequest,
  type Project,
  type ProjectBinding,
  type ProjectBindingCandidate,
  type RemoveProjectMemberRequest,
  type SetProjectDeliveryEnabledRequest,
  type Settings,
} from "@brt/protocol";
import type { Auth } from "../access/auth.ts";
import { NEEDS_LOGIN } from "./auto-delivery.ts";
import { HttpError } from "../http-error.ts";
import type { Orchestrator } from "../orchestrator/orchestrator.ts";
import type { AutoDeliveryWho as Who } from "../store/store.ts";

// The project level of automatic delivery: its switch, and the two changes of a project that can make a delivery less
// strict. Who comes only from request-login.ts, from an HTTP request of a person.
export class ProjectDelivery {
  readonly #orchestrator: Orchestrator;
  readonly #auth: Auth;

  constructor(orchestrator: Orchestrator, auth: Auth) {
    this.#orchestrator = orchestrator;
    this.#auth = auth;
  }

  // The members switching on would bind now. The person sees them and sends `bind` back.
  candidate(id: string): ProjectBindingCandidate {
    const project = this.#project(id);
    const base = { scope: "project" as const, id, name: project.name };
    if (project.repos.length + project.workspaces.length === 0) return { ...base, bind: null, problem: `the project ${project.name} has no repo and no workspace` };
    return { ...base, bind: { repos: project.repos, workspaces: project.workspaces } };
  }

  // Switching off needs nothing and removes the binding.
  setEnabled(who: Who, id: string, request: SetProjectDeliveryEnabledRequest): void {
    const { name } = this.#project(id);
    if (request.enabled) {
      if (!this.#auth.required) throw new HttpError(409, NEEDS_LOGIN);
      if (request.confirm !== name) throw new HttpError(400, `type the project name “${name}” again in confirm to switch automatic delivery on`);
      if (who.actor.name === undefined) throw new HttpError(400, "give your name to switch automatic delivery on");
      if (request.if_changed_at === undefined) throw new HttpError(400, "give if_changed_at: the changed_at you read, or null when there was no entry");
    }
    this.#orchestrator.store.setAutoDeliveryField(who.person, who.actor, { scope: "project", name: id }, "enabled", request.enabled, (stored) => {
      if (!request.enabled) return { binding: null };
      if ((stored?.changed_at ?? null) !== request.if_changed_at) throw new HttpError(409, "the setting changed since you read it; reload and try again");
      if (request.bind === undefined) throw new HttpError(400, "give bind: the bind of GET /api/auto-delivery/projects/:id/binding, as you read it");
      return { binding: this.#confirmed(id, request.bind) };
    });
    this.#orchestrator.reloadSettings();
  }

  removeMember(who: Who, id: string, request: RemoveProjectMemberRequest): Settings {
    this.#requireLogin();
    const member = request.repo !== undefined ? { repo: request.repo } : { workspace: request.workspace as string };
    const name = request.repo ?? (request.workspace as string);
    if (request.confirm !== name) throw new HttpError(400, `type the name “${name}” again in confirm to remove it from the project`);
    const { name: projectName } = this.#project(id);
    this.#orchestrator.store.removeProjectMember(who.person, who.actor, id, member, (settings) => {
      const project = this.#current(settings, id, request.version);
      if (!("repo" in member ? project.repos : project.workspaces).includes(name)) throw new HttpError(404, `${name} is not in the project ${projectName}`);
    });
    return this.#orchestrator.reloadSettings();
  }

  deleteProject(who: Who, id: string, request: DeleteProjectRequest): Settings {
    this.#requireLogin();
    this.#project(id);
    this.#orchestrator.store.deleteProject(who.person, who.actor, id, (settings) => {
      const { name } = this.#current(settings, id, request.version);
      if (request.confirm !== name) throw new HttpError(400, `type the project name “${name}” again in confirm to delete it`);
    });
    return this.#orchestrator.reloadSettings();
  }

  // Without the login every entry counts as off, so nobody sees the effect of the change; it would show later.
  #requireLogin(): void {
    if (!this.#auth.required) throw new HttpError(409, "this change can make automatic delivery less strict, so it needs the login: the server runs with BRT_AUTH=off");
  }

  #project(id: string, settings: Settings = this.#orchestrator.settings): Project {
    const project = settings.projects?.find((p) => p.id === id);
    if (project === undefined) throw new HttpError(404, `no project has the id ${id.slice(0, AUTO_DELIVERY_LIMITS.name)}`);
    return project;
  }

  #current(settings: Settings, id: string, version: number): Project {
    if (settingsVersion(settings) !== version) throw new HttpError(409, "another save changed the settings first; reload them and make your change again");
    return this.#project(id, settings);
  }

  #confirmed(id: string, seen: ProjectBinding): ProjectBinding {
    const now = this.candidate(id);
    if (now.bind === null) throw new HttpError(409, now.problem ?? "nothing can be bound");
    const same = (a: readonly string[], b: readonly string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    if (!same(seen.repos, now.bind.repos) || !same(seen.workspaces, now.bind.workspaces)) {
      throw new HttpError(409, "the members of the project changed since you read them; reload, check them and try again");
    }
    return now.bind;
  }
}
