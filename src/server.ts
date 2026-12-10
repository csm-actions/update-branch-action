import * as core from "@actions/core";
import * as github from "@actions/github";
import * as githubAppToken from "@suzuki-shunsuke/github-app-token";
import { deleteLabel } from "./delete_label";
import { newAppOctokit } from "./app_octokit";

export type Request = {
  owner: string;
  repo: string;
  prNumber: number;
};

// GitHub owner and repository names consist of alphanumerics, "-", "_", and ".".
const validateName = (key: string, value: string): string => {
  if (!/^[A-Za-z0-9_.-]+$/.test(value) || /^\.+$/.test(value)) {
    throw new Error(`${key} is invalid: ${value}`);
  }
  return value;
};

/**
 * Parses a pull request number strictly.
 * Number() and parseInt() accept values such as "0x1A", "1e3", " 42 ",
 * and "123abc", so the format is checked first.
 */
const parsePRNumber = (key: string, value: string): number => {
  const n = Number(value);
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(n)) {
    throw new Error(`${key} must be a positive integer, got ${value}`);
  }
  return n;
};

export const parseLabelDescription = (description: string): Request => {
  // Format: "owner/repo/pr_number"
  const parts = description.split("/");
  if (parts.length !== 3) {
    throw new Error(
      `Invalid label description format: ${description}. Expected format: owner/repo/pr_number`,
    );
  }
  return {
    owner: validateName(
      "the repository owner of the label description",
      parts[0],
    ),
    repo: validateName(
      "the repository name of the label description",
      parts[1],
    ),
    prNumber: parsePRNumber(
      "the pull request number of the label description",
      parts[2],
    ),
  };
};

const dispatchInputNames = [
  "repository_owner",
  "repository_name",
  "pull_request_number",
] as const;

/**
 * Reads the pull request from the inputs of a workflow_dispatch event, which
 * the client action sets.
 */
export const readDispatchInputs = (
  inputs: Record<string, unknown> | undefined,
): Request => {
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of dispatchInputNames) {
    const value = inputs?.[name];
    if (typeof value !== "string" || !value) {
      missing.push(name);
      continue;
    }
    values[name] = value;
  }
  if (missing.length > 0) {
    throw new Error(
      `The workflow_dispatch event must have the inputs ${dispatchInputNames.join(", ")}. Missing: ${missing.join(", ")}`,
    );
  }
  return {
    owner: validateName("repository_owner", values.repository_owner),
    repo: validateName("repository_name", values.repository_name),
    prNumber: parsePRNumber("pull_request_number", values.pull_request_number),
  };
};

/**
 * Fails unless a workflow_dispatch event runs on the default branch.
 *
 * Unlike a label event, which always runs the workflow on the default branch,
 * workflow_dispatch lets the client choose any branch or tag of the server
 * repository, where an old and vulnerable server workflow may remain.
 * The default branch is read from the event payload, so no API call is needed.
 */
export const validateRef = (
  ref: string,
  defaultBranch: string | undefined,
): void => {
  if (!defaultBranch) {
    throw new Error(
      "The default branch of the server repository isn't found in the event payload",
    );
  }
  if (ref !== `refs/heads/${defaultBranch}`) {
    throw new Error(
      `The server workflow must run on the default branch ${defaultBranch}, but got ${ref}`,
    );
  }
};

/**
 * Reads the pull request to update.
 *
 * When the server workflow is run by a workflow_dispatch event, it's read from
 * the inputs of the event. Otherwise it's read from the label
 * (labels:created event), and the label is deleted.
 */
const readRequest = async (): Promise<Request> => {
  if (github.context.eventName === "workflow_dispatch") {
    validateRef(
      github.context.ref,
      github.context.payload.repository?.default_branch,
    );
    return readDispatchInputs(github.context.payload.inputs);
  }
  const labelDescription = core.getInput("label_description", {
    required: false,
  });
  const labelName = core.getInput("label_name", {
    required: false,
  });
  if (!labelDescription) {
    throw new Error("Label description is required");
  }
  await deleteLabel(labelName);
  return parseLabelDescription(labelDescription);
};

