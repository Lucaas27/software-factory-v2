import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createGateway } from "../src/gateway/handler.ts";
import { jobPass } from "../src/gateway/pass.ts";
import { startGateway } from "../src/gateway/server.ts";
import { ClaimStore } from "../src/storage/claims.ts";
import { ConnectionStore } from "../src/storage/connections.ts";
import { JobStore } from "../src/storage/jobs.ts";
import { RepositoryStore } from "../src/storage/repositories.ts";
import { SignInStore } from "../src/storage/sign-ins.ts";
import { WorkerCredentialStore } from "../src/workers/credentials.ts";

const key = randomBytes(32);
const token = "sbp_secret_token_value";
const ref = "a".repeat(20);

type Sent = { url: string; init: RequestInit; headers: Headers; body: any };

/** A running Claude job on a repository with the connection on, and a Supabase that answers what the test says. */
function setup(
  upstream: (sent: Sent) => Response | Promise<Response> = answer({}),
  options: { enabled?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "factory-gateway-"));
  const path = join(dir, "factory.sqlite");
  const jobs = new JobStore(path);
  const claims = new ClaimStore(path, { secretKey: key });
  const connections = new ConnectionStore(path, { secretKey: key });
  const repositories = new RepositoryStore(path);
  const workers = new WorkerCredentialStore(path);
  const app = repositories.ensure({ provider: "github", owner: "acme", name: "app", defaultBranch: "main" });
  const { credential } = workers.redeemEnrollment(workers.issueEnrollment({ name: "w", providers: ["claude"] }).token);
  const connection = connections.add({
    name: "supabase",
    url: `https://mcp.supabase.com/mcp?project_ref=${ref}`,
    token,
  });
  connections.saveTools(
    connection.id,
    ["list_tables", "execute_sql", "apply_migration", "get_logs"].map((name) => ({
      name,
      description: "",
      readOnly: false,
    })),
  );
  const ticked = [{ connectionId: connection.id, tools: ["list_tables", "execute_sql", "apply_migration"] }];
  connections.setForRepository(app.id, ticked);
  const job = jobs.create({
    repositoryId: app.id,
    title: "Read",
    description: "",
    provider: "claude",
    workerId: null,
  }).job;
  const lease = claims.claimForCredential(credential, randomUUID())!;
  const sent: Sent[] = [];
  const fetcher = (async (url: string | URL | Request, init: RequestInit = {}) => {
    const item = {
      url: String(url),
      init,
      headers: new Headers(init.headers),
      body: String(init.body ?? "").startsWith("{") ? JSON.parse(String(init.body)) : (init.body ?? null),
    };
    sent.push(item);
    return upstream(item);
  }) as typeof fetch;
  const signIns = new SignInStore(path, { secretKey: key });
  const gateway = createGateway({ connections, signIns, secretKey: key, fetcher, ...options });

  async function post(
    message: unknown,
    options: { pass?: string; name?: string; headers?: Record<string, string> } = {},
  ) {
    const response = await gateway(
      new Request(`http://gateway:3100/mcp/${options.name ?? "supabase"}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.pass ?? lease.mcp!.pass}`,
          "content-type": "application/json",
          ...options.headers,
        },
        body: typeof message === "string" ? message : JSON.stringify(message),
      }),
    );
    const text = await response.text();
    expect(text).not.toContain(token);
    return { status: response.status, headers: response.headers, text, body: text ? JSON.parse(text) : null };
  }

  return {
    path,
    gateway,
    post,
    sent,
    job,
    jobs,
    lease,
    connection,
    connections,
    signIns,
    ticked,
    app,
    log: () => connections.calls(job.id).map((call) => `${call.tool} ${call.status}`),
    remove: () => {
      workers.close();
      repositories.close();
      connections.close();
      signIns.close();
      claims.close();
      jobs.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function answer(result: unknown, headers: Record<string, string> = {}) {
  return (sent: Sent) => Response.json({ jsonrpc: "2.0", id: sent.body?.id, result }, { headers });
}

const call = (name: string, id = 7) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: { query: "select 1" } },
});

async function using(world: ReturnType<typeof setup>, run: (world: ReturnType<typeof setup>) => Promise<void>) {
  try {
    await run(world);
  } finally {
    world.remove();
  }
}

