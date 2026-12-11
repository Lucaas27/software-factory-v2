"use client";

import { RefreshCw } from "lucide-react";
import { CreateRepositoryForm } from "../dashboard/create-forms";
import { RepositoryDelivery } from "../dashboard/repository-delivery";
import { PageHeader } from "../shell/app-shell";
import { useProject } from "../shell/project-context";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";

export function RepositoriesPage() {
  const { repositories, choose, selected } = useProject();

  return (
    <>
      <PageHeader
        title="Repositories"
        description="Add a repository by its owner, name and branch. The worker downloads it when its first job runs."
        actions={(
          <Button variant="outline" size="sm" disabled={repositories.loading} onClick={() => void repositories.refresh()}>
            <RefreshCw />Refresh
          </Button>
        )}
      />
      <div id="add-repository" className="legacy-section mb-6 scroll-mt-6">
        <CreateRepositoryForm onCreated={() => void repositories.refresh()} />
      </div>
      {repositories.error && (
        <p className="m-0 mb-4 text-sm text-danger" role="alert">Could not load repositories. {repositories.error}</p>
      )}
      {repositories.loaded && repositories.items.length === 0 && (
        <p className="m-0 text-sm text-muted-foreground">No repositories yet. Add the first one above.</p>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        {repositories.items.map((repository) => (
          <Card key={repository.id}>
            <CardHeader className="flex-row items-center gap-2">
              <CardTitle className="min-w-0 flex-1 truncate">{repository.owner}/{repository.name}</CardTitle>
              <Badge>{repository.provider}</Badge>
              {!repository.enabled && <Badge tone="warning">hidden</Badge>}
              {selected?.id === repository.id && <Badge tone="primary">selected</Badge>}
            </CardHeader>
            <CardContent className="legacy-section">
              <p className="m-0 mb-2 text-xs text-muted-foreground">Default branch: {repository.defaultBranch}</p>
              <RepositoryDelivery repository={repository} onChanged={() => void repositories.refresh()} />
              {repository.enabled && selected?.id !== repository.id && (
                <Button variant="ghost" size="sm" className="mt-2" onClick={() => choose(repository.id)}>
                  Show this repository
                </Button>
              )}
            </CardContent>
          </Card>
        ))}
      </div>
      {repositories.nextCursor && (
        <Button variant="outline" className="mt-4" disabled={repositories.loading} onClick={() => void repositories.loadMore()}>
          Load more repositories
        </Button>
      )}
    </>
  );
}
