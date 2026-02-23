/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ClientMetadata,
  GeminiUserTier,
  LoadCodeAssistResponse,
  OnboardUserRequest,
} from './types.js';
import { UserTierId } from './types.js';
import { CodeAssistServer } from './server.js';
import type { AuthClient } from 'google-auth-library';

export class ProjectIdRequiredError extends Error {
  constructor() {
    super(
      'This account requires setting the GOOGLE_CLOUD_PROJECT or GOOGLE_CLOUD_PROJECT_ID env var. See https://goo.gle/gemini-cli-auth-docs#workspace-gca',
    );
  }
}

export interface UserData {
  projectId: string;
  userTier: UserTierId;
}

export interface SetupUserOptions {
  /**
   * Whether to include GOOGLE_CLOUD_PROJECT/GOOGLE_CLOUD_PROJECT_ID in the
   * initial Code Assist bootstrap request.
   *
   * Default: true.
   */
  preferEnvProjectId?: boolean;
}

function getEnvProjectId(): string | undefined {
  return (
    process.env['GOOGLE_CLOUD_PROJECT'] ||
    process.env['GOOGLE_CLOUD_PROJECT_ID'] ||
    undefined
  );
}

function shouldRetryWithEnvProjectId(
  error: unknown,
  preferEnvProjectId: boolean,
  envProjectId: string | undefined,
): boolean {
  return (
    !preferEnvProjectId &&
    !!envProjectId &&
    error instanceof ProjectIdRequiredError
  );
}

/**
 * Sets up the user by loading their Code Assist configuration and onboarding if needed.
 *
 * @param client - The authenticated client to use for API calls
 * @param options - Options controlling project ID resolution
 * @returns The user's project ID and tier ID
 * @throws {ProjectIdRequiredError} If no project ID is available and required
 */
export async function setupUser(
  client: AuthClient,
  options: SetupUserOptions = {},
): Promise<UserData> {
  const envProjectId = getEnvProjectId();
  const preferEnvProjectId = options.preferEnvProjectId ?? true;
  const initialProjectId = preferEnvProjectId ? envProjectId : undefined;

  try {
    return await setupUserWithProjectId(client, initialProjectId);
  } catch (error) {
    if (shouldRetryWithEnvProjectId(error, preferEnvProjectId, envProjectId)) {
      return setupUserWithProjectId(client, envProjectId);
    }
    throw error;
  }
}

async function setupUserWithProjectId(
  client: AuthClient,
  projectId: string | undefined,
): Promise<UserData> {
  const caServer = new CodeAssistServer(client, projectId, {}, '', undefined);
  const coreClientMetadata: ClientMetadata = {
    ideType: 'IDE_UNSPECIFIED',
    platform: 'PLATFORM_UNSPECIFIED',
    pluginType: 'GEMINI',
  };

  const loadRes = await caServer.loadCodeAssist({
    cloudaicompanionProject: projectId,
    metadata: {
      ...coreClientMetadata,
      duetProject: projectId,
    },
  });

  if (loadRes.currentTier) {
    if (!loadRes.cloudaicompanionProject) {
      if (projectId) {
        return {
          projectId,
          userTier: loadRes.currentTier.id,
        };
      }
      throw new ProjectIdRequiredError();
    }
    return {
      projectId: loadRes.cloudaicompanionProject,
      userTier: loadRes.currentTier.id,
    };
  }

  const tier = getOnboardTier(loadRes);

  let onboardReq: OnboardUserRequest;
  if (tier.id === UserTierId.FREE) {
    // The free tier uses a managed google cloud project. Setting a project in the `onboardUser` request causes a `Precondition Failed` error.
    onboardReq = {
      tierId: tier.id,
      cloudaicompanionProject: undefined,
      metadata: coreClientMetadata,
    };
  } else {
    onboardReq = {
      tierId: tier.id,
      cloudaicompanionProject: projectId,
      metadata: {
        ...coreClientMetadata,
        duetProject: projectId,
      },
    };
  }

  // Poll onboardUser until long running operation is complete.
  let lroRes = await caServer.onboardUser(onboardReq);
  while (!lroRes.done) {
    await new Promise((f) => setTimeout(f, 5000));
    lroRes = await caServer.onboardUser(onboardReq);
  }

  if (!lroRes.response?.cloudaicompanionProject?.id) {
    if (projectId) {
      return {
        projectId,
        userTier: tier.id,
      };
    }
    throw new ProjectIdRequiredError();
  }

  return {
    projectId: lroRes.response.cloudaicompanionProject.id,
    userTier: tier.id,
  };
}

function getOnboardTier(res: LoadCodeAssistResponse): GeminiUserTier {
  for (const tier of res.allowedTiers || []) {
    if (tier.isDefault) {
      return tier;
    }
  }
  return {
    name: '',
    description: '',
    id: UserTierId.LEGACY,
    userDefinedCloudaicompanionProject: true,
  };
}