export const action = async () => {
  const { owner, repo, prNumber } = await readRequest();

  const appOctokit = newAppOctokit();
  const installation = await githubAppToken.getInstallation({
    octokit: appOctokit,
    owner: owner,
  });
  const permissions = tokenPermissions(installation.permissions);
  if (permissions.workflows === "write") {
    core.info(
      "The GitHub App installation has workflows:write, so the token is granted workflows:write",
    );
  } else {
    core.info(
      "The GitHub App installation doesn't have workflows:write, so the token isn't granted workflows:write. Updating a branch fails if the base branch changes workflow files",
    );
  }
  core.info(
    `creating a GitHub App token: ${JSON.stringify({
      owner: owner,
      repositories: [repo],
      permissions: permissions,
    })}`,
  );
  const token = await githubAppToken.create({
    octokit: appOctokit,
    owner: owner,
    repositories: [repo],
    permissions: permissions,
    installation: installation,
  });

  const octokit = github.getOctokit(token.token);

  try {
    core.notice(
      `Updating a PR branch: ${process.env.GITHUB_SERVER_URL}/${owner}/${repo}/pull/${prNumber}`,
    );
    await octokit.rest.pulls.updateBranch({
      owner,
      repo,
      pull_number: prNumber,
    });
  } catch (error) {
    if (isAlreadyUpToDate(error)) {
      core.notice("The branch is already up to date. Skipping the update.");
      return;
    }
    // Post error comment to PR
    const workflowUrl = `${process.env.GITHUB_SERVER_URL}/${github.context.repo.owner}/${github.context.repo.repo}/actions/runs/${github.context.runId}`;
    try {
      await octokit.rest.issues.createComment({
        owner,
        repo,
        issue_number: prNumber,
        body: failureComment(error, workflowUrl),
      });
    } catch (commentError) {
      // Don't hide the error of updating the branch.
      core.warning(
        `failed to post a comment to the pull request: ${errorMessage(commentError)}`,
      );
    }
    throw error;
  } finally {
    await revoke(token);
  }
};

/**
 * Decides the permissions of the token by the permissions of the GitHub App
 * installation.
 *
 * workflows:write is granted only when the installation has it, because
 * GitHub fails to create a token with a permission the installation doesn't
 * have. It's required to merge a base branch which changes workflow files.
 */
export const tokenPermissions = (
  installationPermissions: githubAppToken.Permissions,
): githubAppToken.Permissions => {
  const permissions: githubAppToken.Permissions = {
    pull_requests: "write",
    contents: "write",
  };
  if (installationPermissions.workflows === "write") {
    permissions.workflows = "write";
  }
  return permissions;
};

const maxErrorMessageLength = 2000;

/** Gets the message of an error, which may not be an Error. */
export const errorMessage = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "object" && error !== null) {
    const { message } = error as { message?: unknown };
    if (typeof message === "string") {
      return message;
    }
  }
  return "unknown error";
};

const hints: { pattern: string; hint: string }[] = [
  {
    pattern: "merge conflict between base and head",
    hint: "The base branch conflicts with this pull request. Please merge the base branch and resolve the conflicts on your side.",
  },
  {
    pattern: "without `workflows` permission",
    hint: "The update includes changes to GitHub Actions workflow files, but the server GitHub App doesn't have the `workflows:write` permission. Please merge the base branch on your side, or ask the administrator of the server GitHub App to grant `workflows:write` to it.",
  },
  {
    pattern: "expected head sha didn't match current head ref",
    hint: "The pull request branch was updated while updating it. Please try again.",
  },
];

/** Returns how to fix a common error, or undefined for other errors. */
export const hint = (message: string): string | undefined =>
  hints.find((h) => message.includes(h.pattern))?.hint;

/**
 * Wraps a text in a code block.
 * The fence is longer than any run of backticks in the text, so that the text
 * can't close the code block and is never rendered as Markdown.
 */
const codeBlock = (text: string): string => {
  const longest = Math.max(
    0,
    ...(text.match(/`+/g) ?? []).map((run) => run.length),
  );
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
};

/**
 * Builds the comment posted to a pull request when updating the branch fails.
 *
 * The comment contains the error message, so that people who can't see the
 * server workflow run, which is often in a private repository, can know the
 * cause, and how to fix it for common errors.
 */
export const failureComment = (error: unknown, workflowUrl: string): string => {
  const fullMessage = errorMessage(error);
  const message =
    fullMessage.length > maxErrorMessageLength
      ? `${fullMessage.slice(0, maxErrorMessageLength)}... (truncated)`
      : fullMessage;
  const lines = ["## :x: Failed to update the branch", ""];
  const h = hint(fullMessage);
  if (h) {
    lines.push(h, "");
  }
  lines.push(codeBlock(message), "", `[Workflow](${workflowUrl})`);
  return lines.join("\n");
};

// The update-a-pull-request-branch API returns 422 when the head branch already contains the base branch.
// https://docs.github.com/rest/pulls/pulls#update-a-pull-request-branch
export const isAlreadyUpToDate = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const { status, message } = error as { status?: unknown; message?: unknown };
  return (
    status === 422 &&
    typeof message === "string" &&
    message.includes("There are no new commits on the base branch")
  );
};

export const revoke = async (token: githubAppToken.Token) => {
  if (!token) {
    return;
  }
  if (token.expiresAt && githubAppToken.hasExpired(token.expiresAt)) {
    core.info("GitHub App token has already expired");
    return;
  }
  core.info("Revoking GitHub App token");
  return githubAppToken.revoke(token.token, {
    baseUrl: github.context.apiUrl,
  });
};