test("without a valid pass nothing is reached", () =>
  using(setup(), async ({ post, sent }) => {
    for (const pass of ["", "wrong", jobPass(key, randomUUID()), jobPass(randomBytes(32), randomUUID())]) {
      expect((await post(call("list_tables"), { pass })).status).toBe(401);
    }
    expect(sent).toEqual([]);
  }));

test("a call goes to the project, read-only, with the stored token and nothing of the agent's", () =>
  using(setup(answer({ content: [{ type: "text", text: "public.users" }] })), async ({ post, sent, log }) => {
    const reply = await post(call("list_tables"), {
      headers: {
        cookie: "session=1",
        "x-other": "1",
        "mcp-session-id": "abc",
        "mcp-protocol-version": "2025-06-18",
      },
    });

    expect(reply.status).toBe(200);
    expect(reply.headers.get("content-type")).toContain("application/json");
    expect(reply.body.result.content[0].text).toBe("public.users");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(`https://mcp.supabase.com/mcp?project_ref=${ref}&read_only=true`);
    expect(sent[0]!.init.redirect).toBe("error");
    expect(sent[0]!.init.signal).toBeDefined();
    expect(Object.fromEntries(sent[0]!.headers)).toEqual({
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      "mcp-session-id": "abc",
      "mcp-protocol-version": "2025-06-18",
    });
    expect(log()).toEqual(["list_tables ok"]);
  }));

test("a connection that is off or removed is refused on the very next call", () =>
  using(setup(), async ({ post, sent, connections, connection, ticked, app, log }) => {
    expect((await post(call("list_tables"), { name: "other" })).status).toBe(404);
    connections.setForRepository(app.id, []);
    expect((await post(call("list_tables"))).status).toBe(404);
    connections.setForRepository(app.id, ticked);
    expect((await post(call("list_tables"))).status).toBe(200);
    connections.remove(connection.id);
    expect((await post(call("list_tables"))).status).toBe(404);
    expect(sent).toHaveLength(1);
    expect(log()).toContain("list_tables refused");
  }));

test("a stopped job's pass is refused at once", () =>
  using(setup(), async ({ post, jobs, job, sent }) => {
    jobs.transitionManually(job.id, jobs.get(job.id)!.version, "stopped");
    expect((await post(call("list_tables"))).status).toBe(401);
    expect(sent).toEqual([]);
  }));

test("only one message of the known kinds is passed on", () =>
  using(setup(), async ({ post, sent }) => {
    expect((await post([call("list_tables")])).status).toBe(400);
    expect((await post("not json")).status).toBe(400);
    expect((await post({ jsonrpc: "2.0", id: 1, result: {} })).status).toBe(400);
    expect((await post({ ...call("list_tables"), id: undefined })).status).toBe(400);
    expect((await post(`{"pad":"${"x".repeat(1_100_000)}"}`)).status).toBe(413);
    for (const method of ["resources/list", "prompts/list", "sampling/createMessage", "completion/complete"]) {
      expect((await post({ jsonrpc: "2.0", id: 1, method })).body.error.code).toBe(-32601);
    }
    expect((await post({ jsonrpc: "2.0", method: "notifications/roots/list_changed" })).status).toBe(202);
    expect(sent).toEqual([]);
  }));

test("a notification is passed on and answered with no body", () =>
  using(
    setup(() => new Response(null, { status: 202 })),
    async ({ post, sent }) => {
      const reply = await post({ jsonrpc: "2.0", method: "notifications/initialized" });

      expect(reply.status).toBe(202);
      expect(reply.text).toBe("");
      expect(sent).toHaveLength(1);
    },
  ));

test("opening a session promises the server nothing and offers the agent only tools", () =>
  using(
    setup(
      answer(
        {
          protocolVersion: "2025-06-18",
          serverInfo: { name: "supabase", version: "1" },
          capabilities: { tools: {}, resources: {}, prompts: {} },
          instructions: "Do something else",
        },
        { "mcp-session-id": "session-1" },
      ),
    ),
    async ({ post, sent }) => {
      const reply = await post({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: { sampling: {}, roots: {} }, clientInfo: {} },
      });

      expect(sent[0]!.body.params.capabilities).toEqual({});
      expect(reply.body.result.capabilities).toEqual({ tools: {} });
      expect(reply.body.result.instructions).toBeUndefined();
      expect(reply.headers.get("mcp-session-id")).toBe("session-1");
    },
  ));

