/**
 * A stateful GitHub stand-in for one repository's collaborators and invitations (#2196).
 *
 * Bun.serve on 127.0.0.1, reached only through `NEMAR_GITHUB_API_URL`. It keeps what GitHub would
 * keep (accounts, direct collaborators, repository invitations, the organization's owners) and
 * answers the endpoints the collaborator grant, its reconcile and its removal use, so a test can arrange a state, call the real route, and then read both
 * what the route was told and what it asked for.
 *
 * `collaborators(repo)` and `invitations(repo)` return the stored entries themselves, so a test can
 * damage one (remove a field, null the invitee) and the list then serves it as damaged.
 *
 * It is deliberately the STRICT reading of what GitHub has not been measured to do: a PUT for a
 * login whose invitation has expired is refused (422) until that invitation is deleted, and a PUT
 * for a login with an open invitation answers 201 with that same invitation and sends nothing new.
 * The production code may depend on neither; it reads, acts, and reads back.
 *
 * Nothing here names a real repository or a login GitHub could issue: callers pass a fixture
 * dataset id and logins ending in a hyphen.
 */

export interface StandInInvitation {
  id: number;
  invitee: { login: string; id: number };
  created_at: string;
  expired: boolean;
  permissions: string;
}

export interface StandInCollaborator {
  login: string;
  id: number;
  role_name: string;
}

/** How the stand-in answers `PUT /collaborators/LOGIN`. */
export type PutBehavior =
  /** As GitHub does: 404 for an unknown login, 204 for a collaborator, 201 with a new invitation. */
  | { kind: "real" }
  /** Refuse with this status and body; nothing is created. */
  | { kind: "refuse"; status: number; body?: unknown }
  /** Answer 201 with an invitation body and keep nothing: the lists show no trace of it. */
  | { kind: "created_but_nothing_kept" }
  /** Create the invitation as GitHub does, then answer with this status: the answer was lost. */
  | { kind: "keep_then_fail"; status: number };

export interface RecordedRequest {
  method: string;
  /** Path and query, as received. */
  path: string;
  body?: unknown;
}

export interface CollaboratorStandIn {
  url: string;
  stop(): void;
  /** Forget every account, collaborator, invitation, recorded request and arranged failure. */
  reset(): void;
  requests: RecordedRequest[];
  /** Recorded requests that were not a GET. */
  writes(): RecordedRequest[];
  addUser(login: string, id: number): void;
  /** Change the login of an existing account, as a GitHub rename does (same id). */
  renameUser(from: string, to: string): void;
  addCollaborator(repo: string, login: string, roleName?: string): void;
  addInvitation(
    repo: string,
    login: string,
    opts?: { expired?: boolean; createdAt?: string; permissions?: string },
  ): number;
  collaborators(repo: string): StandInCollaborator[];
  invitations(repo: string): StandInInvitation[];
  /** Make an existing account an owner of the organization (`GET /orgs/ORG/members?role=admin`). */
  addOrgOwner(login: string): void;
  put: PutBehavior;
  /** A status to refuse a permission PATCH with; the invitation stays as it was. */
  patchStatus?: number;
  /** A status to answer a whole list with, instead of the list. `owners` is the organization's. */
  listStatus: { collaborators?: number; invitations?: number; owners?: number };
  /**
   * Answer page 1 of this list and fail every later page with 502: a list that is cut before its
   * last page.
   */
  cutAfterFirstPage: { collaborators?: boolean; invitations?: boolean };
  /** Answer page 1 of this list and never answer a later page (the caller's timeout ends it). */
  hangAfterFirstPage: { collaborators?: boolean; invitations?: boolean };
  /** Answer this list with 200 and a body that is not JSON. */
  garble: { collaborators?: boolean; invitations?: boolean };
  /** A status to refuse `DELETE /invitations/ID` with; the invitation stays. */
  deleteStatus?: number;
  /** Answer every request with this status, whatever it is: GitHub is down. */
  failEverything?: number;
  /** Headers sent with a `failEverything` answer, such as `retry-after` for a rate limit. */
  failHeaders?: Record<string, string>;
  /** A status to answer `GET /user/ID` with, instead of the account. */
  userByIdStatus?: number;
  /** Repositories GitHub no longer has: everything under them, and they themselves, answer 404. */
  goneRepos: Set<string>;
  /** Forget an account, as GitHub does when one is deleted. */
  removeUser(login: string): void;
  /**
   * Answer this many more requests, then answer none: every later request waits until its caller
   * gives up. GitHub stopped answering in the middle of a call.
   */
  hangAfter?: number;
  /** Called with each request as it arrives; the request is answered after it settles. */
  onRequest?: (request: RecordedRequest) => void | Promise<void>;
  /** Wait this long before answering each request: a slow GitHub. */
  delayMs: number;
  /** Answer this many of the next requests with 401, whatever they are, then answer normally. */
  unauthorized: number;
  /**
   * Hold every PUT until this many have arrived, then answer them in turn: two calls that both
   * read the repository before either invitation exists.
   */
  putBarrier?: number;
  /**
   * Put `count` invitations for other accounts (filler logins, ids from 500000) in front of the
   * repository's invitations, so that what was already there moves to a later page.
   */
  fillInvitations(repo: string, count: number): void;
}

