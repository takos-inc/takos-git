/**
 * Access tokens: how the signed-in person uses Git from their own computer.
 * Reached from the account menu, and from a repository's Code menu with
 * `?repo=owner/name`, which makes the clone command exact.
 */
import {
  createResource,
  createSignal,
  createUniqueId,
  For,
  Show,
  type JSX,
} from "solid-js";
import { useSearchParams } from "@solidjs/router";
import { PageContainer } from "../../app/AppShell.tsx";
import { accessTokensApi } from "../../api/access-tokens.ts";
import { reposApi } from "../../api/repos.ts";
import type {
  AccessTokenDto,
  AccessTokenPermission,
  CreatedAccessToken,
} from "../../api/types.ts";
import { useSession } from "../../store/session.tsx";
import {
  Banner,
  Box,
  BoxHeader,
  BoxRow,
  Button,
  EmptyState,
  ExternalLink,
  Field,
  Icons,
  Label,
  LoadingBlock,
  Mono,
  RelativeTime,
  Select,
  TextInput,
  useConfirmDialog,
  useToast,
} from "../../ui/index.ts";
import { CopyButton } from "../code/CopyButton.tsx";
import { createAccessTokenFlow } from "./access-token-flow.ts";

const PERMISSION_LABEL: Record<AccessTokenPermission, string> = {
  write: "Read and write",
  read: "Read only",
};

export function AccessTokensView(): JSX.Element {
  const session = useSession();
  return (
    <PageContainer>
      <div class="max-w-3xl space-y-4">
        <div>
          <h1 class="text-xl font-semibold text-fg">Access tokens</h1>
          <p class="mt-1 text-sm text-muted">
            Use an access token to clone and push with Git from your computer. Tokens pause when you have not signed in here for 30 days.
          </p>
        </div>
        <Show when={!session.loading()} fallback={<LoadingBlock label="Checking session…" />}>
          <Show
            when={session.authenticated()}
            fallback={
              <EmptyState
                headingLevel="h2"
                icon={<Icons.Key class="h-8 w-8" />}
                title="Sign in to use access tokens"
                action={
                  <Show
                    when={!session.error()}
                    fallback={<Button onClick={() => session.refetch()}>Retry</Button>}
                  >
                    <Show when={session.configured()}>
                      <Button variant="primary" onClick={() => session.signIn()}>Sign in</Button>
                    </Show>
                  </Show>
                }
              />
            }
          >
            <AccessTokens />
          </Show>
        </Show>
      </div>
    </PageContainer>
  );
}

function AccessTokens(): JSX.Element {
  const [params] = useSearchParams<{ repo?: string }>();
  const toast = useToast();
  const confirmDialog = useConfirmDialog();
  const [list, { refetch }] = createResource(() => accessTokensApi.list());
  const flow = createAccessTokenFlow(() => void refetch());
  let listHeading: HTMLHeadingElement | undefined;

  const [cloneUrl] = createResource(
    () => /^([^/]+)\/([^/]+)$/u.exec(params.repo ?? ""),
    async ([, owner, name]) => {
      try {
        return (await reposApi.get(owner!, name!)).cloneUrl;
      } catch {
        return undefined;
      }
    },
  );

  async function revoke(token: AccessTokenDto): Promise<void> {
    const ok = await confirmDialog.confirm({
      title: "Revoke access token",
      message: `Revoke “${token.name}”? Git on every computer that uses it stops working at once.`,
      confirmText: "Revoke",
      danger: true,
    });
    if (!ok) return;
    const failed = await flow.revoke(token.id);
    if (failed) {
      toast.error(failed);
      return;
    }
    toast.success("Access token revoked.");
    listHeading?.focus();
  }

  // `latest` throws after a failed reload, which must not take a new value away.
  const loaded = () => (list.error ? undefined : list.latest);
  const tokens = () => loaded()?.accessTokens;

  return (
    <>
      <Show when={flow.created()} keyed>
        {(created) => (
          <CreatedToken
            created={created}
            login={loaded()?.login ?? null}
            cloneUrl={cloneUrl()}
          />
        )}
      </Show>

      <CreateForm
        busy={flow.creating()}
        error={flow.error()}
        onCreate={(input) => flow.create(input)}
      />

      <Box>
        <BoxHeader>
          <h2 ref={listHeading} tabindex="-1" class="outline-none">Your access tokens</h2>
        </BoxHeader>
        <Show when={list.error}>
          <div class="p-4">
            <Banner
              tone="danger"
              title="Could not load your access tokens"
              action={<Button size="sm" disabled={list.loading} onClick={() => void refetch()}>Retry</Button>}
            />
          </div>
        </Show>
        <Show when={!list.error && tokens() === undefined}>
          <LoadingBlock label="Loading access tokens…" />
        </Show>
        <Show when={tokens()?.length === 0}>
          <p class="px-4 py-4 text-sm text-muted">You have no access tokens.</p>
        </Show>
        <For each={tokens() ?? []}>
          {(token) => (
            <TokenRow
              token={token}
              busy={flow.revoking() === token.id}
              onRevoke={() => void revoke(token)}
            />
          )}
        </For>
      </Box>
    </>
  );
}

