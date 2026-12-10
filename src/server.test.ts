import { describe, it, expect } from "vitest";
import {
  errorMessage,
  failureComment,
  isAlreadyUpToDate,
  parseLabelDescription,
  readDispatchInputs,
  tokenPermissions,
  validateRef,
} from "./server";

describe("parseLabelDescription", () => {
  it("parses a label description", () => {
    expect(parseLabelDescription("example/client/123")).toEqual({
      owner: "example",
      repo: "client",
      prNumber: 123,
    });
  });

  it("fails if the description has less than three elements", () => {
    expect(() => parseLabelDescription("example/client")).toThrowError(
      "Invalid label description format: example/client. Expected format: owner/repo/pr_number",
    );
  });

  it("fails if the description has more than three elements", () => {
    expect(() => parseLabelDescription("example/client/123/456")).toThrowError(
      "Invalid label description format",
    );
  });

  it("fails if the pull request number isn't a positive integer", () => {
    for (const n of ["abc", "0", "-1", "1.5", "0x1A", "1e3", " 42 ", "12abc"]) {
      expect(() => parseLabelDescription(`example/client/${n}`)).toThrowError(
        "the pull request number of the label description must be a positive integer",
      );
    }
  });

  it("fails if the owner or name is invalid", () => {
    expect(() => parseLabelDescription("exa mple/client/1")).toThrowError(
      "the repository owner of the label description is invalid",
    );
    expect(() => parseLabelDescription("example/../1")).toThrowError(
      "the repository name of the label description is invalid",
    );
  });
});

describe("readDispatchInputs", () => {
  const inputs = {
    repository_owner: "example",
    repository_name: "client",
    pull_request_number: "123",
  };

  it("reads the inputs", () => {
    expect(readDispatchInputs(inputs)).toEqual({
      owner: "example",
      repo: "client",
      prNumber: 123,
    });
  });

  it("fails if inputs are missing", () => {
    expect(() =>
      readDispatchInputs({ repository_owner: "example" }),
    ).toThrowError("Missing: repository_name, pull_request_number");
    expect(() => readDispatchInputs(undefined)).toThrowError(
      "Missing: repository_owner, repository_name, pull_request_number",
    );
  });

  it("fails if the pull request number isn't a positive integer", () => {
    expect(() =>
      readDispatchInputs({ ...inputs, pull_request_number: "0x1A" }),
    ).toThrowError("pull_request_number must be a positive integer");
  });

  it("fails if the owner or name is invalid", () => {
    expect(() =>
      readDispatchInputs({ ...inputs, repository_name: "client/other" }),
    ).toThrowError("repository_name is invalid");
  });
});

describe("validateRef", () => {
  it("accepts the default branch", () => {
    expect(() => validateRef("refs/heads/main", "main")).not.toThrow();
  });

  it("rejects other branches and tags", () => {
    for (const ref of ["refs/heads/feature", "refs/tags/v1.0.0", "main"]) {
      expect(() => validateRef(ref, "main")).toThrowError(
        "The server workflow must run on the default branch main",
      );
    }
  });

  it("fails if the default branch is unknown", () => {
    expect(() => validateRef("refs/heads/main", undefined)).toThrowError(
      "The default branch of the server repository isn't found",
    );
  });
});

describe("isAlreadyUpToDate", () => {
  it("returns true for the 422 error of an up-to-date branch", () => {
    expect(
      isAlreadyUpToDate({
        status: 422,
        message: "There are no new commits on the base branch.",
      }),
    ).toBe(true);
  });

  it("returns false for other errors", () => {
    for (const error of [
      { status: 422, message: "Validation Failed" },
      { status: 500, message: "There are no new commits on the base branch." },
      new Error("There are no new commits on the base branch."),
      "There are no new commits on the base branch.",
      null,
      undefined,
    ]) {
      expect(isAlreadyUpToDate(error)).toBe(false);
    }
  });
});

describe("tokenPermissions", () => {
  it("grants workflows:write if the installation has it", () => {
    expect(
      tokenPermissions({
        contents: "write",
        pull_requests: "write",
        workflows: "write",
      }),
    ).toEqual({
      pull_requests: "write",
      contents: "write",
      workflows: "write",
    });
  });

  it("doesn't grant workflows:write if the installation doesn't have it", () => {
    expect(
      tokenPermissions({ contents: "write", pull_requests: "write" }),
    ).toEqual({
      pull_requests: "write",
      contents: "write",
    });
  });
});

describe("errorMessage", () => {
  it("gets the message of an error", () => {
    expect(errorMessage(new Error("foo"))).toBe("foo");
    expect(errorMessage({ status: 422, message: "bar" })).toBe("bar");
  });

  it("returns unknown error if the message isn't found", () => {
    for (const error of ["foo", null, undefined, { message: 1 }]) {
      expect(errorMessage(error)).toBe("unknown error");
    }
  });
});

describe("failureComment", () => {
  const workflowUrl = "https://github.com/foo/server/actions/runs/1";

  it("shows how to fix a merge conflict", () => {
    expect(
      failureComment(
        new Error(
          "merge conflict between base and head - https://docs.github.com/rest/pulls/pulls#update-a-pull-request-branch",
        ),
        workflowUrl,
      ),
    ).toBe(`## :x: Failed to update the branch

The base branch conflicts with this pull request. Please merge the base branch and resolve the conflicts on your side.

\`\`\`
merge conflict between base and head - https://docs.github.com/rest/pulls/pulls#update-a-pull-request-branch
\`\`\`

[Workflow](https://github.com/foo/server/actions/runs/1)`);
  });

  it("shows how to fix the lack of the workflows permission, and the fence isn't closed by the message", () => {
    const message =
      "refusing to allow a GitHub App to create or update workflow `.github/workflows/test.yaml` without `workflows` permission - https://docs.github.com/rest/pulls/pulls#update-a-pull-request-branch";
    expect(failureComment(new Error(message), workflowUrl))
      .toBe(`## :x: Failed to update the branch

The update includes changes to GitHub Actions workflow files, but the server GitHub App doesn't have the \`workflows:write\` permission. Please merge the base branch on your side, or ask the administrator of the server GitHub App to grant \`workflows:write\` to it.

\`\`\`
${message}
\`\`\`

[Workflow](https://github.com/foo/server/actions/runs/1)`);
  });

  it("shows how to fix the change of the head", () => {
    expect(
      failureComment(
        {
          status: 422,
          message: "expected head sha didn't match current head ref.",
        },
        workflowUrl,
      ),
    ).toContain(
      "The pull request branch was updated while updating it. Please try again.",
    );
  });

  it("doesn't show a hint for other errors", () => {
    expect(failureComment(new Error("other side closed"), workflowUrl))
      .toBe(`## :x: Failed to update the branch

\`\`\`
other side closed
\`\`\`

[Workflow](https://github.com/foo/server/actions/runs/1)`);
  });

  it("shows unknown error if the error isn't an Error", () => {
    expect(failureComment("foo", workflowUrl)).toContain(
      "```\nunknown error\n```",
    );
  });

  it("makes the fence longer than backticks in the message", () => {
    expect(failureComment(new Error("a ``` b ```` c"), workflowUrl)).toContain(
      "`````\na ``` b ```` c\n`````",
    );
  });

  it("truncates a long message", () => {
    const comment = failureComment(new Error("a".repeat(3000)), workflowUrl);
    expect(comment).toContain(`${"a".repeat(2000)}... (truncated)\n`);
    expect(comment).not.toContain("a".repeat(2001));
  });
});
