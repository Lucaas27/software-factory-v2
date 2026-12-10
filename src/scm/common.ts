import { z } from "zod";

export const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

export type ScmProvider = "github" | "bitbucket";
export type ScmOperation = "getRepository" | "listBranches" | "readFile" | "listIssues";
export type ScmReadErrorCode =
  | "invalid_input"
  | "network_error"
  | "timeout"
  | "not_found"
  | "unauthorized"
  | "rate_limited"
  | "http_error"
  | "invalid_response"
  | "response_too_large";

export class ScmReadError extends Error {
  readonly code: ScmReadErrorCode;
  readonly provider: ScmProvider;
  readonly operation: ScmOperation;
  readonly status?: number;

  constructor(
    provider: ScmProvider,
    operation: ScmOperation,
    code: ScmReadErrorCode,
    message: string,
    status?: number,
  ) {
    super(message);
    this.name = "ScmReadError";
    this.provider = provider;
    this.operation = operation;
    this.code = code;
    this.status = status;
  }
}

export type RepositoryReadOptions = {
  token: string;
  fetcher?: typeof fetch;
};

export type ScmRepository = {
  owner: string;
  name: string;
  defaultBranch: string | null;
  isPrivate: boolean;
};

export type ScmIssue = {
  number: number;
  title: string;
  body: string;
  url: string;
};

export type ScmIssuePage = {
  issues: ScmIssue[];
  // True when GitHub has more open items than this page returned.
  truncated: boolean;
};

export type ScmBranch = {
  name: string;
  target: string;
};

export type ScmBranchPage = {
  branches: ScmBranch[];
  truncated: boolean;
};

export type ScmTextFile = {
  path: string;
  ref: string;
  content: string;
};

const tokenSchema = z.string()
  .min(1)
  .max(4096)
  .refine((value) => value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value));

const repositorySegmentSchema = z.string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
  .refine((value) => value !== "." && value !== "..");

const refSchema = z.string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)
  .refine((value) =>
    !value.includes("..")
    && !value.includes("//")
    && !value.endsWith("/")
    && !value.endsWith(".lock")
    && !value.includes("@{"));

const filePathSchema = z.string()
  .min(1)
  .max(1024)
  .refine((value) => !value.includes("\\") && !/[\u0000-\u001f\u007f]/.test(value))
  .refine((value) => value.split("/").every((segment) =>
    segment.length > 0
    && segment.length <= 255
    && segment !== "."
    && segment !== ".."));

export function parseInput<T>(
  provider: ScmProvider,
  operation: ScmOperation,
  schema: z.ZodType<T>,
  input: unknown,
): T {
  const result = schema.safeParse(input);

  if (!result.success) {
    throw new ScmReadError(provider, operation, "invalid_input", "Invalid repository read input");
  }

  return result.data;
}

export const repositorySegment = repositorySegmentSchema;
export const refName = refSchema;
export const filePath = filePathSchema;
export const accessToken = tokenSchema;

type RequestOptions = {
  provider: ScmProvider;
  operation: ScmOperation;
  apiRoot: string;
  endpoint: string;
  token: string;
  fetcher: typeof fetch;
  accept: string;
};

export type BoundedResponse = {
  body: Uint8Array;
  headers: Headers;
};

export async function boundedGet(options: RequestOptions): Promise<BoundedResponse> {
  const url = new URL(options.endpoint, options.apiRoot);
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response: Response;

  try {
    response = await options.fetcher(url, {
      method: "GET",
      redirect: "error",
      signal,
      headers: {
        Accept: options.accept,
        Authorization: `Bearer ${options.token}`,
      },
    });
  } catch (error) {
    const timedOut = signal.aborted
      || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
    const code = timedOut ? "timeout" : "network_error";
    const message = timedOut ? "Repository request timed out" : "Repository request failed";
    throw new ScmReadError(options.provider, options.operation, code, message);
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);

    const code: ScmReadErrorCode = response.status === 404
      ? "not_found"
      : response.status === 401
        ? "unauthorized"
        : response.status === 429
          ? "rate_limited"
          : "http_error";
    throw new ScmReadError(
      options.provider,
      options.operation,
      code,
      `Repository request returned HTTP ${response.status}`,
      response.status,
    );
  }

  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new ScmReadError(
      options.provider,
      options.operation,
      "response_too_large",
      "Repository response exceeded the size limit",
    );
  }

  const reader = response.body?.getReader();
  if (!reader) {
    return { body: new Uint8Array(), headers: response.headers };
  }

  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new ScmReadError(
          options.provider,
          options.operation,
          "response_too_large",
          "Repository response exceeded the size limit",
        );
      }

      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ScmReadError) {
      throw error;
    }

    const timedOut = signal.aborted
      || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
    throw new ScmReadError(
      options.provider,
      options.operation,
      timedOut ? "timeout" : "network_error",
      timedOut ? "Repository request timed out" : "Could not read repository response",
    );
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { body, headers: response.headers };
}

export function parseJson<T>(
  provider: ScmProvider,
  operation: ScmOperation,
  body: Uint8Array,
  schema: z.ZodType<T>,
): T {
  let value: unknown;

  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw new ScmReadError(
      provider,
      operation,
      "invalid_response",
      "Repository API returned invalid JSON",
    );
  }

  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ScmReadError(
      provider,
      operation,
      "invalid_response",
      "Repository API returned data in an unexpected format",
    );
  }

  return result.data;
}

export function parseTextFile(
  provider: ScmProvider,
  operation: ScmOperation,
  path: string,
  ref: string,
  bytes: Uint8Array,
): ScmTextFile {
  try {
    return {
      path,
      ref,
      content: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    };
  } catch {
    throw new ScmReadError(
      provider,
      operation,
      "invalid_response",
      "Repository file is not valid UTF-8 text",
    );
  }
}