function CreateForm(props: {
  busy: boolean;
  error: string | null;
  onCreate: (input: {
    name: string;
    permission: AccessTokenPermission;
    expiresInDays: number;
  }) => Promise<boolean>;
}): JSX.Element {
  const [name, setName] = createSignal("");
  const [permission, setPermission] = createSignal<AccessTokenPermission>("write");
  const [days, setDays] = createSignal(90);

  async function submit(event: Event): Promise<void> {
    event.preventDefault();
    const ok = await props.onCreate({
      name: name().trim(),
      permission: permission(),
      expiresInDays: days(),
    });
    if (ok) setName("");
  }

  return (
    <Box>
      <BoxHeader><h2>New access token</h2></BoxHeader>
      <form class="space-y-4 p-4" onSubmit={(event) => void submit(event)}>
        <div class="grid gap-4 sm:grid-cols-3">
          <Field label="Name">
            <TextInput
              name="token-name"
              required
              maxlength={100}
              autocomplete="off"
              placeholder="My laptop"
              value={name()}
              onInput={(event) => setName(event.currentTarget.value)}
            />
          </Field>
          <Field label="Permission">
            <Select
              name="token-permission"
              onChange={(event) => setPermission(event.currentTarget.value as AccessTokenPermission)}
            >
              <For each={["write", "read"] as const}>
                {(value) => <option value={value} selected={permission() === value}>{PERMISSION_LABEL[value]}</option>}
              </For>
            </Select>
          </Field>
          <Field label="Expires after">
            <Select
              name="token-expiry"
              onChange={(event) => setDays(Number(event.currentTarget.value))}
            >
              <For each={[30, 90, 365]}>
                {(value) => <option value={value} selected={days() === value}>{value} days</option>}
              </For>
            </Select>
          </Field>
        </div>
        <Show when={props.error}>
          <Banner tone="danger">{props.error}</Banner>
        </Show>
        <Button type="submit" variant="primary" disabled={props.busy || !name().trim()}>
          <Show when={props.busy}><Icons.Loader class="h-4 w-4 animate-spin" /></Show>
          Create token
        </Button>
      </form>
    </Box>
  );
}

