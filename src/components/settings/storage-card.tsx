"use client";

import { Database } from "lucide-react";
import { useEffect, useState } from "react";
import { getStorage, type StorageSize } from "../dashboard/api";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }

  return `${(bytes / (1024 * 1024)).toFixed(bytes < 100 * 1024 * 1024 ? 1 : 0)} MB`;
}

export function StorageView({ size }: { size: StorageSize }) {
  return (
    <p className="m-0 text-sm text-muted-foreground">
      The database is {formatBytes(size.bytes)}
      {size.freeBytes > 0 && ` (${formatBytes(size.freeBytes)} of it free to reuse)`}. Notes, review notes and questions
      of jobs archived more than 90 days ago are removed automatically, and the file is compacted when much of it is
      free.
    </p>
  );
}

export function StorageCard() {
  const [size, setSize] = useState<StorageSize | null>(null);

  useEffect(() => {
    getStorage().then(setSize, () => setSize(null));
  }, []);

  if (!size) {
    return null;
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Database className="size-4" aria-hidden />
          Storage
        </CardTitle>
      </CardHeader>
      <CardContent>
        <StorageView size={size} />
      </CardContent>
    </Card>
  );
}
