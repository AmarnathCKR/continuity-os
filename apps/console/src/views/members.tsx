"use client";

import type { Invitation, Member } from "@continuityos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useRef, useState } from "react";
import { callApi } from "../client/api.ts";
import { formatDate } from "../client/dates.ts";
import { useIdempotencyKey } from "../client/idempotency.ts";
import { PAGE_SIZE, usePagedList } from "../client/paging.ts";
import { keys } from "../client/query-keys.ts";
import {
  assignableRoles,
  canChangeMember,
  canManageMembers,
  IDENTICAL_ROLES_NOTICE,
} from "../client/roles.ts";
import { useUser } from "../client/session.tsx";
import { ConfirmDialog } from "../components/confirm-dialog.tsx";
import {
  FormError,
  FormSection,
  fieldErrors,
  SubmitButton,
  TextField,
} from "../components/forms.tsx";
import {
  Announcement,
  Breadcrumbs,
  LoadMore,
  Section,
} from "../components/layout.tsx";
import { AlreadyShown, OneTimeValue } from "../components/one-time-value.tsx";
import { Empty, Loading, QueryFailure } from "../components/states.tsx";
import { useOrganization } from "./organization-shell.tsx";

export function MembersView() {
  const organization = useOrganization();
  const organizationId = organization.id;
  const members = usePagedList(keys.members(organizationId), (cursor, signal) =>
    callApi("listMembers", {
      path: { organizationId },
      query: { limit: PAGE_SIZE, cursor },
      signal,
    }),
  );
  // Only to mark the user's own membership; the page works without it.
  const me = useQuery({
    queryKey: keys.me,
    queryFn: ({ signal }) => callApi("getCurrentUser", { signal }),
  });
  const manages = canManageMembers(organization.role);

  return (
    <>
      <Breadcrumbs items={[{ label: organization.name }]} />
      <h1 className="mt-2 text-2xl font-semibold">Members</h1>
      <Section title="People in this organization">
        {manages && (
          <p id="role-notice" className="text-sm text-slate-600">
            {IDENTICAL_ROLES_NOTICE}
          </p>
        )}
        {members.isPending ? (
          <Loading label="Loading members…" />
        ) : members.isError ? (
          <QueryFailure
            error={members.error}
            what="the members of this organization"
            onRetry={() => void members.refetch()}
          />
        ) : members.items.length === 0 ? (
          <Empty>No members.</Empty>
        ) : (
          <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
            {members.items.map((member) => (
              <MemberRow
                key={member.id}
                member={member}
                isMe={me.data?.id === member.userId}
              />
            ))}
          </ul>
        )}
        <LoadMore
          hasMore={members.hasNextPage}
          loading={members.isFetchingNextPage}
          onClick={() => void members.fetchNextPage()}
        />
      </Section>
      {manages && <Invitations />}
    </>
  );
}

