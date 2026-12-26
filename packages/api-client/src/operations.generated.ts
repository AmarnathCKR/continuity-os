// Generated from docs/api/openapi.json by `make openapi`. Do not edit.

/** Method and path of every API operation, by operationId. */
export const OPERATIONS = {
  "getLiveness": {
    "method": "GET",
    "path": "/api/v1/health/live"
  },
  "getReadiness": {
    "method": "GET",
    "path": "/api/v1/health/ready"
  },
  "getCurrentUser": {
    "method": "GET",
    "path": "/api/v1/me"
  },
  "listMyOrganizations": {
    "method": "GET",
    "path": "/api/v1/me/organizations"
  },
  "createOrganization": {
    "method": "POST",
    "path": "/api/v1/organizations"
  },
  "getOrganization": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}"
  },
  "updateOrganization": {
    "method": "PATCH",
    "path": "/api/v1/organizations/{organizationId}"
  },
  "listMembers": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/members"
  },
  "updateMember": {
    "method": "PATCH",
    "path": "/api/v1/organizations/{organizationId}/members/{memberId}"
  },
  "listInvitations": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/members/invitations"
  },
  "createInvitation": {
    "method": "POST",
    "path": "/api/v1/organizations/{organizationId}/members/invitations"
  },
  "revokeInvitation": {
    "method": "POST",
    "path": "/api/v1/organizations/{organizationId}/members/invitations/{invitationId}/revoke"
  },
  "acceptInvitation": {
    "method": "POST",
    "path": "/api/v1/invitations/accept"
  },
  "listProjects": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/projects"
  },
  "createProject": {
    "method": "POST",
    "path": "/api/v1/organizations/{organizationId}/projects"
  },
  "getProject": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/projects/{projectId}"
  },
  "updateProject": {
    "method": "PATCH",
    "path": "/api/v1/organizations/{organizationId}/projects/{projectId}"
  },
  "listSystems": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/systems"
  },
  "createSystem": {
    "method": "POST",
    "path": "/api/v1/organizations/{organizationId}/systems"
  },
  "getSystem": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/systems/{systemId}"
  },
  "updateSystem": {
    "method": "PATCH",
    "path": "/api/v1/organizations/{organizationId}/systems/{systemId}"
  },
  "listEnvironments": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/environments"
  },
  "createEnvironment": {
    "method": "POST",
    "path": "/api/v1/organizations/{organizationId}/environments"
  },
  "listServices": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/services"
  },
  "createService": {
    "method": "POST",
    "path": "/api/v1/organizations/{organizationId}/services"
  },
  "listAgentCredentials": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/agent-credentials"
  },
  "createAgentCredential": {
    "method": "POST",
    "path": "/api/v1/organizations/{organizationId}/agent-credentials"
  },
  "revokeAgentCredential": {
    "method": "POST",
    "path": "/api/v1/organizations/{organizationId}/agent-credentials/{credentialId}/revoke"
  },
  "listEvents": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/events"
  },
  "getEvent": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/events/{recordId}"
  },
  "listCorrelations": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/correlations"
  },
  "listContracts": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/contracts"
  },
  "createContract": {
    "method": "POST",
    "path": "/api/v1/organizations/{organizationId}/contracts"
  },
  "validateContract": {
    "method": "POST",
    "path": "/api/v1/organizations/{organizationId}/contracts/validate"
  },
  "getContract": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/contracts/{contractId}"
  },
  "listContractVersions": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/contracts/{contractId}/versions"
  },
  "getContractVersion": {
    "method": "GET",
    "path": "/api/v1/organizations/{organizationId}/contracts/{contractId}/versions/{version}"
  },
  "saveContractDraft": {
    "method": "PUT",
    "path": "/api/v1/organizations/{organizationId}/contracts/{contractId}/versions/{version}"
  },
  "publishContractVersion": {
    "method": "POST",
    "path": "/api/v1/organizations/{organizationId}/contracts/{contractId}/publish"
  }
} as const;
