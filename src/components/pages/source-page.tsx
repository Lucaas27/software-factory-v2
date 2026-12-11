"use client";

import { ChevronRight, File, FileSymlink, Folder, FolderGit2, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { getSource, type SourceView } from "../dashboard/api";
import { PageHeader } from "../shell/app-shell";
import { useProject } from "../shell/project-context";
import { Button } from "../ui/button";
import { Select } from "../ui/field";

function size(bytes: number | null): string {
  if (bytes === null) {
    return "";
  }

  return bytes < 1_024
    ? `${bytes} B`
    : bytes < 1_048_576
      ? `${(bytes / 1_024).toFixed(1)} KB`
      : `${(bytes / 1_048_576).toFixed(1)} MB`;
}

export function SourcePage() {
  const { selected, enabled } = useProject();
  const [branch, setBranch] = useState("");
  const [path, setPath] = useState("");
  const [view, setView] = useState<SourceView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A link like /source#branch=feat/x opens that branch.
  useEffect(() => {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    setBranch(hash.get("branch") ?? "");
    setPath(hash.get("path") ?? "");
  }, []);

  useEffect(() => {
    setView(null);
  }, [selected?.id]);

  const load = useCallback(async () => {
    if (!selected) {
      return;
    }

    setLoading(true);
    setError(null);

    try {
      setView(await getSource(selected.id, branch || undefined, path || undefined));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The source could not be read.");
    } finally {
      setLoading(false);
    }
  }, [selected, branch, path]);

  useEffect(() => {
    void load();
  }, [load]);

  const parts = path ? path.split("/") : [];

  return (
    <>
      <PageHeader
        title="Source"
        description={
          selected
            ? `${selected.owner}/${selected.name} · read only, from the copy the worker downloaded`
            : "Choose a repository in the sidebar to browse its files and job branches"
        }
        actions={
          selected && (
            <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
              <RefreshCw />
              Refresh
            </Button>
          )
        }
      />
      {!selected && (
        <div className="rounded-lg border border-dashed border-border p-10 text-center text-sm text-muted-foreground">
          <FolderGit2 className="mx-auto mb-2 size-6" aria-hidden />
          {enabled.length ? "Pick a repository from the picker at the top of the sidebar." : "Add a repository first."}
        </div>
      )}
      {error && (
        <p role="alert" className="mb-4 text-sm text-danger">
          {error}
        </p>
      )}
      {view && !view.available && (
        <p role="status" className="rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground">
          {view.reason}
        </p>
      )}
      {view?.available && (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Select
              aria-label="Branch"
              className="w-auto max-w-sm"
              value={view.branch}
              onChange={(event) => {
                setBranch(event.target.value);
                setPath("");
              }}
            >
              {(["default", "job", "remote"] as const).map((kind) => {
                const group = view.branches.filter((item) => item.kind === kind);
                return (
                  group.length > 0 && (
                    <optgroup
                      key={kind}
                      label={kind === "default" ? "Default branch" : kind === "job" ? "Job branches" : "Other branches"}
                    >
                      {group.map((item) => (
                        <option key={item.ref} value={item.name}>
                          {item.name}
                        </option>
                      ))}
                    </optgroup>
                  )
                );
              })}
            </Select>
            <nav aria-label="Path" className="flex min-w-0 flex-wrap items-center gap-1 font-mono text-sm">
              <button
                type="button"
                className="cursor-pointer border-0 bg-transparent p-0 text-primary"
                onClick={() => setPath("")}
              >
                {selected?.name}
              </button>
              {parts.map((part, index) => (
                <span key={index} className="flex items-center gap-1">
                  <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />
                  {index === parts.length - 1 ? (
                    <span aria-current="page">{part}</span>
                  ) : (
                    <button
                      type="button"
                      className="cursor-pointer border-0 bg-transparent p-0 text-primary"
                      onClick={() => setPath(parts.slice(0, index + 1).join("/"))}
                    >
                      {part}
                    </button>
                  )}
                </span>
              ))}
            </nav>
          </div>
          {view.entries && (
            <ul className="m-0 list-none divide-y divide-border overflow-hidden rounded-lg border border-border p-0">
              {view.entries.length === 0 && (
                <li className="p-3 text-sm text-muted-foreground">This folder is empty.</li>
              )}
              {view.entries.map((entry) => {
                const Icon = entry.type === "dir" ? Folder : entry.type === "link" ? FileSymlink : File;
                return (
                  <li key={entry.path}>
                    <button
                      type="button"
                      onClick={() => setPath(entry.path)}
                      className={
                        "flex w-full cursor-pointer items-center gap-2 border-0 bg-transparent px-3 py-2 " +
                        "text-left text-sm hover:bg-muted"
                      }
                    >
                      <Icon
                        className={entry.type === "dir" ? "size-4 text-primary" : "size-4 text-muted-foreground"}
                        aria-hidden
                      />
                      <span className="min-w-0 flex-1 truncate font-mono">{entry.name}</span>
                      <span className="text-xs text-muted-foreground">
                        {entry.type === "dir" ? "" : size(entry.size)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {view.file && (
            <div className="overflow-hidden rounded-lg border border-border">
              <div className="flex items-center justify-between border-b border-border bg-muted px-3 py-2 text-xs">
                <span className="font-mono">{view.file.path}</span>
                <span className="text-muted-foreground">{size(view.file.size)}</span>
              </div>
              {view.file.text !== null ? (
                <pre className="m-0 max-h-[70vh] overflow-auto p-0 text-xs leading-5">
                  <code className="grid grid-cols-[auto_1fr]">
                    {view.file.text
                      .replace(/\n$/, "")
                      .split("\n")
                      .map((line, index) => (
                        <span key={index} className="contents">
                          <span className="select-none px-3 text-right text-muted-foreground">{index + 1}</span>
                          <span className="whitespace-pre pr-4">{line || " "}</span>
                        </span>
                      ))}
                  </code>
                </pre>
              ) : (
                <p className="m-0 p-4 text-sm text-muted-foreground">
                  {view.file.tooLarge ? "This file is too large to show here." : "This file can't be shown as text."}
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}
