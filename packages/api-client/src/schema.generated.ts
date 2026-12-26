// Generated from docs/api/openapi.json by `make openapi`. Do not edit.

export type paths = {
    "/api/v1/health/live": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** The process is running */
        get: operations["getLiveness"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/health/ready": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** The service can accept requests */
        get: operations["getReadiness"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/me": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** The signed-in user */
        get: operations["getCurrentUser"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/me/organizations": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Organizations in which the caller is an active member */
        get: operations["listMyOrganizations"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Create an organization and become its owner */
        post: operations["createOrganization"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Organization details */
        get: operations["getOrganization"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /** Rename an organization */
        patch: operations["updateOrganization"];
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/members": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Members of an organization, in the order they joined */
        get: operations["listMembers"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/members/{memberId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Change a member's role or status
         * @description Only owners can make or change owners. The last active owner cannot step down.
         */
        patch: operations["updateMember"];
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/members/invitations": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Invitations of an organization, newest first */
        get: operations["listInvitations"];
        put?: never;
        /**
         * Invite someone by email
         * @description Returns `token` only once. Build the invitation link with the token in the URL fragment, so that it never reaches a server log. A repeated request returns the invitation without the token.
         */
        post: operations["createInvitation"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/members/invitations/{invitationId}/revoke": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Revoke a pending invitation */
        post: operations["revokeInvitation"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/invitations/accept": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Join an organization with an invitation token
         * @description The signed-in user's verified email must match the invitation. Every refusal returns the same INVITATION_INVALID.
         */
        post: operations["acceptInvitation"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/projects": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Projects of an organization, newest first by default */
        get: operations["listProjects"];
        put?: never;
        /**
         * Create a project
         * @description Slugs are unique within the organization and never change.
         */
        post: operations["createProject"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/projects/{projectId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Project details */
        get: operations["getProject"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Rename, describe, archive or restore a project
         * @description An archived project keeps its systems but accepts no new ones.
         */
        patch: operations["updateProject"];
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/systems": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Systems of an organization, newest first by default */
        get: operations["listSystems"];
        put?: never;
        /**
         * Register a system in a project
         * @description The project must be active. Slugs are unique within the organization and never change.
         */
        post: operations["createSystem"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/systems/{systemId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** System details */
        get: operations["getSystem"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Change a system's name, owner, tags or status
         * @description A system's project and slug never change.
         */
        patch: operations["updateSystem"];
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/environments": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Environments of an organization, newest first by default */
        get: operations["listEnvironments"];
        put?: never;
        /**
         * Register an environment of a system
         * @description The system must be active. Names are unique within the system.
         */
        post: operations["createEnvironment"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/services": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Services of an organization, newest first by default */
        get: operations["listServices"];
        put?: never;
        /**
         * Register a service of a system
         * @description The system must be active, and every environment must belong to it. Names are unique within the system. An organization has at most `TENANT_MAX_REGISTERED_SERVICES` services.
         */
        post: operations["createService"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/agent-credentials": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Agent credentials of an organization, newest first
         * @description Tokens are never listed: they are shown once, at creation.
         */
        get: operations["listAgentCredentials"];
        put?: never;
        /**
         * Create an agent credential
         * @description Returns `token` only once: store it in the producer's secret store. A repeated request returns the credential as it was created, without the token. The environment's project and system must be active, and a service must be linked to the environment. An environment has at most 20 active credentials. Each expires after `AGENT_CREDENTIAL_TTL_DAYS`. If the response is lost, the token cannot be recovered: revoke that credential and create another.
         */
        post: operations["createAgentCredential"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/agent-credentials/{credentialId}/revoke": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Revoke an agent credential
         * @description Takes effect immediately, after batches already being written, and cannot be undone. Revoking a revoked credential changes nothing. A 503 means the outcome is unknown: send it again until it returns 200 with status `revoked`.
         */
        post: operations["revokeAgentCredential"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/events": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Events of an organization, newest first by default
         * @description Sorted by event time, then record ID. `data` is left out: read one event for it. Filters combine, and an ID that does not exist matches nothing.
         */
        get: operations["listEvents"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/events/{recordId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** One event with its data */
        get: operations["getEvent"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/correlations": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Correlations of an organization, latest event first
         * @description Summaries are written after ingestion, so they can be behind the events. For a correlation's events, list events with its `correlationId` and `environmentId`, and `order=asc`.
         */
        get: operations["listCorrelations"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/contracts": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Contracts of an organization, newest first */
        get: operations["listContracts"];
        put?: never;
        /**
         * Create a contract and its first draft
         * @description The document must validate as version 1. Its target's project and system are registered slugs, and its environment a registered name in that system, of kind sandbox, development or test; they are fixed for the contract's life. A project has one contract of each name. An organization has at most 1000 contracts. Problems are returned as `CONTRACT_VALIDATION_FAILED` with each problem's code, path, line and column.
         */
        post: operations["createContract"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/contracts/validate": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Check a contract document without saving it
         * @description With `contractId`, as a version of that contract: by default its draft, or else the next version. Without it, as a new contract. Saves nothing and always answers 200 with the problems found.
         */
        post: operations["validateContract"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/contracts/{contractId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** A contract, with its published version and draft */
        get: operations["getContract"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/contracts/{contractId}/versions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** A contract's versions, newest first */
        get: operations["listContractVersions"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/contracts/{contractId}/versions/{version}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** One version, with its text, normalized document and problems */
        get: operations["getContractVersion"];
        /**
         * Save the draft, or start the next version's draft
         * @description Saving the existing draft needs the `revision` you read; another save in between gives `REVISION_CONFLICT`. Starting a draft takes the next version number, without `revision`. A document with problems is saved and returned with them, but cannot be published. A contract has at most 100 versions.
         */
        put: operations["saveContractDraft"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/organizations/{organizationId}/contracts/{contractId}/publish": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Publish the draft you reviewed
         * @description `revision` and `checksum` are those you reviewed: a draft changed since, even in its comments, gives `CHECKSUM_MISMATCH`. Publishing makes the version immutable, and it takes effect 10 s later. Publishing a published version with its revision and checksum changes nothing. A reviewed draft whose target has since changed, for example to an archived project, gives `CONTRACT_VALIDATION_FAILED`. An organization has at most `TENANT_MAX_ACTIVE_CONTRACTS` contracts with a published version, and an event type may be used by at most 20 rules of its contracts' current versions.
         */
        post: operations["publishContractVersion"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
};
export type webhooks = Record<string, never>;
export type components = {
    schemas: {
        /** @description Standard error response */
        ErrorEnvelopeInput: {
            error: {
                code: string;
                message: string;
                requestId: string;
                details?: {
                    path: string;
                    code: string;
                    line?: number;
                    column?: number;
                }[];
            };
        };
        ContractProblemInput: {
            code: string;
            /** @description A JSON Pointer into the document; keys that cannot be shown are `*` */
            path: string;
            line: number;
            column: number;
        };
        ContractInput: {
            /** Format: uuid */
            id: string;
            name: string;
            /** Format: uuid */
            projectId: string;
            /** Format: uuid */
            systemId: string;
            /** Format: uuid */
            environmentId: string;
            process: string;
            /** @description The target's current slugs and environment name */
            target: {
                project: string;
                system: string;
                environment: string;
                process: string;
            };
            /** Format: uuid */
            createdBy: string;
            /** Format: date-time */
            createdAt: string;
            /** @description The latest published version, in force from `effectiveAt` */
            published: {
                version: number;
                checksum: string;
                /** Format: date-time */
                effectiveAt: string;
            } | null;
            draft: {
                version: number;
                revision: number;
                valid: boolean;
            } | null;
        };
        ContractVersionInput: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            contractId: string;
            version: number;
            /** @enum {string} */
            state: "draft" | "published";
            revision: number;
            valid: boolean;
            /** @description SHA-256 of the normalized document; null when it does not validate */
            checksum: string | null;
            changeSummary: string | null;
            /** Format: uuid */
            createdBy: string;
            /** Format: date-time */
            createdAt: string;
            /** Format: uuid */
            updatedBy: string;
            /** Format: date-time */
            updatedAt: string;
            publishedBy: string | null;
            publishedAt: string | null;
            effectiveAt: string | null;
            reviewerNote: string | null;
        };
        ContractVersionDetailInput: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            contractId: string;
            version: number;
            /** @enum {string} */
            state: "draft" | "published";
            revision: number;
            valid: boolean;
            /** @description SHA-256 of the normalized document; null when it does not validate */
            checksum: string | null;
            changeSummary: string | null;
            /** Format: uuid */
            createdBy: string;
            /** Format: date-time */
            createdAt: string;
            /** Format: uuid */
            updatedBy: string;
            /** Format: date-time */
            updatedAt: string;
            publishedBy: string | null;
            publishedAt: string | null;
            effectiveAt: string | null;
            reviewerNote: string | null;
            source: string;
            /** @description The normalized document, or null when it does not validate */
            document: {
                [key: string]: unknown;
            } | null;
            problems: components["schemas"]["ContractProblemInput"][];
        };
        AgentCredentialInput: {
            /** Format: uuid */
            id: string;
            name: string;
            /** Format: uuid */
            environmentId: string;
            serviceId: string | null;
            scopes: "events:write"[];
            /** @enum {string} */
            status: "active" | "expired" | "revoked";
            /** Format: date-time */
            expiresAt: string;
            /** Format: uuid */
            createdBy: string;
            /** Format: date-time */
            createdAt: string;
            revokedAt: string | null;
            revokedBy: string | null;
        };
        /** @description An event as CloudEvents 1.0 JSON, without `data`. Every value but the `cos` attributes and the scope comes from the producer: show it as text only. */
        ListedEventInput: {
            /** @constant */
            specversion: "1.0";
            /** @description The producer's event ID */
            id: string;
            source: string;
            type: string;
            /** @description As the producer sent it, in any offset */
            time: string;
            correlationid: string;
            datacontenttype?: string;
            subject?: string;
            dataschema?: string;
            causationid?: string;
            traceparent?: string;
            tracestate?: string;
            sequence?: string;
            /** Format: uuid */
            tenantid: string;
            /** Format: uuid */
            projectid: string;
            /** Format: uuid */
            systemid: string;
            /** Format: uuid */
            environmentid: string;
            /** Format: uuid */
            serviceid?: string;
            /**
             * Format: uuid
             * @description The record ID
             */
            cosrecordid: string;
            /**
             * Format: date-time
             * @description When the gateway received it
             */
            cosreceivedtime: string;
            /** @description `time` and the receipt time differ by more than allowed */
            cosclockskew: boolean;
        } & {
            [key: string]: string | boolean | number;
        };
        /** @description An event as CloudEvents 1.0 JSON. */
        EventInput: {
            /** @constant */
            specversion: "1.0";
            /** @description The producer's event ID */
            id: string;
            source: string;
            type: string;
            /** @description As the producer sent it, in any offset */
            time: string;
            correlationid: string;
            datacontenttype?: string;
            subject?: string;
            dataschema?: string;
            causationid?: string;
            traceparent?: string;
            tracestate?: string;
            sequence?: string;
            /** Format: uuid */
            tenantid: string;
            /** Format: uuid */
            projectid: string;
            /** Format: uuid */
            systemid: string;
            /** Format: uuid */
            environmentid: string;
            /** Format: uuid */
            serviceid?: string;
            /**
             * Format: uuid
             * @description The record ID
             */
            cosrecordid: string;
            /**
             * Format: date-time
             * @description When the gateway received it
             */
            cosreceivedtime: string;
            /** @description `time` and the receipt time differ by more than allowed */
            cosclockskew: boolean;
            /** @description Untrusted application data. Numbers are exact, and can be larger or more precise than a JavaScript number. */
            data: {
                [key: string]: unknown;
            };
        } & {
            [key: string]: string | boolean | number;
        };
        CorrelationInput: {
            /** Format: uuid */
            environmentId: string;
            correlationId: string;
            /** Format: date-time */
            firstEventTime: string;
            /** Format: date-time */
            lastEventTime: string;
            eventCount: number;
            latestType: string;
            /** Format: uuid */
            latestRecordId: string;
        };
        /** @description An organization and the caller's role in it */
        OrganizationInput: {
            /** Format: uuid */
            id: string;
            name: string;
            slug: string;
            /** @enum {string} */
            status: "active" | "archived";
            /** @enum {string} */
            role: "owner" | "admin" | "operator" | "engineer" | "viewer" | "auditor";
            /** Format: date-time */
            createdAt: string;
            /** Format: date-time */
            updatedAt: string;
        };
        MemberInput: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            userId: string;
            email: string | null;
            displayName: string | null;
            /** @enum {string} */
            role: "owner" | "admin" | "operator" | "engineer" | "viewer" | "auditor";
            /** @enum {string} */
            status: "active" | "disabled";
            /** Format: date-time */
            joinedAt: string;
        };
        InvitationInput: {
            /** Format: uuid */
            id: string;
            email: string;
            /** @enum {string} */
            role: "admin" | "operator" | "engineer" | "viewer" | "auditor";
            /** @enum {string} */
            status: "pending" | "accepted" | "revoked" | "expired";
            /** Format: uuid */
            invitedBy: string;
            /** Format: date-time */
            expiresAt: string;
            /** Format: date-time */
            createdAt: string;
        };
        EnvironmentInput: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            systemId: string;
            name: string;
            /**
             * @description `production` is not accepted
             * @enum {string}
             */
            kind: "sandbox" | "development" | "test" | "staging";
            regionLabel: string | null;
            /** @enum {string} */
            status: "active" | "archived";
            /** Format: date-time */
            createdAt: string;
            /** Format: date-time */
            updatedAt: string;
        };
        ServiceInput: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            systemId: string;
            name: string;
            owner: string | null;
            tags: string[];
            environmentIds: string[];
            /** @enum {string} */
            status: "active" | "archived";
            /** Format: date-time */
            createdAt: string;
            /** Format: date-time */
            updatedAt: string;
        };
        ProjectInput: {
            /** Format: uuid */
            id: string;
            name: string;
            slug: string;
            description: string | null;
            /** @enum {string} */
            status: "active" | "archived";
            /** Format: date-time */
            createdAt: string;
            /** Format: date-time */
            updatedAt: string;
        };
        SystemInput: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            projectId: string;
            name: string;
            slug: string;
            owner: string | null;
            tags: string[];
            /** @enum {string} */
            status: "active" | "archived";
            /** Format: date-time */
            createdAt: string;
            /** Format: date-time */
            updatedAt: string;
        };
        /** @description Standard error response */
        ErrorEnvelope: {
            error: {
                code: string;
                message: string;
                requestId: string;
                details?: {
                    path: string;
                    code: string;
                    line?: number;
                    column?: number;
                }[];
            };
        };
        ContractProblem: {
            code: string;
            /** @description A JSON Pointer into the document; keys that cannot be shown are `*` */
            path: string;
            line: number;
            column: number;
        };
        Contract: {
            /** Format: uuid */
            id: string;
            name: string;
            /** Format: uuid */
            projectId: string;
            /** Format: uuid */
            systemId: string;
            /** Format: uuid */
            environmentId: string;
            process: string;
            /** @description The target's current slugs and environment name */
            target: {
                project: string;
                system: string;
                environment: string;
                process: string;
            };
            /** Format: uuid */
            createdBy: string;
            /** Format: date-time */
            createdAt: string;
            /** @description The latest published version, in force from `effectiveAt` */
            published: {
                version: number;
                checksum: string;
                /** Format: date-time */
                effectiveAt: string;
            } | null;
            draft: {
                version: number;
                revision: number;
                valid: boolean;
            } | null;
        };
        ContractVersion: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            contractId: string;
            version: number;
            /** @enum {string} */
            state: "draft" | "published";
            revision: number;
            valid: boolean;
            /** @description SHA-256 of the normalized document; null when it does not validate */
            checksum: string | null;
            changeSummary: string | null;
            /** Format: uuid */
            createdBy: string;
            /** Format: date-time */
            createdAt: string;
            /** Format: uuid */
            updatedBy: string;
            /** Format: date-time */
            updatedAt: string;
            publishedBy: string | null;
            publishedAt: string | null;
            effectiveAt: string | null;
            reviewerNote: string | null;
        };
        ContractVersionDetail: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            contractId: string;
            version: number;
            /** @enum {string} */
            state: "draft" | "published";
            revision: number;
            valid: boolean;
            /** @description SHA-256 of the normalized document; null when it does not validate */
            checksum: string | null;
            changeSummary: string | null;
            /** Format: uuid */
            createdBy: string;
            /** Format: date-time */
            createdAt: string;
            /** Format: uuid */
            updatedBy: string;
            /** Format: date-time */
            updatedAt: string;
            publishedBy: string | null;
            publishedAt: string | null;
            effectiveAt: string | null;
            reviewerNote: string | null;
            source: string;
            /** @description The normalized document, or null when it does not validate */
            document: {
                [key: string]: unknown;
            } | null;
            problems: components["schemas"]["ContractProblem"][];
        };
        AgentCredential: {
            /** Format: uuid */
            id: string;
            name: string;
            /** Format: uuid */
            environmentId: string;
            serviceId: string | null;
            scopes: "events:write"[];
            /** @enum {string} */
            status: "active" | "expired" | "revoked";
            /** Format: date-time */
            expiresAt: string;
            /** Format: uuid */
            createdBy: string;
            /** Format: date-time */
            createdAt: string;
            revokedAt: string | null;
            revokedBy: string | null;
        };
        /** @description An event as CloudEvents 1.0 JSON, without `data`. Every value but the `cos` attributes and the scope comes from the producer: show it as text only. */
        ListedEvent: {
            /** @constant */
            specversion: "1.0";
            /** @description The producer's event ID */
            id: string;
            source: string;
            type: string;
            /** @description As the producer sent it, in any offset */
            time: string;
            correlationid: string;
            datacontenttype?: string;
            subject?: string;
            dataschema?: string;
            causationid?: string;
            traceparent?: string;
            tracestate?: string;
            sequence?: string;
            /** Format: uuid */
            tenantid: string;
            /** Format: uuid */
            projectid: string;
            /** Format: uuid */
            systemid: string;
            /** Format: uuid */
            environmentid: string;
            /** Format: uuid */
            serviceid?: string;
            /**
             * Format: uuid
             * @description The record ID
             */
            cosrecordid: string;
            /**
             * Format: date-time
             * @description When the gateway received it
             */
            cosreceivedtime: string;
            /** @description `time` and the receipt time differ by more than allowed */
            cosclockskew: boolean;
        } & {
            [key: string]: string | boolean | number;
        };
        /** @description An event as CloudEvents 1.0 JSON. */
        Event: {
            /** @constant */
            specversion: "1.0";
            /** @description The producer's event ID */
            id: string;
            source: string;
            type: string;
            /** @description As the producer sent it, in any offset */
            time: string;
            correlationid: string;
            datacontenttype?: string;
            subject?: string;
            dataschema?: string;
            causationid?: string;
            traceparent?: string;
            tracestate?: string;
            sequence?: string;
            /** Format: uuid */
            tenantid: string;
            /** Format: uuid */
            projectid: string;
            /** Format: uuid */
            systemid: string;
            /** Format: uuid */
            environmentid: string;
            /** Format: uuid */
            serviceid?: string;
            /**
             * Format: uuid
             * @description The record ID
             */
            cosrecordid: string;
            /**
             * Format: date-time
             * @description When the gateway received it
             */
            cosreceivedtime: string;
            /** @description `time` and the receipt time differ by more than allowed */
            cosclockskew: boolean;
            /** @description Untrusted application data. Numbers are exact, and can be larger or more precise than a JavaScript number. */
            data: {
                [key: string]: unknown;
            };
        } & {
            [key: string]: string | boolean | number;
        };
        Correlation: {
            /** Format: uuid */
            environmentId: string;
            correlationId: string;
            /** Format: date-time */
            firstEventTime: string;
            /** Format: date-time */
            lastEventTime: string;
            eventCount: number;
            latestType: string;
            /** Format: uuid */
            latestRecordId: string;
        };
        /** @description An organization and the caller's role in it */
        Organization: {
            /** Format: uuid */
            id: string;
            name: string;
            slug: string;
            /** @enum {string} */
            status: "active" | "archived";
            /** @enum {string} */
            role: "owner" | "admin" | "operator" | "engineer" | "viewer" | "auditor";
            /** Format: date-time */
            createdAt: string;
            /** Format: date-time */
            updatedAt: string;
        };
        Member: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            userId: string;
            email: string | null;
            displayName: string | null;
            /** @enum {string} */
            role: "owner" | "admin" | "operator" | "engineer" | "viewer" | "auditor";
            /** @enum {string} */
            status: "active" | "disabled";
            /** Format: date-time */
            joinedAt: string;
        };
        Invitation: {
            /** Format: uuid */
            id: string;
            email: string;
            /** @enum {string} */
            role: "admin" | "operator" | "engineer" | "viewer" | "auditor";
            /** @enum {string} */
            status: "pending" | "accepted" | "revoked" | "expired";
            /** Format: uuid */
            invitedBy: string;
            /** Format: date-time */
            expiresAt: string;
            /** Format: date-time */
            createdAt: string;
        };
        Environment: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            systemId: string;
            name: string;
            /**
             * @description `production` is not accepted
             * @enum {string}
             */
            kind: "sandbox" | "development" | "test" | "staging";
            regionLabel: string | null;
            /** @enum {string} */
            status: "active" | "archived";
            /** Format: date-time */
            createdAt: string;
            /** Format: date-time */
            updatedAt: string;
        };
        Service: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            systemId: string;
            name: string;
            owner: string | null;
            tags: string[];
            environmentIds: string[];
            /** @enum {string} */
            status: "active" | "archived";
            /** Format: date-time */
            createdAt: string;
            /** Format: date-time */
            updatedAt: string;
        };
        Project: {
            /** Format: uuid */
            id: string;
            name: string;
            slug: string;
            description: string | null;
            /** @enum {string} */
            status: "active" | "archived";
            /** Format: date-time */
            createdAt: string;
            /** Format: date-time */
            updatedAt: string;
        };
        System: {
            /** Format: uuid */
            id: string;
            /** Format: uuid */
            projectId: string;
            name: string;
            slug: string;
            owner: string | null;
            tags: string[];
            /** @enum {string} */
            status: "active" | "archived";
            /** Format: date-time */
            createdAt: string;
            /** Format: date-time */
            updatedAt: string;
        };
    };
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
};
export type $defs = Record<string, never>;
export interface operations {
    getLiveness: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /** @enum {string} */
                        status: "ok";
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    getReadiness: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /** @enum {string} */
                        status: "ok";
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    getCurrentUser: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /** Format: uuid */
                        id: string;
                        email: string | null;
                        displayName: string | null;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    listMyOrganizations: {
        parameters: {
            query?: {
                limit?: number;
                cursor?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        items: components["schemas"]["Organization"][];
                        nextCursor: string | null;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    createOrganization: {
        parameters: {
            query?: never;
            header: {
                "idempotency-key": string;
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    name: string;
                    slug: string;
                };
            };
        };
        responses: {
            /** @description Default Response */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Organization"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    getOrganization: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Organization"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    updateOrganization: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    name: string;
                };
            };
        };
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Organization"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    listMembers: {
        parameters: {
            query?: {
                limit?: number;
                cursor?: string;
                role?: "owner" | "admin" | "operator" | "engineer" | "viewer" | "auditor";
            };
            header?: never;
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        items: components["schemas"]["Member"][];
                        nextCursor: string | null;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    updateMember: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                organizationId: string;
                memberId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    /** @enum {string} */
                    role?: "owner" | "admin" | "operator" | "engineer" | "viewer" | "auditor";
                    /** @enum {string} */
                    status?: "active" | "disabled";
                };
            };
        };
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Member"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    listInvitations: {
        parameters: {
            query?: {
                limit?: number;
                cursor?: string;
            };
            header?: never;
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        items: components["schemas"]["Invitation"][];
                        nextCursor: string | null;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    createInvitation: {
        parameters: {
            query?: never;
            header: {
                "idempotency-key": string;
            };
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    /** Format: email */
                    email: string;
                    /** @enum {string} */
                    role: "admin" | "operator" | "engineer" | "viewer" | "auditor";
                };
            };
        };
        responses: {
            /** @description Default Response */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        invitation: components["schemas"]["Invitation"];
                        token?: string;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    revokeInvitation: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                organizationId: string;
                invitationId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Invitation"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    acceptInvitation: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    token: string;
                };
            };
        };
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Organization"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    listProjects: {
        parameters: {
            query?: {
                limit?: number;
                cursor?: string;
                order?: "asc" | "desc";
                status?: "active" | "archived";
            };
            header?: never;
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        items: components["schemas"]["Project"][];
                        nextCursor: string | null;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    createProject: {
        parameters: {
            query?: never;
            header: {
                "idempotency-key": string;
            };
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    name: string;
                    slug: string;
                    /** @description An empty string removes the description */
                    description?: string | null;
                };
            };
        };
        responses: {
            /** @description Default Response */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Project"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    getProject: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                organizationId: string;
                projectId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Project"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    updateProject: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                organizationId: string;
                projectId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    name?: string;
                    /** @description An empty string removes the description */
                    description?: string | null;
                    /** @enum {string} */
                    status?: "active" | "archived";
                };
            };
        };
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Project"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    listSystems: {
        parameters: {
            query?: {
                limit?: number;
                cursor?: string;
                order?: "asc" | "desc";
                projectId?: string;
                status?: "active" | "archived";
            };
            header?: never;
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        items: components["schemas"]["System"][];
                        nextCursor: string | null;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    createSystem: {
        parameters: {
            query?: never;
            header: {
                "idempotency-key": string;
            };
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    /** Format: uuid */
                    projectId: string;
                    name: string;
                    slug: string;
                    /** @description The responsible team or person, as free text */
                    owner?: string | null;
                    /** @description Repeated tags are kept once */
                    tags?: string[];
                };
            };
        };
        responses: {
            /** @description Default Response */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["System"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    getSystem: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                organizationId: string;
                systemId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["System"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    updateSystem: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                organizationId: string;
                systemId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    name?: string;
                    /** @description The responsible team or person, as free text */
                    owner?: string | null;
                    /** @description Repeated tags are kept once */
                    tags?: string[];
                    /** @enum {string} */
                    status?: "active" | "archived";
                };
            };
        };
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["System"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    listEnvironments: {
        parameters: {
            query?: {
                limit?: number;
                cursor?: string;
                order?: "asc" | "desc";
                systemId?: string;
                projectId?: string;
            };
            header?: never;
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        items: components["schemas"]["Environment"][];
                        nextCursor: string | null;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    createEnvironment: {
        parameters: {
            query?: never;
            header: {
                "idempotency-key": string;
            };
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    /** Format: uuid */
                    systemId: string;
                    name: string;
                    /**
                     * @description `production` is not accepted
                     * @enum {string}
                     */
                    kind: "sandbox" | "development" | "test" | "staging";
                    /** @description Free text, such as a region or `local` */
                    regionLabel?: string;
                };
            };
        };
        responses: {
            /** @description Default Response */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Environment"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    listServices: {
        parameters: {
            query?: {
                limit?: number;
                cursor?: string;
                order?: "asc" | "desc";
                systemId?: string;
                environmentId?: string;
            };
            header?: never;
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        items: components["schemas"]["Service"][];
                        nextCursor: string | null;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    createService: {
        parameters: {
            query?: never;
            header: {
                "idempotency-key": string;
            };
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    /** Format: uuid */
                    systemId: string;
                    name: string;
                    /** @description The responsible team or person, as free text */
                    owner?: string | null;
                    /** @description Repeated tags are kept once */
                    tags?: string[];
                    /** @description Repeated IDs are kept once */
                    environmentIds?: string[];
                };
            };
        };
        responses: {
            /** @description Default Response */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Service"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    listAgentCredentials: {
        parameters: {
            query?: {
                limit?: number;
                cursor?: string;
                environmentId?: string;
            };
            header?: never;
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        items: components["schemas"]["AgentCredential"][];
                        nextCursor: string | null;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    createAgentCredential: {
        parameters: {
            query?: never;
            header: {
                "idempotency-key": string;
            };
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    /** @description A label for people, such as the producer's name */
                    name: string;
                    /** Format: uuid */
                    environmentId: string;
                    /**
                     * Format: uuid
                     * @description Limits the credential to events from this service
                     */
                    serviceId?: string;
                };
            };
        };
        responses: {
            /** @description Default Response */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        credential: components["schemas"]["AgentCredential"];
                        /** @description The bearer token for the ingestion gateway: `cos_agent_` and 43 base64url characters */
                        token?: string;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    revokeAgentCredential: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                organizationId: string;
                credentialId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AgentCredential"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    listEvents: {
        parameters: {
            query?: {
                limit?: number;
                cursor?: string;
                /** @description By event time: use `asc` for a correlation's timeline */
                order?: "asc" | "desc";
                environmentId?: string;
                systemId?: string;
                serviceId?: string;
                /** @description The agent credential that accepted the event */
                credentialId?: string;
                type?: string;
                /** @description 1 to 128 characters */
                correlationId?: string;
                /** @description Event time in UTC, inclusive */
                from?: string;
                /** @description Event time in UTC, exclusive */
                to?: string;
            };
            header?: never;
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        items: components["schemas"]["ListedEvent"][];
                        nextCursor: string | null;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    getEvent: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                organizationId: string;
                recordId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        event: components["schemas"]["Event"];
                        /**
                         * Format: uuid
                         * @description The agent credential that accepted the event
                         */
                        credentialId: string;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    listCorrelations: {
        parameters: {
            query?: {
                limit?: number;
                cursor?: string;
                environmentId?: string;
            };
            header?: never;
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        items: components["schemas"]["Correlation"][];
                        nextCursor: string | null;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    listContracts: {
        parameters: {
            query?: {
                limit?: number;
                cursor?: string;
                projectId?: string;
                systemId?: string;
            };
            header?: never;
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        items: components["schemas"]["Contract"][];
                        nextCursor: string | null;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    createContract: {
        parameters: {
            query?: never;
            header: {
                "idempotency-key": string;
            };
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    /** @description The contract in YAML or JSON, at most 64 KiB of UTF-8. Stored as written and shown as text. */
                    source: string;
                    changeSummary?: string;
                };
            };
        };
        responses: {
            /** @description Default Response */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Contract"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    validateContract: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                organizationId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    /** @description The contract in YAML or JSON, at most 64 KiB of UTF-8. Stored as written and shown as text. */
                    source: string;
                    /** Format: uuid */
                    contractId?: string;
                    version?: number;
                };
            };
        };
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        valid: boolean;
                        problems: components["schemas"]["ContractProblem"][];
                        checksum: string | null;
                        document: {
                            [key: string]: unknown;
                        } | null;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    getContract: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                organizationId: string;
                contractId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Contract"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    listContractVersions: {
        parameters: {
            query?: {
                limit?: number;
                cursor?: string;
            };
            header?: never;
            path: {
                organizationId: string;
                contractId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        items: components["schemas"]["ContractVersion"][];
                        nextCursor: string | null;
                    };
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    getContractVersion: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                organizationId: string;
                contractId: string;
                version: number;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ContractVersionDetail"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    saveContractDraft: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                organizationId: string;
                contractId: string;
                version: number;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    /** @description The contract in YAML or JSON, at most 64 KiB of UTF-8. Stored as written and shown as text. */
                    source: string;
                    changeSummary?: string;
                    revision?: number;
                };
            };
        };
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ContractVersionDetail"];
                };
            };
            /** @description Default Response */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ContractVersionDetail"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
    publishContractVersion: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                organizationId: string;
                contractId: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    version: number;
                    /** @description The revision you reviewed, which covers the text and its comments */
                    revision: number;
                    checksum: string;
                    reviewerNote?: string;
                };
            };
        };
        responses: {
            /** @description Default Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ContractVersion"];
                };
            };
            /** @description Default Response */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorEnvelope"];
                };
            };
        };
    };
}