/** The value, once, and exactly what to type with it. */
function CreatedToken(props: {
  created: CreatedAccessToken;
  login: string | null;
  cloneUrl: string | undefined;
}): JSX.Element {
  const valueId = createUniqueId();
  const command = () =>
    `git clone ${props.cloneUrl ?? `${location.origin}/git/OWNER/REPOSITORY.git`}`;
  return (
    <Box class="border-success-emphasis/50">
      <BoxHeader>
        <Icons.Check class="h-4 w-4 text-success" />
        <h2>{props.created.accessToken.name}</h2>
      </BoxHeader>
      <div class="space-y-4 p-4 text-sm text-fg">
        <div>
          <label for={valueId} class="font-semibold">Copy this token now. It is not shown again.</label>
          <CopyField
            id={valueId}
            value={props.created.value}
            label="Access token"
            ref={(element) => queueMicrotask(() => { element.focus(); element.select(); })}
          />
        </div>
        <div>
          <p class="font-semibold">Clone in a terminal</p>
          <CommandLine command={command()} copy={props.cloneUrl !== undefined} />
        </div>
        <div>
          <p class="font-semibold">When Git asks</p>
          <dl class="mt-1 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            <dt class="text-muted">Username</dt>
            <dd class="min-w-0 break-all"><Mono>{props.login ?? "git"}</Mono></dd>
            <dt class="text-muted">Password</dt>
            <dd>this token</dd>
          </dl>
        </div>
        <p class="text-muted">
          Git asks every time unless you set up a{" "}
          <ExternalLink href="https://git-scm.com/doc/credential-helpers" target="_blank">
            credential helper
          </ExternalLink>
          , which keeps the token in your computer's password store.
        </p>
      </div>
    </Box>
  );
}

function CopyField(props: {
  id: string;
  value: string;
  label: string;
  ref: (element: HTMLInputElement) => void;
}): JSX.Element {
  return (
    <div class="mt-1 flex items-center gap-1 rounded-md border border-border bg-canvas-subtle">
      <input
        ref={props.ref}
        id={props.id}
        type="text"
        readonly
        autocomplete="off"
        spellcheck={false}
        value={props.value}
        class="tg-focus min-h-11 min-w-0 flex-1 rounded-l-md bg-transparent px-2 py-1.5 font-mono text-xs text-fg sm:min-h-0"
        onFocus={(event) => event.currentTarget.select()}
      />
      <CopyButton
        value={props.value}
        label={props.label}
        title="Copy access token"
        class="h-11 w-11 shrink-0 hover:bg-canvas-inset sm:h-8 sm:w-8"
      />
    </div>
  );
}

function CommandLine(props: { command: string; copy: boolean }): JSX.Element {
  return (
    <div class="mt-1 flex items-center gap-1 rounded-md border border-border bg-canvas-subtle">
      <code class="min-w-0 flex-1 break-all px-2 py-1.5 font-mono text-xs">{props.command}</code>
      <Show when={props.copy}>
        <CopyButton
          value={props.command}
          label="Command"
          title="Copy git clone command"
          class="h-11 w-11 shrink-0 hover:bg-canvas-inset sm:h-8 sm:w-8"
        />
      </Show>
    </div>
  );
}

function TokenRow(props: {
  token: AccessTokenDto;
  busy: boolean;
  onRevoke: () => void;
}): JSX.Element {
  const expired = () => props.token.expiresAt <= Date.now();
  return (
    <BoxRow class="flex items-center gap-3">
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-2">
          <span class="min-w-0 break-words text-sm font-semibold text-fg">{props.token.name}</span>
          <Label>{PERMISSION_LABEL[props.token.permission]}</Label>
        </div>
        <p class="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted">
          <Mono>tkg_…{props.token.hint}</Mono>
          <span class={expired() ? "text-danger" : undefined}>{expired() ? "Expired" : "Expires"} <RelativeTime epochMs={props.token.expiresAt} /></span>
          <Show when={props.token.lastUsedAt !== null} fallback={<span>Never used</span>}>
            <span>Last used <RelativeTime epochMs={props.token.lastUsedAt} /></span>
          </Show>
        </p>
      </div>
      <Button
        size="sm"
        variant="danger"
        disabled={props.busy}
        aria-label={`Revoke ${props.token.name}`}
        onClick={() => props.onRevoke()}
      >
        Revoke
      </Button>
    </BoxRow>
  );
}