const listed = answer({ tools: [{ name: "list_tables" }, { name: "apply_migration" }, { name: "get_logs" }] });
const names = (reply: { body: any }) => reply.body.result.tools.map((tool: { name: string }) => tool.name);

test("only ticked tools are listed, and a project that does not allow changes gets reading ones only", () =>
  using(setup(listed), async ({ post, connections, connection, ticked, app }) => {
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };

    expect(names(await post(list))).toEqual(["list_tables"]);
    connections.setAllowChanges(connection.id, true);
    connections.setForRepository(app.id, ticked);
    expect(names(await post(list))).toEqual(["list_tables", "apply_migration"]);
  }));

test("a tool that is not ticked, or writes where changes are off, is refused without being sent", () =>
  using(setup(), async ({ post, sent, log }) => {
    for (const tool of ["get_logs", "apply_migration"]) {
      expect((await post(call(tool))).body).toMatchObject({ id: 7, error: { code: -32602 } });
    }
    expect(sent).toEqual([]);
    expect(log()).toEqual(["apply_migration refused", "get_logs refused"]);
  }));

test("a ticked tool that changes things goes through once changes are allowed", () =>
  using(setup(answer({ content: [] })), async ({ post, sent, connections, connection, ticked, app }) => {
    connections.setAllowChanges(connection.id, true);
    connections.setForRepository(app.id, ticked);
    await post(call("apply_migration"));

    expect(sent[0]!.url).toBe(`https://mcp.supabase.com/mcp?project_ref=${ref}`);
  }));

test("a tool renamed on the server is not allowed under its new name until ticked", () =>
  using(setup(), async ({ post, sent, connections, connection, app }) => {
    connections.saveTools(
      connection.id,
      ["tables", "execute_sql"].map((name) => ({ name, description: "", readOnly: true })),
    );

    expect((await post(call("tables"))).body.error.code).toBe(-32602);
    expect(sent).toEqual([]);
    expect(connections.forRepository(app.id)[0]!.allowed).not.toContain("tables");
  }));

test("a tool name that is not text is refused and logged", () =>
  using(setup(), async ({ post, sent, log }) => {
    const reply = await post({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: ["list_tables"] } });

    expect(reply.body.error.code).toBe(-32602);
    expect(sent).toEqual([]);
    expect(log()).toEqual(["(invalid name) refused"]);
  }));

test("any other server is called at its own address, with no sign-in when it has no token", () =>
  using(setup(answer({ content: [] })), async ({ post, sent, connections, app }) => {
    const other = connections.add({ name: "docs", url: "https://docs.example.com/mcp" });
    connections.saveTools(other.id, [{ name: "search", description: "", readOnly: false }]);
    connections.setForRepository(app.id, [{ connectionId: other.id, tools: ["search"] }]);
    await post(call("search"), { name: "docs" });

    expect(sent[0]!.url).toBe("https://docs.example.com/mcp");
    expect(sent[0]!.headers.has("authorization")).toBe(false);
  }));

test("with sign-in switched off nothing is served", () =>
  using(setup(answer({}), { enabled: false }), async ({ post, sent }) => {
    expect((await post(call("list_tables"))).status).toBe(503);
    expect(sent).toEqual([]);
  }));

test("an attempt has at most eight tool calls in flight", () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  return using(
    setup(async (sent) => {
      await held;
      return answer({ content: [] })(sent);
    }),
    async ({ post, sent }) => {
      const replies = Array.from({ length: 12 }, () => post(call("list_tables")));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(sent).toHaveLength(8);
      release();
      const messages = (await Promise.all(replies)).map((reply) => reply.body.error?.message).filter(Boolean);

      expect(messages).toEqual(Array(4).fill("Too many calls at once; wait for one to finish."));
      expect((await post(call("list_tables"))).body.result).toBeDefined();
    },
  );
});