function MemberRow({ member, isMe }: { member: Member; isMe: boolean }) {
  const organization = useOrganization();
  const organizationId = organization.id;
  const { csrfToken } = useUser();
  const client = useQueryClient();
  const roleId = useId();
  const [role, setRole] = useState(member.role);
  const [confirming, setConfirming] = useState(false);
  const [done, setDone] = useState("");
  const name = member.displayName ?? member.email ?? "Unnamed member";

  const update = useMutation({
    mutationFn: (
      change: { role: Member["role"] } | { status: Member["status"] },
    ) =>
      callApi("updateMember", {
        path: { organizationId, memberId: member.id },
        body: change,
        csrfToken,
      }),
    onSuccess: (updated) => {
      setConfirming(false);
      setDone(
        updated.status !== member.status
          ? `${name} is now ${updated.status}.`
          : `${name} is now ${updated.role}.`,
      );
      void client.invalidateQueries({ queryKey: keys.members(organizationId) });
      // A change to one's own membership changes what this page may offer.
      if (isMe)
        void client.invalidateQueries({
          queryKey: keys.organizationDetails(organizationId),
        });
    },
  });
  const changeable = canChangeMember(organization.role, member);
  const roles = assignableRoles(organization.role);

  const submitRole = (event: FormEvent) => {
    event.preventDefault();
    if (!update.isPending && role !== member.role) update.mutate({ role });
  };

  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <span className="font-medium">{name}</span>
        {isMe && <span className="text-sm text-slate-600">(you)</span>}
        {member.email && member.displayName && (
          <span className="text-sm text-slate-600">{member.email}</span>
        )}
        {member.status === "disabled" && (
          <span className="rounded border border-slate-300 bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-700">
            Disabled
          </span>
        )}
      </div>
      <p className="mt-1 text-sm text-slate-600">
        Role: {member.role} · joined {formatDate(member.joinedAt)}
      </p>
      {changeable && (
        <div className="mt-2 flex flex-wrap items-end gap-3">
          <form onSubmit={submitRole} className="flex items-end gap-2">
            <div>
              <label htmlFor={roleId} className="block text-sm font-medium">
                Role of {name}
              </label>
              <select
                id={roleId}
                value={role}
                onChange={(event) => {
                  setRole(event.target.value as Member["role"]);
                  update.reset();
                  setDone("");
                }}
                aria-describedby="role-notice"
                className="mt-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-sm"
              >
                {roles.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="submit"
              aria-disabled={update.isPending || role === member.role}
              className="rounded-md border border-slate-300 px-3 py-1 text-sm hover:bg-slate-100 aria-disabled:opacity-60"
            >
              Change role
            </button>
          </form>
          {member.status === "active" ? (
            <button
              type="button"
              onClick={() => setConfirming(true)}
              className="rounded-md border border-red-300 px-3 py-1 text-sm text-red-800 hover:bg-red-50"
            >
              Disable
            </button>
          ) : (
            <button
              type="button"
              onClick={() => update.mutate({ status: "active" })}
              className="rounded-md border border-slate-300 px-3 py-1 text-sm hover:bg-slate-100"
            >
              Enable
            </button>
          )}
        </div>
      )}
      <div className="mt-2">
        {!confirming && <FormError error={update.error} fields={[]} />}
        <Announcement message={done} />
      </div>
      <ConfirmDialog
        open={confirming}
        title={`Disable ${name}?`}
        confirmLabel="Disable member"
        pending={update.isPending}
        onConfirm={() => update.mutate({ status: "disabled" })}
        onClose={() => setConfirming(false)}
      >
        <p>
          {name} loses access to {organization.name} at once, including any
          request in progress. Invitations they sent that are still pending are
          revoked.
        </p>
        <p>You can enable them again later. Their role is kept.</p>
        {confirming && <FormError error={update.error} fields={[]} />}
      </ConfirmDialog>
    </li>
  );
}

function Invitations() {
  const organization = useOrganization();
  const organizationId = organization.id;
  const invitations = usePagedList(
    keys.invitations(organizationId),
    (cursor, signal) =>
      callApi("listInvitations", {
        path: { organizationId },
        query: { limit: PAGE_SIZE, cursor },
        signal,
      }),
  );
  return (
    <Section title="Invitations">
      <CreateInvitation />
      {invitations.isPending ? (
        <Loading label="Loading invitations…" />
      ) : invitations.isError ? (
        <QueryFailure
          error={invitations.error}
          what="the invitations of this organization"
          onRetry={() => void invitations.refetch()}
        />
      ) : invitations.items.length === 0 ? (
        <Empty>No invitations yet.</Empty>
      ) : (
        <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
          {invitations.items.map((invitation) => (
            <InvitationRow key={invitation.id} invitation={invitation} />
          ))}
        </ul>
      )}
      <LoadMore
        hasMore={invitations.hasNextPage}
        loading={invitations.isFetchingNextPage}
        onClick={() => void invitations.fetchNextPage()}
      />
    </Section>
  );
}