const ORG = "nemarDatasets";

export function startCollaboratorStandIn(token: string): CollaboratorStandIn {
  let users = new Map<string, number>();
  let collaborators = new Map<string, StandInCollaborator[]>();
  let invitations = new Map<string, StandInInvitation[]>();
  let owners: Array<{ login: string; id: number }> = [];
  let nextInvitationId = 7_000;
  let heldPuts: Array<() => void> = [];

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const findLogin = (login: string): [string, number] | undefined => {
    for (const [l, id] of users) if (l.toLowerCase() === login.toLowerCase()) return [l, id];
    return undefined;
  };
  const list = <T>(map: Map<string, T[]>, repo: string): T[] => {
    let items = map.get(repo);
    if (!items) {
      items = [];
      map.set(repo, items);
    }
    return items;
  };
  const page = <T>(items: T[], url: URL): T[] => {
    const perPage = Number(url.searchParams.get("per_page") ?? "30");
    const n = Number(url.searchParams.get("page") ?? "1");
    return items.slice((n - 1) * perPage, n * perPage);
  };

  const standIn: CollaboratorStandIn = {
    url: "",
    stop: () => server.stop(true),
    reset() {
      users = new Map();
      collaborators = new Map();
      invitations = new Map();
      owners = [];
      standIn.requests.length = 0;
      standIn.put = { kind: "real" };
      standIn.patchStatus = undefined;
      standIn.listStatus = {};
      standIn.cutAfterFirstPage = {};
      standIn.hangAfterFirstPage = {};
      standIn.garble = {};
      standIn.deleteStatus = undefined;
      standIn.failEverything = undefined;
      standIn.failHeaders = undefined;
      standIn.userByIdStatus = undefined;
      standIn.goneRepos = new Set();
      standIn.hangAfter = undefined;
      standIn.onRequest = undefined;
      standIn.unauthorized = 0;
      standIn.delayMs = 0;
      standIn.putBarrier = undefined;
      heldPuts = [];
    },
    requests: [],
    writes: () => standIn.requests.filter((r) => r.method !== "GET"),
    addUser(login, id) {
      users.set(login, id);
    },
    goneRepos: new Set(),
    removeUser(login) {
      const found = findLogin(login);
      if (found) users.delete(found[0]);
    },
    renameUser(from, to) {
      const found = findLogin(from);
      if (!found) throw new Error(`stand-in: no account ${from}`);
      users.delete(found[0]);
      users.set(to, found[1]);
      for (const items of collaborators.values())
        for (const c of items) if (c.id === found[1]) c.login = to;
      for (const items of invitations.values())
        for (const i of items) if (i.invitee.id === found[1]) i.invitee.login = to;
    },
    addCollaborator(repo, login, roleName = "write") {
      const found = findLogin(login);
      if (!found) throw new Error(`stand-in: no account ${login}`);
      list(collaborators, repo).push({ login: found[0], id: found[1], role_name: roleName });
    },
    addInvitation(repo, login, opts = {}) {
      const found = findLogin(login);
      if (!found) throw new Error(`stand-in: no account ${login}`);
      const id = nextInvitationId++;
      list(invitations, repo).push({
        id,
        invitee: { login: found[0], id: found[1] },
        created_at: opts.createdAt ?? "2026-11-01T00:00:00Z",
        expired: opts.expired ?? false,
        permissions: opts.permissions ?? "write",
      });
      return id;
    },
    addOrgOwner(login) {
      const found = findLogin(login);
      if (!found) throw new Error(`stand-in: no account ${login}`);
      owners.push({ login: found[0], id: found[1] });
    },
    collaborators: (repo) => [...list(collaborators, repo)],
    invitations: (repo) => [...list(invitations, repo)],
    put: { kind: "real" },
    listStatus: {},
    cutAfterFirstPage: {},
    hangAfterFirstPage: {},
    garble: {},
    unauthorized: 0,
    delayMs: 0,
    fillInvitations(repo, count) {
      const filler: StandInInvitation[] = [];
      for (let n = 0; n < count; n++) {
        filler.push({
          id: nextInvitationId++,
          invitee: { login: `filler-${n}-`, id: 500_000 + n },
          created_at: "2026-11-01T00:00:00Z",
          expired: false,
          permissions: "read",
        });
      }
      list(invitations, repo).unshift(...filler);
    },
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const recorded: RecordedRequest = { method: req.method, path: url.pathname + url.search };
      if (req.method === "PUT" || req.method === "PATCH") {
        recorded.body = await req.json().catch(() => null);
      }
      standIn.requests.push(recorded);
      await standIn.onRequest?.(recorded);
      if (standIn.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, standIn.delayMs));
      if (standIn.hangAfter !== undefined) {
        if (standIn.hangAfter <= 0) {
          // Until the caller aborts, or longer than any caller waits.
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 30_000);
            req.signal.addEventListener("abort", () => {
              clearTimeout(timer);
              resolve();
            });
          });
          return json({ message: "stand-in: no answer" }, 504);
        }
        standIn.hangAfter--;
      }
      if (standIn.failEverything) {
        return new Response(
          JSON.stringify({ message: `stand-in answers ${standIn.failEverything}` }),
          {
            status: standIn.failEverything,
            headers: { "content-type": "application/json", ...(standIn.failHeaders ?? {}) },
          },
        );
      }
      if (standIn.unauthorized > 0) {
        standIn.unauthorized--;
        return json({ message: "Bad credentials" }, 401);
      }
      if (req.headers.get("authorization") !== `Bearer ${token}`) {
        return json({ message: "Bad credentials" }, 401);
      }

      const user = url.pathname.match(/^\/users\/([^/]+)$/);
      if (user && req.method === "GET") {
        const found = findLogin(decodeURIComponent(user[1]));
        return found
          ? json({ login: found[0], id: found[1], name: null })
          : json({ message: "Not Found" }, 404);
      }

      const byId = url.pathname.match(/^\/user\/(\d+)$/);
      if (byId && req.method === "GET") {
        if (standIn.userByIdStatus) {
          return json(
            { message: `stand-in answers ${standIn.userByIdStatus}` },
            standIn.userByIdStatus,
          );
        }
        for (const [login, id] of users) {
          if (String(id) === byId[1]) return json({ login, id, name: null });
        }
        return json({ message: "Not Found" }, 404);
      }

      const repository = url.pathname.match(new RegExp(`^/repos/${ORG}/([^/]+)(/.*)?$`));
      if (repository && standIn.goneRepos.has(repository[1] as string)) {
        return json({ message: "Not Found" }, 404);
      }
      if (repository && !repository[2] && req.method === "GET") {
        return json({ name: repository[1], full_name: `${ORG}/${repository[1]}` });
      }

      if (url.pathname === `/orgs/${ORG}/members` && req.method === "GET") {
        const forced = standIn.listStatus.owners;
        if (forced) return json({ message: `stand-in: owners list answers ${forced}` }, forced);
        return json(url.searchParams.get("role") === "admin" ? page(owners, url) : []);
      }

      const m = url.pathname.match(
        new RegExp(`^/repos/${ORG}/([^/]+)/(collaborators|invitations)(?:/([^/]+))?$`),
      );
      if (!m) return json({ message: "Not Found (stand-in has no such route)" }, 404);
      const [, repo, kind, tail] = m as unknown as [
        string,
        string,
        "collaborators" | "invitations",
        string?,
      ];

      if (req.method === "GET" && !tail) {
        const forced = standIn.listStatus[kind];
        if (forced) return json({ message: `stand-in: ${kind} list answers ${forced}` }, forced);
        const later = Number(url.searchParams.get("page") ?? "1") > 1;
        if (standIn.cutAfterFirstPage[kind] && later) {
          return json({ message: "stand-in: this page is not served" }, 502);
        }
        if (standIn.hangAfterFirstPage[kind] && later) {
          // Longer than any caller waits; `stop()` closes the socket if it is still open.
          await new Promise((resolve) => setTimeout(resolve, 30_000));
          return json([]);
        }
        if (standIn.garble[kind]) {
          return new Response("<html>upstream error page</html>", {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const items: unknown[] =
          kind === "collaborators" ? list(collaborators, repo) : list(invitations, repo);
        return json(page(items, url));
      }

      if (req.method === "PATCH" && kind === "invitations" && tail) {
        if (standIn.patchStatus)
          return json({ message: "stand-in refuses PATCH" }, standIn.patchStatus);
        const invitation = list(invitations, repo).find((i) => String(i.id) === tail);
        if (!invitation) return json({ message: "Not Found" }, 404);
        const { permissions } = (recorded.body ?? {}) as { permissions?: string };
        if (
          !permissions ||
          !["read", "triage", "write", "maintain", "admin"].includes(permissions)
        ) {
          return json({ message: "Invalid permissions" }, 422);
        }
        invitation.permissions = permissions;
        return json(invitation);
      }

      if (req.method === "DELETE" && kind === "invitations" && tail) {
        if (standIn.deleteStatus) {
          return json(
            { message: `stand-in refuses with ${standIn.deleteStatus}` },
            standIn.deleteStatus,
          );
        }
        const items = list(invitations, repo);
        const at = items.findIndex((i) => String(i.id) === tail);
        if (at < 0) return json({ message: "Not Found" }, 404);
        items.splice(at, 1);
        return new Response(null, { status: 204 });
      }

      if (req.method === "DELETE" && kind === "collaborators" && tail) {
        // The strict reading of what is not measured: removing a collaborator removes the direct
        // collaborator and leaves every invitation where it was. 404 for a login no account has;
        // 204 for an account, whether or not it was a collaborator.
        const found = findLogin(decodeURIComponent(tail));
        if (!found) return json({ message: "Not Found" }, 404);
        const items = list(collaborators, repo);
        const at = items.findIndex((c) => c.id === found[1]);
        if (at >= 0) items.splice(at, 1);
        return new Response(null, { status: 204 });
      }

      if (req.method === "PUT" && kind === "collaborators" && tail) {
        const login = decodeURIComponent(tail);
        const { permission = "push" } = (recorded.body ?? {}) as { permission?: string };
        if (!["pull", "triage", "push", "maintain", "admin"].includes(permission)) {
          return json({ message: "Invalid collaborator permission" }, 422);
        }
        const roleName =
          permission === "pull" ? "read" : permission === "push" ? "write" : permission;
        const behavior = standIn.put;
        if (standIn.putBarrier) {
          const barrier = standIn.putBarrier;
          await new Promise<void>((resolve) => {
            heldPuts.push(resolve);
            if (heldPuts.length >= barrier) for (const release of heldPuts.splice(0)) release();
          });
        }
        if (behavior.kind === "refuse") {
          return json(
            behavior.body ?? { message: `stand-in refuses with ${behavior.status}` },
            behavior.status,
          );
        }
        const found = findLogin(login);
        if (behavior.kind === "created_but_nothing_kept") {
          return json(
            {
              id: nextInvitationId++,
              invitee: { login, id: found?.[1] ?? 0 },
              created_at: new Date().toISOString(),
              expired: false,
              permissions: roleName,
            },
            201,
          );
        }
        if (!found) return json({ message: "Not Found" }, 404);
        const already = list(collaborators, repo).find((c) => c.id === found[1]);
        if (already) {
          // As GitHub does for an existing collaborator: the role is set, and nobody is mailed.
          already.role_name = roleName;
          return new Response(null, { status: 204 });
        }
        const prior = list(invitations, repo).find((i) => i.invitee?.id === found[1]);
        if (prior?.expired) {
          return json(
            { message: "Validation Failed (stand-in: an expired invitation is in the way)" },
            422,
          );
        }
        if (prior) return json(prior, 201);
        const created: StandInInvitation = {
          id: nextInvitationId++,
          invitee: { login: found[0], id: found[1] },
          created_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
          expired: false,
          permissions: roleName,
        };
        list(invitations, repo).push(created);
        if (behavior.kind === "keep_then_fail") {
          return json({ message: "stand-in: created, and the answer was lost" }, behavior.status);
        }
        return json(created, 201);
      }

      return json({ message: "Not Found (stand-in has no such route)" }, 404);
    },
  });
  standIn.url = `http://127.0.0.1:${server.port}`;
  return standIn;
}