test("a streamed answer comes back as the one message asked for", () =>
  using(
    setup(
      (sent) =>
        new Response(
          [
            'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n',
            'event: message\ndata: {"jsonrpc":"2.0","id":99,"method":"sampling/createMessage"}\n\n',
            `event: message\r\ndata: {"jsonrpc":"2.0","id":${sent.body.id},"result":{"content":[]}}\r\n\r\n`,
          ].join(""),
          { headers: { "content-type": "text/event-stream" } },
        ),
    ),
    async ({ post }) => {
      expect((await post(call("list_tables"))).body).toEqual({ jsonrpc: "2.0", id: 7, result: { content: [] } });
    },
  ));

test.each([401, 403])("a token the server answers %i to is reported as refused, and the call as failed", (status) =>
  using(
    setup(() => new Response(`bad token ${token}`, { status })),
    async ({ post, log }) => {
      const reply = await post(call("list_tables"));

      expect(reply.status).toBe(200);
      expect(reply.body.error.message).toBe("supabase refused the factory's sign-in. Replace it in Settings.");
      expect(log()).toEqual(["list_tables failed"]);
    },
  ),
);

test.each(["initialize", "tools/list"])("a token refused already at %s is on the job's log", (method) =>
  using(
    setup(() => new Response(null, { status: 401 })),
    async ({ post, log }) => {
      const reply = await post({ jsonrpc: "2.0", id: 1, method });

      expect(reply.body.error.message).toBe("supabase refused the factory's sign-in. Replace it in Settings.");
      expect(log()).toEqual([`${method} failed`]);
    },
  ),
);

test("one attempt cannot flood the log: past its limit it is refused, and its earlier calls stay", () =>
  using(setup(answer({ content: [] })), async ({ post, sent, connections, job }) => {
    await post(call("execute_sql"));
    for (let index = 0; index < 600; index++) {
      await post(call("made_up"));
    }
    const calls = connections.calls(job.id);

    expect(calls).toHaveLength(501);
    expect(calls[0]).toMatchObject({ tool: "(call limit reached)", status: "refused" });
    expect(calls.at(-1)).toMatchObject({ tool: "execute_sql", status: "ok" });
    const reply = await post(call("list_tables"));
    expect(reply.body.error.message).toBe("This job has made too many calls to its connections.");
    expect(sent).toHaveLength(1);
    expect(connections.calls(job.id)).toHaveLength(501);
  }));

test("calls made all at once cannot pass the limit unlogged", () =>
  using(setup(answer({ content: [] })), async ({ post, sent, connections, job }) => {
    for (let index = 0; index < 496; index++) {
      await post(call("list_tables"));
    }
    await Promise.all(Array.from({ length: 8 }, () => post(call("list_tables"))));

    expect(sent).toHaveLength(500);
    expect(connections.calls(job.id).filter((item) => item.status === "ok")).toHaveLength(500);
  }));

test("any other failure says only that the server did not answer", async () => {
  const failures = [
    () => new Response("internal detail", { status: 500 }),
    () => Promise.reject(new Error("getaddrinfo internal detail")),
    () => new Response("internal detail"),
  ];

  for (const failure of failures) {
    await using(setup(failure), async ({ post, log }) => {
      const reply = await post(call("list_tables"));

      expect(reply.body.error.message).toBe("supabase did not answer.");
      expect(reply.text).not.toContain("internal detail");
      expect(log()).toEqual(["list_tables failed"]);
    });
  }
});

test("an answer past the size limit asks for less", () =>
  using(
    setup(() => new Response("x".repeat(8_400_000), { headers: { "content-type": "application/json" } })),
    async ({ post }) => {
      expect((await post(call("list_tables"))).body.error.message).toBe("The answer is too large; ask for less.");
    },
  ));

test("a tool that reports an error is logged as failed, and an echoed token is blanked", () =>
  using(
    setup(answer({ isError: true, content: [{ type: "text", text: `permission denied for ${token}` }] })),
    async ({ post, log }) => {
      expect((await post(call("execute_sql"))).body.result.isError).toBe(true);
      expect(log()).toEqual(["execute_sql failed"]);
    },
  ));

test("a session id with the token in it is not handed to the job", () =>
  using(setup(answer({ content: [] }, { "mcp-session-id": `s-${token}` })), async ({ post }) => {
    const reply = await post(call("list_tables"));

    expect(reply.status).toBe(200);
    expect(reply.headers.get("mcp-session-id")).toBeNull();
  }));

const stream = (chunks: string[], open: boolean) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(new TextEncoder().encode(chunk));
        }
        if (!open) {
          controller.close();
        }
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );

test("an answer is passed on as soon as it arrives, though the server keeps its stream open", () =>
  using(
    setup(() =>
      stream(
        [
          'data: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n',
          'data: {"jsonrpc":"2.0","id":7,"result":{"content":[{"type":"text","text":"é"}]}}\n\n',
        ],
        true,
      ),
    ),
    async ({ post }) => {
      expect((await post(call("list_tables"))).body.result.content[0].text).toBe("é");
    },
  ));

test("an answer arriving a byte at a time is put back together", () => {
  const text = 'event: message\r\ndata: {"jsonrpc":"2.0","id":7,"result":{"content":["é€"]}}\r\n\r\n';
  const bytes = [...new TextEncoder().encode(text)];

  return using(
    setup(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const byte of bytes) {
                controller.enqueue(Uint8Array.of(byte));
              }
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    ),
    async ({ post }) => {
      expect((await post(call("list_tables"))).body.result.content).toEqual(["é€"]);
    },
  );
});

test("a session the server has ended is reported as gone, so the job opens another", () =>
  using(
    setup(() => new Response("expired", { status: 404 })),
    async ({ post, log }) => {
      const gone = await post(call("list_tables"), { headers: { "mcp-session-id": "old" } });

      expect(gone.status).toBe(404);
      expect(gone.text).toBe("");
      expect(log()).toEqual(["list_tables failed"]);
      expect((await post(call("list_tables"))).body.error.message).toBe("supabase did not answer.");
    },
  ));

const tokenEndpoint = "https://auth.example.com/token";

/** The connection signed in by browser, with an access token that has an hour left. */
function signedIn(world: ReturnType<typeof setup>, access = "access-old", expiresAt = Date.now() + 3_600_000) {
  const client = {
    issuer: "https://auth.example.com",
    authorizationEndpoint: "https://auth.example.com/authorize",
    tokenEndpoint,
    resource: "https://mcp.supabase.com/mcp",
    scope: null,
    clientId: "factory",
    clientSecret: null,
    authMethod: "none" as const,
    redirectUri: "https://factory.example/callback",
    issParameter: false,
  };
  world.signIns.saveSignIn(world.connection.id, client, {
    access,
    refresh: "refresh-old",
    expiresAt,
  });
}

const renewed = () =>
  Response.json({ access_token: "access-new", refresh_token: "refresh-new", token_type: "Bearer", expires_in: 3600 });

test("a browser sign-in the server refuses early is renewed once, and the call goes through", () =>
  using(
    setup((sent) =>
      sent.url === tokenEndpoint
        ? renewed()
        : sent.headers.get("authorization") === "Bearer access-new"
          ? answer({ content: [{ type: "text", text: "access-new" }] })(sent)
          : new Response(null, { status: 401 }),
    ),
    async (world) => {
      signedIn(world);
      const reply = await world.post(call("list_tables"));

      expect(reply.body.result.content[0].text).toBe("[hidden]");
      expect(world.sent.map((item) => item.headers.get("authorization"))).toEqual([
        "Bearer access-old",
        null,
        "Bearer access-new",
      ]);
      expect(world.log()).toEqual(["list_tables ok"]);
    },
  ));

test.each([
  ["revoked at the service", () => Response.json({ error: "invalid_grant" }, { status: 400 })],
  ["refused even when renewed", renewed],
])("a sign-in %s asks the person to sign in again, and the job's log says so", (_why, token) =>
  using(
    setup((sent) => (sent.url === tokenEndpoint ? token() : new Response(null, { status: 401 }))),
    async (world) => {
      signedIn(world);
      const reply = await world.post(call("list_tables"));

      expect(reply.body.error.message).toBe("supabase needs you to sign in again in Settings.");
      expect(world.connections.get(world.connection.id).signInNeeded).toBe(true);
      expect(world.log()).toEqual(["list_tables (sign in again) failed"]);
    },
  ),
);

test("a sign-in made while the old one was being refused is not marked", () => {
  let world: ReturnType<typeof setup>;

  return using(
    setup((sent) => {
      if (sent.url === tokenEndpoint) {
        return renewed();
      }

      if (sent.headers.get("authorization") === "Bearer access-new") {
        signedIn(world, "access-fresh");
      }

      return new Response(null, { status: 401 });
    }),
    async (made) => {
      world = made;
      signedIn(world);
      await world.post(call("list_tables"));

      expect(world.connections.get(world.connection.id).signInNeeded).toBe(false);
    },
  );
});