function CreateInvitation() {
  const organization = useOrganization();
  const organizationId = organization.id;
  const { csrfToken } = useUser();
  const client = useQueryClient();
  const idempotency = useIdempotencyKey();
  const roleId = useId();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Invitation["role"]>("viewer");

  // `isPending` shows only after the next render. A double click is faster, and its second answer, without the
  // secret, would replace the first.
  const sending = useRef(false);

  const create = useMutation({
    // The result holds the link's token: keep it only while this form shows it.
    gcTime: 0,
    onSettled: () => {
      sending.current = false;
    },
    mutationFn: () =>
      callApi("createInvitation", {
        path: { organizationId },
        body: { email: email.trim(), role },
        csrfToken,
        idempotencyKey: idempotency.key(),
      }),
    onSuccess: () => {
      idempotency.reset();
      setEmail("");
      void client.invalidateQueries({
        queryKey: keys.invitations(organizationId),
      });
    },
  });
  const errors = fieldErrors(create.error);
  const changed = (apply: () => void) => {
    // The answer to what was sent holds the link. An edit now would throw it away.
    if (sending.current) return;
    apply();
    create.reset();
    idempotency.reset();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (sending.current) return;
    sending.current = true;
    create.mutate();
  };

  return (
    <FormSection title="Invite someone">
      {create.data ? (
        <InvitationLink
          invitation={create.data.invitation}
          token={create.data.token}
          onDone={() => create.reset()}
        />
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <TextField
            label="Email"
            name="email"
            type="email"
            value={email}
            onChange={(value) => changed(() => setEmail(value))}
            error={errors.email}
            hint="They must sign in with an account that has this email address, verified."
            required
            maxLength={320}
          />
          <div>
            <label htmlFor={roleId} className="block text-sm font-medium">
              Role
            </label>
            <select
              id={roleId}
              name="role"
              value={role}
              onChange={(event) =>
                changed(() => setRole(event.target.value as Invitation["role"]))
              }
              aria-describedby={`${roleId}-notice`}
              className="mt-1 block rounded-md border border-slate-300 bg-white px-3 py-2"
            >
              {(
                ["admin", "operator", "engineer", "viewer", "auditor"] as const
              ).map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
            <p id={`${roleId}-notice`} className="mt-1 text-sm text-slate-600">
              {IDENTICAL_ROLES_NOTICE} Owners are made from existing members.
            </p>
          </div>
          <FormError error={create.error} fields={["email", "role"]} />
          <SubmitButton pending={create.isPending}>
            Create invitation
          </SubmitButton>
        </form>
      )}
    </FormSection>
  );
}

/**
 * The invitation link, shown once. The token is in the fragment, which browsers never send to a
 * server (ADR-0004, section 6). It stays in memory only, until "Done" or leaving the page.
 */
function InvitationLink({
  invitation,
  token,
  onDone,
}: {
  invitation: Invitation;
  token: string | undefined;
  onDone: () => void;
}) {
  if (!token)
    return (
      <AlreadyShown onDone={onDone}>
        <p>
          An invitation for {invitation.email} already exists, and its link was
          shown when it was created. If the link was lost, revoke the invitation
          and invite them again.
        </p>
      </AlreadyShown>
    );
  return (
    <OneTimeValue
      label="Invitation link"
      value={`${window.location.origin}/invitations/accept#token=${token}`}
      copyLabel="Copy link"
      onDone={onDone}
    >
      <p>
        Invitation created for {invitation.email} as {invitation.role}. Send
        them this link. It is shown only once, works once, and expires{" "}
        {formatDate(invitation.expiresAt)}.
      </p>
    </OneTimeValue>
  );
}

const STATUS_STYLES: Record<Invitation["status"], string> = {
  pending: "border-sky-300 bg-sky-50 text-sky-900",
  accepted: "border-emerald-300 bg-emerald-50 text-emerald-900",
  revoked: "border-slate-300 bg-slate-100 text-slate-700",
  expired: "border-amber-300 bg-amber-50 text-amber-900",
};

function InvitationRow({ invitation }: { invitation: Invitation }) {
  const organization = useOrganization();
  const organizationId = organization.id;
  const { csrfToken } = useUser();
  const client = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const revoke = useMutation({
    mutationFn: () =>
      callApi("revokeInvitation", {
        path: { organizationId, invitationId: invitation.id },
        csrfToken,
      }),
    onSuccess: () => {
      setConfirming(false);
      void client.invalidateQueries({
        queryKey: keys.invitations(organizationId),
      });
    },
  });
  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-3">
      <span className="font-medium">{invitation.email}</span>
      <span className="text-sm text-slate-600">{invitation.role}</span>
      <span
        className={`rounded border px-2 py-0.5 text-xs font-semibold ${STATUS_STYLES[invitation.status]}`}
      >
        {invitation.status}
      </span>
      <span className="text-sm text-slate-600">
        {invitation.status === "pending"
          ? `expires ${formatDate(invitation.expiresAt)}`
          : `sent ${formatDate(invitation.createdAt)}`}
      </span>
      {invitation.status === "pending" && (
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className="ml-auto rounded-md border border-red-300 px-3 py-1 text-sm text-red-800 hover:bg-red-50"
        >
          Revoke
        </button>
      )}
      <ConfirmDialog
        open={confirming}
        title={`Revoke the invitation for ${invitation.email}?`}
        confirmLabel="Revoke invitation"
        pending={revoke.isPending}
        onConfirm={() => revoke.mutate()}
        onClose={() => setConfirming(false)}
      >
        <p>
          The link stops working at once. To let them join later, invite them
          again.
        </p>
        {confirming && <FormError error={revoke.error} fields={[]} />}
      </ConfirmDialog>
    </li>
  );
}
