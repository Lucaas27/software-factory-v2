import { z } from "zod";

const hostnames = new Set(["github.com", "www.github.com", "bitbucket.org", "www.bitbucket.org"]);

/** What the worker tells the control plane about an attempt's delivery. Never contains credentials. */
export const deliveryReport = z
  .object({
    status: z.enum(["no_changes", "pull_request_open", "merged", "not_merged", "failed"]),
    branch: z.string().min(1).max(255),
    headSha: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
      .nullable(),
    pullRequestUrl: z
      .string()
      .url()
      .max(2048)
      .nullable()
      .refine((value) => {
        if (value === null) {
          return true;
        }

        const url = new URL(value);

        return url.protocol === "https:" && hostnames.has(url.hostname) && !url.username && !url.password;
      }, "Pull request links must be https links on github.com or bitbucket.org"),
    pullRequestNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
    detail: z.string().max(4_000),
  })
  .strict();

export type DeliveryReport = z.infer<typeof deliveryReport>;

export type StoredDelivery = DeliveryReport & { generation: number; createdAt: number };