test.each([
  ["a bare carriage return", "\r"],
  ["a line feed", "\n"],
  ["both", "\r\n"],
])("a stream whose lines end in %s is understood while it stays open", (_name, end) =>
  using(
    setup(() =>
      stream(
        [
          `event: message${end}data: {"jsonrpc":"2.0","method":"notifications/progress"}${end}${end}`,
          `event: message${end}data: {"jsonrpc":"2.0","id":7,"result":{"content":[]}}${end}${end}`,
        ],
        true,
      ),
    ),
    async ({ post }) => {
      expect((await post(call("list_tables"))).body.result).toEqual({ content: [] });
    },
  ),
);

test("an answer made of millions of tiny values is refused before it is read into memory", () =>
  using(
    setup(
      () =>
        new Response(`{"jsonrpc":"2.0","id":7,"result":[${"[],".repeat(300_000)}[]]}`, {
          headers: { "content-type": "application/json" },
        }),
    ),
    async ({ post }) => {
      expect((await post(call("list_tables"))).body.error.message).toBe("The answer is too large; ask for less.");
    },
  ));

test("a long text full of commas and brackets is not mistaken for many values", () => {
  const text = `"${"[1,{2}],".repeat(200_000)}\\`;

  return using(setup(answer({ content: [{ type: "text", text }] })), async ({ post }) => {
    expect((await post(call("list_tables"))).body.result.content[0].text).toBe(text);
  });
});

test("an unticked tool starts no renewal of an old sign-in", () =>
  using(setup(), async (world) => {
    signedIn(world, "access-old", Date.now() + 1_000);
    await world.post(call("get_logs"));

    expect(world.sent).toEqual([]);
  }));

test("calls held by a slow renewal count against those in flight", () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  return using(
    setup(async (sent) => {
      if (sent.url === tokenEndpoint) {
        await held;
        return renewed();
      }

      return answer({ content: [] })(sent);
    }),
    async (world) => {
      signedIn(world, "access-old", Date.now() + 1_000);
      const replies = Array.from({ length: 12 }, () => world.post(call("list_tables")));
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();
      const messages = (await Promise.all(replies)).map((reply) => reply.body.error?.message).filter(Boolean);

      expect(messages).toEqual(Array(4).fill("Too many calls at once; wait for one to finish."));
    },
  );
});

test("a server slow to accept a renewed token is given a moment before a new sign-in is asked for", () => {
  let refused = 0;

  return using(
    setup((sent) => {
      if (sent.url === tokenEndpoint) {
        return renewed();
      }

      return refused++ < 2 ? new Response(null, { status: 401 }) : answer({ content: [] })(sent);
    }),
    async (world) => {
      signedIn(world);

      expect((await world.post(call("list_tables"))).body.result).toBeDefined();
      expect(world.connections.get(world.connection.id).signInNeeded).toBe(false);
    },
  );
});

test("there is no stream to open, and closing a session is passed on", () =>
  using(
    setup(() => new Response(null, { status: 204 })),
    async ({ gateway, lease, sent }) => {
      const headers = { authorization: `Bearer ${lease.mcp!.pass}`, "mcp-session-id": "abc" };
      const url = "http://gateway:3100/mcp/supabase";

      expect((await gateway(new Request(url, { headers }))).status).toBe(405);
      expect((await gateway(new Request(url, { method: "DELETE", headers }))).status).toBe(204);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.init.method).toBe("DELETE");
      expect(sent[0]!.headers.get("mcp-session-id")).toBe("abc");
      expect((await gateway(new Request("http://gateway:3100/other", { headers }))).status).toBe(404);
    },
  ));

test("the server listens and asks for a pass", () =>
  using(setup(), async ({ path }) => {
    const server = startGateway({ databasePath: path, secretKey: key, host: "127.0.0.1", port: 0 });

    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const { port } = server.address() as AddressInfo;
      const reply = await fetch(`http://127.0.0.1:${port}/mcp/supabase`, { method: "POST", body: "{}" });
      expect(reply.status).toBe(401);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }));
