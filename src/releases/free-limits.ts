// What each free plan allows, what happens at the limit, and what the upgrade costs. The factory words its usage
// warnings from this table, never from a model. Every number was read off the vendor's pricing page on `checked`.
// The usage check only suggests an upgrade: nothing here is ever bought or switched on by the factory.

export type FreeLimit = {
  metric: string;
  /** How the metric is named in a message, e.g. "Workers requests". */
  words: string;
  /** In base units: requests, rows, bytes, emails, users or builds. */
  limit: number;
  /** "day" and "month" restart; "now" is a level that stays until data is deleted. */
  period: "day" | "month" | "now";
  /** The unit shown, and what one shown unit is in base units (bytes to GB). */
  unit: string;
  divisor: number;
  atLimit: string;
  upgrade: string;
  /** True when going past the free amount is billed instead of refused. */
  bills: boolean;
  checked: string;
  link: string;
};

// D1's 500 MB per database on the Free plan (10 GB on Paid) was confirmed on this date against the D1 limits page.
const checked = "2026-12-18";
const workersLink = "https://developers.cloudflare.com/workers/platform/pricing/";
const d1Link = "https://developers.cloudflare.com/d1/platform/pricing/";
const r2Link = "https://developers.cloudflare.com/r2/pricing/";
const d1Upgrade =
  "Workers Paid, $5 a month, which includes 25 billion rows read and 50 million rows written a month and 5 GB of storage, then $0.001 per million rows read, $1.00 per million rows written and $0.75 per GB-month";
const r2Bills =
  "R2 charges $0.015 per GB-month of Standard storage (rising to $0.0185 for new subscriptions from 2027-01-01), $4.50 per million Class A operations (writes and lists) and $0.36 per million Class B operations (reads) past the free amount";

export const freeLimits: readonly FreeLimit[] = [
  {
    metric: "workers_requests",
    words: "Workers requests",
    limit: 100_000,
    period: "day",
    unit: "requests",
    divisor: 1,
    atLimit: "requests fail with error 1027 until 00:00 UTC",
    upgrade: "Workers Paid, $5 a month, which includes 10 million requests a month, then $0.30 per extra million",
    bills: false,
    checked,
    link: workersLink,
  },
  {
    metric: "d1_rows_read",
    words: "D1 rows read",
    limit: 5_000_000,
    period: "day",
    unit: "rows",
    divisor: 1,
    atLimit: "database queries fail until 00:00 UTC",
    upgrade: d1Upgrade,
    bills: false,
    checked,
    link: d1Link,
  },
  {
    metric: "d1_rows_written",
    words: "D1 rows written",
    limit: 100_000,
    period: "day",
    unit: "rows",
    divisor: 1,
    atLimit: "database queries fail until 00:00 UTC",
    upgrade: d1Upgrade,
    bills: false,
    checked,
    link: d1Link,
  },
  {
    metric: "d1_storage",
    words: "D1 storage",
    limit: 5_000_000_000,
    period: "now",
    unit: "GB",
    divisor: 1_000_000_000,
    atLimit: "writes fail until data is deleted",
    upgrade: d1Upgrade,
    bills: false,
    checked,
    link: d1Link,
  },
  {
    // The size limit of one database, read per database ID. The account's 5 GB above is kept as its own metric.
    metric: "d1_database_size",
    words: "D1 database size",
    limit: 500_000_000,
    period: "now",
    unit: "MB",
    divisor: 1_000_000,
    atLimit: "writes to that database fail until data is deleted",
    upgrade: d1Upgrade,
    bills: false,
    checked,
    link: "https://developers.cloudflare.com/d1/platform/limits/",
  },
  {
    metric: "r2_storage",
    words: "R2 storage",
    limit: 10_000_000_000,
    period: "now",
    unit: "GB",
    divisor: 1_000_000_000,
    atLimit: "R2 keeps working and bills the extra storage",
    upgrade: r2Bills,
    bills: true,
    checked,
    link: r2Link,
  },
  {
    metric: "r2_class_a",
    words: "R2 Class A operations",
    limit: 1_000_000,
    period: "month",
    unit: "operations",
    divisor: 1,
    atLimit: "R2 keeps working and bills the extra operations",
    upgrade: r2Bills,
    bills: true,
    checked,
    link: r2Link,
  },
  {
    metric: "r2_class_b",
    words: "R2 Class B operations",
    limit: 10_000_000,
    period: "month",
    unit: "operations",
    divisor: 1,
    atLimit: "R2 keeps working and bills the extra operations",
    upgrade: r2Bills,
    bills: true,
    checked,
    link: r2Link,
  },
  {
    metric: "resend_daily",
    words: "Resend emails yesterday",
    limit: 100,
    period: "day",
    unit: "emails",
    divisor: 1,
    atLimit: "Resend refuses to send more emails until the next day",
    upgrade: "Resend Pro, $20 a month for 50,000 emails a month, then $0.90 per extra 1,000",
    bills: false,
    checked,
    link: "https://resend.com/pricing",
  },
  {
    metric: "resend_monthly",
    words: "Resend emails this month",
    limit: 3_000,
    period: "month",
    unit: "emails",
    divisor: 1,
    atLimit: "Resend refuses to send more emails until next month",
    upgrade: "Resend Pro, $20 a month for 50,000 emails a month, then $0.90 per extra 1,000",
    bills: false,
    checked,
    link: "https://resend.com/pricing",
  },
  {
    metric: "expo_updates_mau",
    words: "Expo update users",
    limit: 1_000,
    period: "month",
    unit: "users",
    divisor: 1,
    atLimit: "updates stop reaching new users",
    upgrade: "Expo Starter, $19 a month plus usage, which covers 3,000 update users",
    bills: false,
    checked,
    link: "https://expo.dev/pricing",
  },
  {
    // The free plan's 15 Android and 15 iOS builds a month, as one number. Expo's own limit for the account is not read.
    metric: "expo_builds",
    words: "Expo builds",
    limit: 30,
    period: "month",
    unit: "builds",
    divisor: 1,
    atLimit: "no more builds this month on the free plan",
    upgrade: "Expo Starter, $19 a month plus usage, which includes $45 of build credit",
    bills: false,
    checked,
    link: "https://expo.dev/pricing",
  },
];

export function limitOf(metric: string): FreeLimit | undefined {
  return freeLimits.find((one) => one.metric === metric);
}

// R2 charges by the kind of operation. Anything not listed (DeleteObject, DeleteBucket, AbortMultipartUpload) is free.
export const r2ClassA: ReadonlySet<string> = new Set([
  "ListBuckets",
  "PutBucket",
  "ListObjects",
  "PutObject",
  "CopyObject",
  "CompleteMultipartUpload",
  "CreateMultipartUpload",
  "LifecycleStorageTierTransition",
  "ListMultipartUploads",
  "UploadPart",
  "UploadPartCopy",
  "ListParts",
  "PutBucketEncryption",
  "PutBucketCors",
  "PutBucketLifecycleConfiguration",
]);
export const r2ClassB: ReadonlySet<string> = new Set([
  "HeadBucket",
  "HeadObject",
  "GetObject",
  "UsageSummary",
  "GetBucketEncryption",
  "GetBucketLocation",
  "GetBucketCors",
  "GetBucketLifecycleConfiguration",
]);

// Free operations: they are not counted, and so they are not worth a log line either.
export const r2FreeOperations: ReadonlySet<string> = new Set(["DeleteObject", "DeleteBucket", "AbortMultipartUpload"]);
