"use client";

import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import type { Repository } from "../../repositories/model";
import { listRepositories } from "../dashboard/api";
import { usePages } from "../dashboard/use-pages";

type ProjectState = {
  // The chosen repository's id, or "" for all repositories.
  repoId: string;
  selected: Repository | null;
  enabled: Repository[];
  repositories: ReturnType<typeof usePages<Repository>>;
  choose: (id: string) => void;
};

const ProjectContext = createContext<ProjectState | null>(null);

// The repository picker in the sidebar works like diraigent's project picker: every page shows the chosen one.
// The choice lives in the URL (?repo=) and in localStorage so it survives moving between pages.
export function ProjectProvider({ children }: { children: ReactNode }) {
  const repositories = usePages(listRepositories);
  const [repoId, setRepoId] = useState("");
  const enabled = repositories.items.filter((repository) => repository.enabled);
  const selected = enabled.find((repository) => repository.id === repoId) ?? null;

  useEffect(() => {
    const fromUrl = new URLSearchParams(window.location.search).get("repo");
    setRepoId(fromUrl ?? window.localStorage.getItem("factory.repo") ?? "");
  }, []);

  function choose(id: string) {
    setRepoId(id);
    const url = new URL(window.location.href);

    if (id) {
      url.searchParams.set("repo", id);
      window.localStorage.setItem("factory.repo", id);
    } else {
      url.searchParams.delete("repo");
      window.localStorage.removeItem("factory.repo");
    }

    window.history.replaceState(null, "", url);
  }

  // An unknown or disabled repository falls back to all repositories.
  useEffect(() => {
    if (repoId && repositories.loaded && repositories.nextCursor === null && !selected) {
      choose("");
    }
  }, [repoId, repositories.loaded, repositories.nextCursor, selected]);

  return (
    <ProjectContext.Provider value={{ repoId: selected ? repoId : "", selected, enabled, repositories, choose }}>
      {children}
    </ProjectContext.Provider>
  );
}

export function useProject(): ProjectState {
  const value = useContext(ProjectContext);

  if (!value) {
    throw new Error("useProject must be used inside ProjectProvider");
  }

  return value;
}
