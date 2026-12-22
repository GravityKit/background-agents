import {
  apiKeyFieldsSchema,
  getModelProvider,
  type ApiKeyFieldValue,
  type ModelProviderDefinition,
  type ModelProviderId,
} from "@open-inspect/shared/model-providers";
import { isNoopProviderEnabled } from "@open-inspect/shared/models";
import { parseBody } from "./body";
import { readBoundedBytes } from "../http/bounded-body";
import { withinProviderAccessDeadline } from "../auth/provider-access-deadline";
import {
  MODEL_PROVIDER_ACCOUNT_ID_PATTERN,
  PROVIDER_DEVICE_AUTHORIZATION_ID_PATTERN,
  completeProviderAuthorizationCodeRequestSchema,
  connectModelProviderAccountRequestSchema,
  modelProviderAccountDisplayNameSchema,
  modelProviderAccountDefaultRequestSchema,
  modelProviderDefaultApiKeyRequestSchema,
  modelProviderAccountStatusSchema,
  providerAccountVisibilitySchema,
  reconnectModelProviderAccountRequestSchema,
  startProviderAuthorizationCodeRequestSchema,
  startProviderDeviceAuthorizationRequestSchema,
  subscriptionProviderIdSchema,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";
import { Hono } from "hono";
import { z } from "zod";
import { createLogger } from "../logger";
import { generateId } from "../auth/crypto";
import { modelProviderAccountAdapterRegistry } from "../auth/model-provider-account-default-adapters";
import {
  ModelProviderAccountBroker,
  ModelProviderAccountBrokerError,
} from "../auth/model-provider-account-broker";
import {
  validateProviderApiKey,
  validateProviderFieldsStructure,
} from "../auth/provider-api-key-validators";
import { getModelProviderConnectionStatusesWithFields } from "../model-providers/connection-status";
import {
  ProviderApiKeyConflictError,
  ProviderApiKeyNotFoundError,
  apiKeyExists,
  createProviderApiKey,
  deleteProviderApiKey,
  mergeProviderApiKey,
  renameProviderApiKey,
  overlayApiKeyFields,
  providerApiKeyLookup,
  readProviderApiKey,
} from "../db/provider-api-keys";
import {
  ModelProviderAccountStore,
  type ModelProviderAccount,
} from "../db/model-provider-accounts";
import { isProviderAccountUsableBy } from "../model-provider-accounts/account-visibility";
import { D1ModelProviderAccountAtomicWriter } from "../db/model-provider-account-atomic-writer";
import { ProviderCredentialStore } from "../db/provider-account-credentials";
import { ProviderAccountAuthorizationStore } from "../db/provider-account-authorizations";
import {
  ProviderDefaultConstraintError,
  ProviderDefaultStore,
} from "../db/provider-account-defaults";
import { SessionIndexStore } from "../db/session-index";
import { sessionMayUseAccount } from "../model-provider-accounts/personal-account-access";
import { attachPublicConfig } from "../model-provider-accounts/public-config";
import {
  ModelProviderAccountService,
  ProviderAccountServiceError,
} from "../model-provider-accounts/service";
import { ProviderAuthorizationCodeService } from "../model-provider-accounts/authorization-code-service";
import { ProviderAuthorizationError } from "../model-provider-accounts/authorization-transaction";
import { ProviderDeviceAuthorizationService } from "../model-provider-accounts/device-authorization-service";
import { ProviderDeviceAuthorizationFinalizer } from "../model-provider-accounts/device-authorization-finalizer";
import {
  ProviderAccountSelectionPolicy,
  ProviderAccountSelectionPolicyError,
} from "../model-provider-accounts/selection-policy";
import { admit, dispatch } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import type { Env } from "../types";
import {
  error,
  json,
  SCM_AGNOSTIC_HUMAN_USER_ROUTE,
  SCM_AGNOSTIC_SANDBOX_ROUTE,
  type RequestContext,
  type SandboxRouteContext,
  NO_AUTHORIZATION,
  permissionRequirement,
  requirePermission,
} from "./shared";
import { parseQuery } from "./query";

const PRIVATE_NO_STORE = "private, no-store" as const;
const NO_STORE = "no-store" as const;
const updateAccountSchema = z
  .strictObject({
    displayName: modelProviderAccountDisplayNameSchema.optional(),
    /** Owner/Admin only: shared, or personal to the requesting user. */
    visibility: providerAccountVisibilitySchema.optional(),
  })
  .refine((body) => body.displayName !== undefined || body.visibility !== undefined, {
    message: "Nothing to update",
  });
const logger = createLogger("router:model-provider-accounts");
const providerAuthorizationLogger = createLogger("provider-authorization");

function service(env: Env, ctx: RequestContext): ModelProviderAccountService {
  const accounts = new ModelProviderAccountStore(ctx.db);
  const credentials = new ProviderCredentialStore(ctx.db, env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY);
  return new ModelProviderAccountService(
    accounts,
    credentials,
    new D1ModelProviderAccountAtomicWriter(ctx.db, env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY),
    modelProviderAccountAdapterRegistry,
    { generateId: () => generateId(), now: () => Date.now() }
  );
}

/**
 * Account responses carry the non-secret configuration of keyless accounts, and whether each
 * account is personal to the requesting user.
 */
async function withConfig(env: Env, ctx: RequestContext, accounts: ModelProviderAccount[]) {
  const configured = await attachPublicConfig(
    accounts,
    new ProviderCredentialStore(ctx.db, env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY),
    modelProviderAccountAdapterRegistry
  );
  const viewer = principalUserId(ctx);
  return configured.map((account) => ({
    ...account,
    isMine: account.visibility === "personal" && account.ownerUserId === viewer,
  }));
}

/**
 * Who is managing accounts, and how far: shared accounts need `provider_accounts.manage`; a
 * user's own personal accounts need `provider_accounts.manage_own` (or `manage`).
 */
/** The acting user, if the principal is (or acts for) one. */
function principalUserId(ctx: RequestContext): string | null {
  const principal = ctx.principal;
  return principal && "userId" in principal ? principal.userId : null;
}

interface AccountManager {
  userId: string;
  canManageShared: boolean;
}

function accountManager(ctx: RequestContext): AccountManager | Response {
  const permissions = ctx.authorization?.permissions ?? [];
  const canManageShared = permissions.includes("provider_accounts.manage");
  const canManageOwn = canManageShared || permissions.includes("provider_accounts.manage_own");
  const userId = principalUserId(ctx);
  if (!canManageOwn || !userId) return error("Forbidden", 403);
  return { userId, canManageShared };
}

/**
 * The visibility a new account gets. Shared-account managers choose (shared by default); everyone
 * else may only create personal accounts.
 */
function creationVisibility(
  manager: AccountManager,
  requested: "shared" | "personal" | undefined
): "shared" | "personal" | Response {
  if (manager.canManageShared) return requested ?? "shared";
  if (requested === "shared") {
    return error("Only workspace admins can create shared provider accounts", 403);
  }
  return "personal";
}

/**
 * Load an account the manager may change. Another user's personal account reads as missing to
 * everyone, admins included; a shared account needs `provider_accounts.manage`.
 */
async function manageableAccount(
  ctx: RequestContext,
  manager: AccountManager,
  id: string
): Promise<ModelProviderAccount | Response> {
  const account = await new ModelProviderAccountStore(ctx.db).getById(id);
  if (!account || !isProviderAccountUsableBy(account, manager.userId)) {
    return error("Provider account not found", 404);
  }
  if ((account.visibility ?? "shared") === "shared" && !manager.canManageShared) {
    return error("Only workspace admins can change shared provider accounts", 403);
  }
  return account;
}

async function withConfigOne(
  env: Env,
  ctx: RequestContext,
  account: ModelProviderAccount
): Promise<ModelProviderAccount> {
  return (await withConfig(env, ctx, [account]))[0];
}

function authorizationServiceParts(env: Env, ctx: RequestContext) {
  const accounts = new ModelProviderAccountStore(ctx.db);
  const finalizer = new ProviderDeviceAuthorizationFinalizer(
    accounts,
    new D1ModelProviderAccountAtomicWriter(ctx.db, env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY),
    () => generateId(16)
  );
  return [
    new ProviderAccountAuthorizationStore(ctx.db),
    accounts,
    finalizer,
    env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY,
    modelProviderAccountAdapterRegistry,
    { generateId, now: () => Date.now() },
    providerAuthorizationLogger,
  ] as const;
}

function authorizationService(env: Env, ctx: RequestContext): ProviderDeviceAuthorizationService {
  return new ProviderDeviceAuthorizationService(...authorizationServiceParts(env, ctx));
}

function authorizationCodeService(env: Env, ctx: RequestContext): ProviderAuthorizationCodeService {
  return new ProviderAuthorizationCodeService(...authorizationServiceParts(env, ctx));
}

function provider(value: string): SubscriptionProviderId | Response {
  const parsed = subscriptionProviderIdSchema.safeParse(value);
  return parsed.success ? parsed.data : error("Unsupported model provider", 400);
}

const accountListQuerySchema = z.object({
  // An empty `provider` means no filter, as it always has.
  provider: z
    .string()
    .optional()
    .transform((raw, context) => {
      if (!raw) return undefined;
      const parsed = subscriptionProviderIdSchema.safeParse(raw);
      if (!parsed.success) {
        context.addIssue({ code: "custom", message: "Unsupported model provider" });
        return z.NEVER;
      }
      return parsed.data;
    }),
  archived: z
    .string()
    .optional()
    .transform((raw) => raw === "true"),
  status: z
    .string()
    .optional()
    .transform((raw, context) => {
      if (raw === undefined) return undefined;
      const parsed = modelProviderAccountStatusSchema.safeParse(raw);
      if (!parsed.success) {
        context.addIssue({ code: "custom", message: "Unsupported provider account status" });
        return z.NEVER;
      }
      return parsed.data;
    }),
});

function accountId(id: string): string | Response {
  return MODEL_PROVIDER_ACCOUNT_ID_PATTERN.test(id)
    ? id
    : error("Invalid provider account ID", 400);
}

async function accountOperation(
  ctx: RequestContext,
  operation: () => Promise<Response>
): Promise<Response> {
  try {
    return await operation();
  } catch (cause) {
    if (cause instanceof ProviderAccountServiceError) return error(cause.message, cause.status);
    const message = cause instanceof Error ? cause.message : "Provider account operation failed";
    logger.error("provider_account.operation_failed", {
      event: "provider_account.operation_failed",
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
      error: cause instanceof Error ? cause : String(cause),
    });
    if (/UNIQUE constraint/i.test(message)) {
      return error("Provider account conflicts with an existing account", 409);
    }
    if (/default account/i.test(message)) {
      return error("A default provider account cannot be changed", 409);
    }
    return error("Provider account operation failed", 502);
  }
}

async function authorizationOperation(
  ctx: RequestContext,
  operation: () => Promise<Response>
): Promise<Response> {
  try {
    return await operation();
  } catch (cause) {
    if (cause instanceof ProviderAuthorizationError) {
      return json({ error: cause.message, retryable: cause.retryable }, cause.status);
    }
    providerAuthorizationLogger.error("provider_authorization.operation_failed", {
      event: "provider_authorization.operation_failed",
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
      error: cause instanceof Error ? cause : String(cause),
    });
    return error("Provider authorization failed", 502);
  }
}

type StartAuthorizationBody = z.infer<typeof startProviderDeviceAuthorizationRequestSchema>;

/**
 * Authorize a device or authorization-code start: a create gets the visibility the manager may
 * give it, and a reconnect needs an account the manager may change.
 */
async function authorizationTarget(
  ctx: RequestContext,
  body: StartAuthorizationBody
): Promise<StartAuthorizationBody | Response> {
  const manager = accountManager(ctx);
  if (manager instanceof Response) return manager;
  if (body.operation === "create") {
    const visibility = creationVisibility(manager, body.visibility);
    if (visibility instanceof Response) return visibility;
    return { ...body, visibility };
  }
  const account = await manageableAccount(ctx, manager, body.providerAccountId);
  return account instanceof Response ? account : body;
}

function authorizationId(id: string): string | Response {
  return PROVIDER_DEVICE_AUTHORIZATION_ID_PATTERN.test(id)
    ? id
    : error("Authorization transaction not found", 404);
}

const ACCOUNTS_READ = admit({
  ...SCM_AGNOSTIC_HUMAN_USER_ROUTE,
  cacheControl: PRIVATE_NO_STORE,
  authorization: requirePermission("provider_accounts.read"),
});
const ACCOUNTS_MANAGE = admit({
  ...SCM_AGNOSTIC_HUMAN_USER_ROUTE,
  cacheControl: PRIVATE_NO_STORE,
  authorization: requirePermission("provider_accounts.manage"),
});
/**
 * Account management open to anyone who may manage their own accounts. Admission needs only
 * `provider_accounts.read`; each handler then requires `manage_own` or `manage` through
 * {@link accountManager} and per-account rules through {@link manageableAccount}. Audited like
 * the other management routes.
 */
const ACCOUNTS_MANAGE_SCOPED = admit({
  ...SCM_AGNOSTIC_HUMAN_USER_ROUTE,
  cacheControl: PRIVATE_NO_STORE,
  authorization: {
    kind: "active-user",
    allOf: [permissionRequirement("provider_accounts.read")],
    auditAllowed: true,
    service: { kind: "actor" },
  },
});

export const modelProviderAccountRoutes = new Hono<ControlPlaneHonoEnv>();

modelProviderAccountRoutes.get("/model-provider-accounts", ACCOUNTS_READ, (c) =>
  dispatch(c, async (request, env, _params, ctx) => {
    const query = parseQuery(request, accountListQuerySchema);
    if (query instanceof Response) return query;
    const listed = await service(env, ctx).list(
      query.provider,
      query.archived,
      ctx.principal.userId
    );
    return json({
      accounts: await withConfig(
        env,
        ctx,
        query.status ? listed.filter((account) => account.status === query.status) : listed
      ),
    });
  })
);
modelProviderAccountRoutes.post("/model-provider-accounts", ACCOUNTS_MANAGE_SCOPED, (c) =>
  dispatch(c, async (request, env, _params, ctx) => {
    const manager = accountManager(ctx);
    if (manager instanceof Response) return manager;
    const body = await parseBody(
      request,
      connectModelProviderAccountRequestSchema,
      "Invalid provider account"
    );
    if (body instanceof Response) return body;
    const visibility = creationVisibility(manager, body.visibility);
    if (visibility instanceof Response) return visibility;
    const accounts = service(env, ctx);
    return accountOperation(ctx, async () => {
      const result = await accounts.create({ ...body, visibility }, manager.userId);
      return json(
        { ...result, account: await withConfigOne(env, ctx, result.account) },
        result.reconnectedExisting ? 200 : 201
      );
    });
  })
);
modelProviderAccountRoutes.post(
  "/model-provider-accounts/:provider/device-authorizations",
  ACCOUNTS_MANAGE_SCOPED,
  (c) =>
    dispatch(c, async (request, env, params, ctx) => {
      const parsedProvider = provider(params.provider);
      if (parsedProvider instanceof Response) return parsedProvider;
      const body = await parseBody(
        request,
        startProviderDeviceAuthorizationRequestSchema,
        "Invalid device authorization request"
      );
      if (body instanceof Response) return body;
      const target = await authorizationTarget(ctx, body);
      if (target instanceof Response) return target;
      return authorizationOperation(ctx, async () =>
        json(
          await authorizationService(env, ctx).start(ctx.principal.userId, parsedProvider, target),
          201
        )
      );
    })
);
modelProviderAccountRoutes.post(
  "/model-provider-accounts/:provider/device-authorizations/:id/poll",
  ACCOUNTS_MANAGE_SCOPED,
  (c) =>
    dispatch(c, async (_request, env, params, ctx) => {
      const parsedProvider = provider(params.provider);
      if (parsedProvider instanceof Response) return parsedProvider;
      const id = authorizationId(params.id);
      if (id instanceof Response) return id;
      return authorizationOperation(ctx, async () =>
        json(await authorizationService(env, ctx).poll(ctx.principal.userId, parsedProvider, id))
      );
    })
);
modelProviderAccountRoutes.delete(
  "/model-provider-accounts/:provider/device-authorizations/:id",
  ACCOUNTS_MANAGE_SCOPED,
  (c) =>
    dispatch(c, async (_request, env, params, ctx) => {
      const parsedProvider = provider(params.provider);
      if (parsedProvider instanceof Response) return parsedProvider;
      const id = authorizationId(params.id);
      if (id instanceof Response) return id;
      return authorizationOperation(ctx, async () => {
        await authorizationService(env, ctx).cancel(ctx.principal.userId, parsedProvider, id);
        return new Response(null, { status: 204 });
      });
    })
);
modelProviderAccountRoutes.post(
  "/model-provider-accounts/:provider/authorization-codes",
  ACCOUNTS_MANAGE_SCOPED,
  (c) =>
    dispatch(c, async (request, env, params, ctx) => {
      const parsedProvider = provider(params.provider);
      if (parsedProvider instanceof Response) return parsedProvider;
      const body = await parseBody(
        request,
        startProviderAuthorizationCodeRequestSchema,
        "Invalid authorization request"
      );
      if (body instanceof Response) return body;
      const target = await authorizationTarget(ctx, body);
      if (target instanceof Response) return target;
      return authorizationOperation(ctx, async () =>
        json(
          await authorizationCodeService(env, ctx).start(
            ctx.principal.userId,
            parsedProvider,
            target
          ),
          201
        )
      );
    })
);
modelProviderAccountRoutes.get(
  "/model-provider-accounts/:provider/authorization-codes/:id",
  ACCOUNTS_MANAGE_SCOPED,
  (c) =>
    dispatch(c, async (_request, env, params, ctx) => {
      const parsedProvider = provider(params.provider);
      if (parsedProvider instanceof Response) return parsedProvider;
      const id = authorizationId(params.id);
      if (id instanceof Response) return id;
      return authorizationOperation(ctx, async () =>
        json(
          await authorizationCodeService(env, ctx).status(ctx.principal.userId, parsedProvider, id)
        )
      );
    })
);
modelProviderAccountRoutes.post(
  "/model-provider-accounts/:provider/authorization-codes/:id/complete",
  ACCOUNTS_MANAGE_SCOPED,
  (c) =>
    dispatch(c, async (request, env, params, ctx) => {
      const parsedProvider = provider(params.provider);
      if (parsedProvider instanceof Response) return parsedProvider;
      const id = authorizationId(params.id);
      if (id instanceof Response) return id;
      const body = await parseBody(
        request,
        completeProviderAuthorizationCodeRequestSchema,
        "Invalid authorization code"
      );
      if (body instanceof Response) return body;
      return authorizationOperation(ctx, async () =>
        json(
          await authorizationCodeService(env, ctx).complete(
            ctx.principal.userId,
            parsedProvider,
            id,
            body.code
          )
        )
      );
    })
);
modelProviderAccountRoutes.delete(
  "/model-provider-accounts/:provider/authorization-codes/:id",
  ACCOUNTS_MANAGE_SCOPED,
  (c) =>
    dispatch(c, async (_request, env, params, ctx) => {
      const parsedProvider = provider(params.provider);
      if (parsedProvider instanceof Response) return parsedProvider;
      const id = authorizationId(params.id);
      if (id instanceof Response) return id;
      return authorizationOperation(ctx, async () => {
        await authorizationCodeService(env, ctx).cancel(ctx.principal.userId, parsedProvider, id);
        return new Response(null, { status: 204 });
      });
    })
);
modelProviderAccountRoutes.get("/model-provider-accounts/:id", ACCOUNTS_READ, (c) =>
  dispatch(c, async (_request, env, params, ctx) => {
    const id = accountId(params.id);
    if (id instanceof Response) return id;
    const accounts = service(env, ctx);
    return accountOperation(ctx, async () => {
      const account = await accounts.get(id);
      // Another user's personal account is hidden from everyone, admins included.
      if (!isProviderAccountUsableBy(account, ctx.principal.userId)) {
        return error("Provider account not found", 404);
      }
      return json({ account: await withConfigOne(env, ctx, account) });
    });
  })
);
modelProviderAccountRoutes.patch("/model-provider-accounts/:id", ACCOUNTS_MANAGE_SCOPED, (c) =>
  dispatch(c, async (request, env, params, ctx) => {
    const manager = accountManager(ctx);
    if (manager instanceof Response) return manager;
    const id = accountId(params.id);
    if (id instanceof Response) return id;
    const body = await parseBody(request, updateAccountSchema, "Invalid provider account update");
    if (body instanceof Response) return body;
    const existing = await manageableAccount(ctx, manager, id);
    if (existing instanceof Response) return existing;
    // Switching visibility moves an account in or out of everyone's reach: admins only, and a
    // personal account always belongs to the admin who makes it personal.
    if (body.visibility !== undefined && !manager.canManageShared) {
      return error("Only workspace admins can change provider account visibility", 403);
    }
    const accounts = service(env, ctx);
    return accountOperation(ctx, async () => {
      let account = existing;
      if (body.displayName !== undefined) {
        account = await accounts.rename(id, body.displayName, manager.userId);
      }
      if (body.visibility !== undefined) {
        account = await accounts.setVisibility(
          id,
          body.visibility,
          body.visibility === "personal" ? manager.userId : null,
          manager.userId
        );
      }
      return json({ account: await withConfigOne(env, ctx, account) });
    });
  })
);
for (const action of ["verify", "disable", "enable"] as const) {
  modelProviderAccountRoutes.post(
    `/model-provider-accounts/:id/${action}`,
    ACCOUNTS_MANAGE_SCOPED,
    (c) =>
      dispatch(c, async (_request, env, params, ctx) => {
        const manager = accountManager(ctx);
        if (manager instanceof Response) return manager;
        const id = accountId(params.id);
        if (id instanceof Response) return id;
        const target = await manageableAccount(ctx, manager, id);
        if (target instanceof Response) return target;
        const accounts = service(env, ctx);
        return accountOperation(ctx, async () => {
          const account =
            action === "verify"
              ? await accounts.verify(id, ctx.principal.userId)
              : await accounts.setStatus(
                  id,
                  action === "enable" ? "active" : "disabled",
                  ctx.principal.userId
                );
          return json({ account: await withConfigOne(env, ctx, account) });
        });
      })
  );
}
modelProviderAccountRoutes.post(
  "/model-provider-accounts/:id/reconnect",
  ACCOUNTS_MANAGE_SCOPED,
  (c) =>
    dispatch(c, async (request, env, params, ctx) => {
      const manager = accountManager(ctx);
      if (manager instanceof Response) return manager;
      const id = accountId(params.id);
      if (id instanceof Response) return id;
      const target = await manageableAccount(ctx, manager, id);
      if (target instanceof Response) return target;
      const body = await parseBody(
        request,
        reconnectModelProviderAccountRequestSchema,
        "Invalid provider account reconnect request"
      );
      if (body instanceof Response) return body;
      const accounts = service(env, ctx);
      return accountOperation(ctx, async () =>
        json({
          account: await withConfigOne(
            env,
            ctx,
            await accounts.reconnect(id, body, ctx.principal.userId)
          ),
        })
      );
    })
);
modelProviderAccountRoutes.delete("/model-provider-accounts/:id", ACCOUNTS_MANAGE_SCOPED, (c) =>
  dispatch(c, async (_request, env, params, ctx) => {
    const manager = accountManager(ctx);
    if (manager instanceof Response) return manager;
    const id = accountId(params.id);
    if (id instanceof Response) return id;
    const target = await manageableAccount(ctx, manager, id);
    if (target instanceof Response) return target;
    const accounts = service(env, ctx);
    return accountOperation(ctx, async () => {
      await accounts.archive(id, ctx.principal.userId);
      return new Response(null, { status: 204 });
    });
  })
);
modelProviderAccountRoutes.get("/model-provider-account-defaults", ACCOUNTS_READ, (c) =>
  dispatch(c, async (_request, _env, _params, ctx) =>
    json({ defaults: await new ProviderDefaultStore(ctx.db).list() })
  )
);
/** Provider whose connections can be a default: any catalog provider this deployment exposes. */
function defaultableProvider(env: Env, value: string): ModelProviderId | Response {
  const definition = getModelProvider(value);
  if (!definition || (definition.hidden && !isNoopProviderEnabled(env))) {
    return error("Unsupported model provider", 400);
  }
  return definition.id;
}

async function defaultOperation(ctx: RequestContext, operation: () => Promise<Response>) {
  try {
    return await operation();
  } catch (cause) {
    if (cause instanceof ProviderAccountSelectionPolicyError) {
      return error(cause.message, cause.status);
    }
    if (cause instanceof ProviderDefaultConstraintError) {
      return error(cause.message, 409);
    }
    logger.error("provider_account.default_update_failed", {
      event: "provider_account.default_update_failed",
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
      error: cause instanceof Error ? cause : String(cause),
    });
    return error("Provider default could not be updated", 502);
  }
}

// The provider's default connection: a subscription account or an API key. Choosing a key also
// makes it the default API key.
modelProviderAccountRoutes.put("/model-provider-account-defaults/:provider", ACCOUNTS_MANAGE, (c) =>
  dispatch(c, async (request, env, params, ctx) => {
    const parsedProvider = defaultableProvider(env, params.provider);
    if (parsedProvider instanceof Response) return parsedProvider;
    const body = await parseBody(
      request,
      modelProviderAccountDefaultRequestSchema,
      "Invalid provider default"
    );
    if (body instanceof Response) return body;
    const defaults = new ProviderDefaultStore(ctx.db);
    return defaultOperation(ctx, async () => {
      const policy = new ProviderAccountSelectionPolicy(
        new ModelProviderAccountStore(ctx.db),
        modelProviderAccountAdapterRegistry,
        providerApiKeyLookup(ctx.db)
      );
      // A default may be a key or a subscription account; key-only providers have no accounts.
      const isKey = await apiKeyExists(ctx.db, parsedProvider, body.providerAccountId);
      if (!isKey && !subscriptionProviderIdSchema.safeParse(parsedProvider).success) {
        return error(`Default ${parsedProvider} connection was not found`, 404);
      }
      // Naming the caller lets their own personal account fail as "must be shared" (409) rather
      // than "not found"; another user's personal account still reads as missing.
      await policy.validateConnection(
        { provider: parsedProvider, actorUserId: ctx.principal.userId },
        body.providerAccountId,
        { source: "Default" }
      );
      await defaults.set(parsedProvider, body.providerAccountId, ctx.principal.userId);
      return json({ default: await defaults.get(parsedProvider) });
    });
  })
);
// The provider's default API key, used whenever a session needs a key. A default connection that
// is itself a key follows it.
modelProviderAccountRoutes.put(
  "/model-provider-account-defaults/:provider/api-key",
  ACCOUNTS_MANAGE,
  (c) =>
    dispatch(c, async (request, env, params, ctx) => {
      const parsedProvider = defaultableProvider(env, params.provider);
      if (parsedProvider instanceof Response) return parsedProvider;
      const body = await parseBody(
        request,
        modelProviderDefaultApiKeyRequestSchema,
        "Invalid default API key"
      );
      if (body instanceof Response) return body;
      const defaults = new ProviderDefaultStore(ctx.db);
      return defaultOperation(ctx, async () => {
        await new ProviderAccountSelectionPolicy(
          new ModelProviderAccountStore(ctx.db),
          modelProviderAccountAdapterRegistry,
          providerApiKeyLookup(ctx.db)
        ).validateApiKeyUse({ provider: parsedProvider }, body.keyId, "Default");
        await defaults.setDefaultApiKey(parsedProvider, body.keyId, ctx.principal.userId);
        return json({ default: await defaults.get(parsedProvider) });
      });
    })
);
modelProviderAccountRoutes.delete(
  "/model-provider-account-defaults/:provider",
  ACCOUNTS_MANAGE,
  (c) =>
    dispatch(c, async (_request, env, params, ctx) => {
      const parsedProvider = defaultableProvider(env, params.provider);
      if (parsedProvider instanceof Response) return parsedProvider;
      await new ProviderDefaultStore(ctx.db).remove(parsedProvider);
      return new Response(null, { status: 204 });
    })
);

const PROVIDER_ACCESS_CALLBACK_TIMEOUT_MS = 7_000;

const accessRequestSchema = z
  .object({
    reason: z.literal("unauthorized").optional(),
    rejectedCredentialVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict()
  .refine(
    (value) => (value.reason === undefined) === (value.rejectedCredentialVersion === undefined)
  );

async function handleProviderAccess(
  request: Request,
  env: Env,
  params: { id: string; provider: string },
  ctx: SandboxRouteContext
): Promise<Response> {
  const deadlineHeader = request.headers.get("X-Provider-Deadline-Ms");
  if (
    deadlineHeader !== null &&
    (!/^\d+$/.test(deadlineHeader) || !Number.isSafeInteger(Number(deadlineHeader)))
  )
    return error("Invalid provider access deadline", 400);
  const headerDeadline =
    deadlineHeader === null
      ? undefined
      : Math.min(Date.now() + PROVIDER_ACCESS_CALLBACK_TIMEOUT_MS, Number(deadlineHeader));
  if (headerDeadline !== undefined && headerDeadline <= Date.now())
    return error("Provider access deadline exceeded", 504);
  let raw: unknown;
  try {
    const body = await withinProviderAccessDeadline(
      readBoundedBytes(request.body, 1024, request.headers.get("content-length")),
      headerDeadline
    );
    if (!body.ok) return error("Invalid provider access request", 400);
    const text = new TextDecoder().decode(body.bytes);
    raw = text.trim() ? JSON.parse(text) : {};
  } catch (cause) {
    if (cause instanceof ModelProviderAccountBrokerError && cause.code === "deadline_exceeded")
      return error("Provider access deadline exceeded", 504);
    return error("Invalid provider access request", 400);
  }
  const parsed = accessRequestSchema.safeParse(raw);
  if (!parsed.success) return error("Invalid provider access request", 400);
  // Legacy/OpenCode callers without a callback deadline retain their existing
  // exchange wait. Native Codex's client also enforces its own total 8s budget.
  const deadlineAt =
    headerDeadline ??
    (parsed.data.reason ? Date.now() + PROVIDER_ACCESS_CALLBACK_TIMEOUT_MS : undefined);
  if (deadlineAt !== undefined && deadlineAt <= Date.now())
    return error("Provider access deadline exceeded", 504);
  const operation = handleProviderAccessWork(
    env,
    params,
    ctx,
    parsed.data.rejectedCredentialVersion,
    deadlineAt
  );
  // The caller may time out after the provider rotates. Keep the persistence/fence
  // alive in Workers as well as Node; never abandon or blindly repeat that grant.
  if (deadlineAt !== undefined) {
    ctx.executionCtx.submit(
      () =>
        operation.then(
          () => undefined,
          () => undefined
        ),
      { name: "provider-access-settlement" }
    );
  }
  try {
    return await withinProviderAccessDeadline(operation, deadlineAt);
  } catch (cause) {
    return cause instanceof ModelProviderAccountBrokerError && cause.code === "deadline_exceeded"
      ? error("Provider access deadline exceeded", 504)
      : error("Provider access unavailable", 503);
  }
}

async function handleProviderAccessWork(
  env: Env,
  params: { id: string; provider: string },
  ctx: SandboxRouteContext,
  rejectedCredentialVersion?: number,
  deadlineAt?: number
): Promise<Response> {
  const sessionId = params.id;
  const parsedProvider = provider(params.provider);
  if (parsedProvider instanceof Response) return parsedProvider;
  let binding;
  try {
    binding = await new SessionIndexStore(ctx.db).getProviderAuthForProvider(
      sessionId,
      parsedProvider
    );
  } catch (cause) {
    logger.error("provider_account.session_binding_lookup_failed", {
      event: "provider_account.session_binding_lookup_failed",
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
      session_id: sessionId,
      provider: parsedProvider,
      error: cause instanceof Error ? cause : String(cause),
    });
    return error("Session provider auth unavailable", 503);
  }
  // A missing snapshot row means no explicit selection: the default api_key.
  if (!binding || binding.authMode === "api_key") {
    return error("Session uses API-key mode for this provider", 409);
  }
  const runtimeKind = modelProviderAccountAdapterRegistry.runtimeCredentialKind(parsedProvider);
  if (runtimeKind === "none") {
    return error("Provider is keyless: the sandbox supplies its own credentials", 409);
  }
  if (runtimeKind !== "brokered_access_token") {
    // The stored secret only leaves through the runtime-credential route,
    // which applies the account and expiry checks for it.
    return error(
      "Provider delivers a stored provider secret; use the runtime-credential route",
      409
    );
  }
  // A personal account serves only sessions its owner owns.
  const boundAccount = await new ModelProviderAccountStore(ctx.db).getById(
    binding.providerAccountId
  );
  if (boundAccount && !(await sessionMayUseAccount(ctx.db, sessionId, boundAccount))) {
    return error("Provider account not found", 404);
  }
  const broker = new ModelProviderAccountBroker(
    {
      accounts: new ModelProviderAccountStore(ctx.db),
      credentials: new ProviderCredentialStore(ctx.db, env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY),
      atomicWriter: new D1ModelProviderAccountAtomicWriter(
        ctx.db,
        env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY
      ),
    },
    modelProviderAccountAdapterRegistry,
    { now: () => Date.now(), createOwner: () => generateId() }
  );
  try {
    return json(
      await broker.getAccess(binding.providerAccountId, parsedProvider, {
        rejectedCredentialVersion,
        deadlineAt,
      })
    );
  } catch (cause) {
    if (cause instanceof ModelProviderAccountBrokerError) {
      const status =
        cause.code === "deadline_exceeded"
          ? 504
          : cause.code === "account_not_found"
            ? 404
            : cause.code === "upstream_retry_safe"
              ? 502
              : 409;
      return json(
        {
          error: cause.message,
          ...(cause.code === "exchange_busy" ? { retryable: true } : {}),
        },
        status
      );
    }
    return error("Provider access unavailable", 503);
  }
}

modelProviderAccountRoutes.post(
  "/sessions/:id/provider-auth/:provider/access-token",
  admit({ ...SCM_AGNOSTIC_SANDBOX_ROUTE, cacheControl: NO_STORE, authorization: NO_AUTHORIZATION }),
  (c) => dispatch(c, handleProviderAccess)
);

/** Catalog provider with an API-key method that this deployment exposes, or a 400. */
function apiKeyProvider(env: Env, value: string): ModelProviderDefinition | Response {
  const definition = getModelProvider(value);
  if (!definition?.apiKey || (definition.hidden && !isNoopProviderEnabled(env))) {
    return error("Unsupported model provider", 400);
  }
  return definition;
}

async function providerStatus(env: Env, ctx: RequestContext, definition: ModelProviderDefinition) {
  const statuses = await getModelProviderConnectionStatusesWithFields(ctx.db, env);
  return statuses.find((status) => status.id === definition.id);
}

async function providerStatusResponse(
  env: Env,
  ctx: RequestContext,
  definition: ModelProviderDefinition
): Promise<Response> {
  return json({ provider: await providerStatus(env, ctx, definition) });
}

async function apiKeyOperation(ctx: RequestContext, operation: () => Promise<Response>) {
  try {
    return await operation();
  } catch (cause) {
    if (cause instanceof ProviderApiKeyNotFoundError) return error("API key not found", 404);
    if (cause instanceof ProviderApiKeyConflictError) return error(cause.message, 409);
    logger.error("provider_api_key.operation_failed", {
      event: "provider_api_key.operation_failed",
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
      error: cause instanceof Error ? cause : String(cause),
    });
    return error("Provider API key operation failed", 502);
  }
}

// A provider holds any number of API keys; each is its own connection with an id.
const API_KEYS_PATH = "/model-providers/:provider/api-keys";

modelProviderAccountRoutes.post(API_KEYS_PATH, ACCOUNTS_MANAGE, (c) =>
  dispatch(c, async (request, env, params, ctx) => {
    const definition = apiKeyProvider(env, params.provider);
    if (definition instanceof Response) return definition;
    const body = await parseBody(
      request,
      z.strictObject({
        fields: apiKeyFieldsSchema(definition, "replace"),
        displayName: modelProviderAccountDisplayNameSchema.optional(),
      }),
      "Invalid API key fields"
    );
    if (body instanceof Response) return body;
    const invalid = validateProviderFieldsStructure(definition.id, body.fields);
    if (invalid) return error(invalid, 400);
    return apiKeyOperation(ctx, async () => {
      const keyId = await createProviderApiKey(
        ctx.db,
        env,
        definition.id,
        body.fields,
        { userId: ctx.principal.userId },
        body.displayName
      );
      return json({ provider: await providerStatus(env, ctx, definition), keyId }, 201);
    });
  })
);
modelProviderAccountRoutes.patch(`${API_KEYS_PATH}/:keyId`, ACCOUNTS_MANAGE, (c) =>
  dispatch(c, async (request, env, params, ctx) => {
    const definition = apiKeyProvider(env, params.provider);
    if (definition instanceof Response) return definition;
    const keyId = accountId(params.keyId);
    if (keyId instanceof Response) return keyId;
    const body = await parseBody(
      request,
      z
        .strictObject({
          fields: apiKeyFieldsSchema(definition, "merge").optional(),
          displayName: modelProviderAccountDisplayNameSchema.optional(),
        })
        .refine((value) => value.fields !== undefined || value.displayName !== undefined),
      "Invalid API key fields"
    );
    if (body instanceof Response) return body;
    const invalid = body.fields && validateProviderFieldsStructure(definition.id, body.fields);
    if (invalid) return error(invalid, 400);
    const actor = { userId: ctx.principal.userId };
    return apiKeyOperation(ctx, async () => {
      if (body.fields) {
        await mergeProviderApiKey(
          ctx.db,
          env,
          definition.id,
          keyId,
          body.fields,
          actor,
          body.displayName
        );
      } else {
        await renameProviderApiKey(ctx.db, env, definition.id, keyId, body.displayName!, actor);
      }
      return providerStatusResponse(env, ctx, definition);
    });
  })
);
modelProviderAccountRoutes.delete(`${API_KEYS_PATH}/:keyId`, ACCOUNTS_MANAGE, (c) =>
  dispatch(c, async (_request, env, params, ctx) => {
    const definition = apiKeyProvider(env, params.provider);
    if (definition instanceof Response) return definition;
    const keyId = accountId(params.keyId);
    if (keyId instanceof Response) return keyId;
    return apiKeyOperation(ctx, async () =>
      (await deleteProviderApiKey(ctx.db, env, definition.id, keyId))
        ? new Response(null, { status: 204 })
        : error("API key not found", 404)
    );
  })
);

const verifyBodySchema = (definition: ModelProviderDefinition) =>
  z.strictObject({ fields: apiKeyFieldsSchema(definition, "merge").optional() });

/** Check a complete field set against the provider; the response never carries the secret. */
async function verifyFields(
  definition: ModelProviderDefinition,
  fields: Record<string, ApiKeyFieldValue>
): Promise<Response> {
  const complete = apiKeyFieldsSchema(definition, "replace").safeParse(fields);
  if (!complete.success) return error("Invalid API key fields", 400);
  // Reported as a failed check, like a rejected credential, so the dialog shows the reason.
  const invalid = validateProviderFieldsStructure(definition.id, complete.data);
  if (invalid) return json({ ok: false, error: invalid });
  return json(await validateProviderApiKey(definition.id, complete.data));
}

// An unsaved key, as typed into the Add dialog.
modelProviderAccountRoutes.post(`${API_KEYS_PATH}/verify`, ACCOUNTS_MANAGE, (c) =>
  dispatch(c, async (request, env, params, ctx) => {
    const definition = apiKeyProvider(env, params.provider);
    if (definition instanceof Response) return definition;
    const body = await parseBody(
      request,
      z.strictObject({ fields: apiKeyFieldsSchema(definition, "merge") }),
      "Invalid API key fields"
    );
    if (body instanceof Response) return body;
    return apiKeyOperation(ctx, () =>
      verifyFields(definition, overlayApiKeyFields({}, body.fields))
    );
  })
);
// A stored key, optionally with unsaved edits overlaid.
modelProviderAccountRoutes.post(`${API_KEYS_PATH}/:keyId/verify`, ACCOUNTS_MANAGE, (c) =>
  dispatch(c, async (request, env, params, ctx) => {
    const definition = apiKeyProvider(env, params.provider);
    if (definition instanceof Response) return definition;
    const keyId = accountId(params.keyId);
    if (keyId instanceof Response) return keyId;
    const body = await parseBody(request, verifyBodySchema(definition), "Invalid API key fields");
    if (body instanceof Response) return body;
    return apiKeyOperation(ctx, async () => {
      const stored = await readProviderApiKey(ctx.db, env, definition.id, keyId);
      if (!stored) return error("API key not found", 404);
      return verifyFields(definition, overlayApiKeyFields(stored.fields, body.fields ?? {}));
    });
  })
);
