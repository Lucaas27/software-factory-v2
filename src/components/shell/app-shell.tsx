"use client";

import { setNonce } from "get-nonce";
import {
  BookOpen,
  Check,
  ChevronDown,
  Code,
  FolderGit2,
  History,
  Inbox,
  LayoutDashboard,
  Library,
  ListTodo,
  LogOut,
  Menu,
  Moon,
  Plus,
  Settings,
  Smartphone,
  Sun,
  X,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { AssistantDrawer } from "../goals/assistant-drawer";
import { useJobs } from "../pages/use-jobs";
import { Button } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { attention, keepFresh } from "./attention";
import { ProjectProvider, useProject } from "./project-context";

const navigation = [
  { href: "/", label: "Dashboard", icon: LayoutDashboard },
  { href: "/work", label: "Work", icon: ListTodo },
  { href: "/review", label: "Review Queue", icon: Inbox },
  { href: "/reference", label: "Reference", icon: Library },
  { href: "/source", label: "Source", icon: Code },
  { href: "/audit", label: "Audit", icon: History },
  { href: "/playbooks", label: "Playbooks", icon: BookOpen },
  { href: "/repositories", label: "Repositories", icon: FolderGit2 },
  { href: "/apps", label: "Apps", icon: Smartphone },
  { href: "/settings", label: "Settings", icon: Settings },
];

function useTheme() {
  const [dark, setDark] = useState(true);

  useEffect(() => {
    setDark(window.localStorage.getItem("factory.theme") !== "light");
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  return {
    dark,
    toggle() {
      window.localStorage.setItem("factory.theme", dark ? "light" : "dark");
      setDark(!dark);
    },
  };
}

function ProjectPicker() {
  const { selected, enabled, choose, repositories } = useProject();
  const label = selected ? `${selected.owner}/${selected.name}` : "All repositories";

  return (
    <div className="flex items-center gap-1">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" className="min-w-0 flex-1 justify-between" aria-label="Choose repository">
            <span className="truncate font-mono">{label}</span>
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuLabel>Repository</DropdownMenuLabel>
          <DropdownMenuItem onSelect={() => choose("")}>
            {!selected ? <Check /> : <span className="size-4" />}All repositories
          </DropdownMenuItem>
          {enabled.map((repository) => (
            <DropdownMenuItem key={repository.id} onSelect={() => choose(repository.id)}>
              {selected?.id === repository.id ? <Check /> : <span className="size-4" />}
              <span className="font-mono">
                {repository.owner}/{repository.name}
              </span>
            </DropdownMenuItem>
          ))}
          {repositories.loaded && enabled.length === 0 && <DropdownMenuLabel>No repositories yet</DropdownMenuLabel>}
          <DropdownMenuSeparator />
          <DropdownMenuItem asChild>
            <Link href="/repositories#add-repository">
              <Plus />
              Add repository
            </Link>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button asChild variant="ghost" size="icon" className="size-8" aria-label="Add repository">
        <Link href="/repositories#add-repository">
          <Plus />
        </Link>
      </Button>
    </div>
  );
}

function Sidebar({ local, onNavigate }: { local: boolean; onNavigate: () => void }) {
  const pathname = usePathname();
  const jobs = useJobs();
  // Counted from the newest page of jobs.
  const review = attention(jobs.items);
  const refresh = useRef(jobs.refresh);
  refresh.current = jobs.refresh;

  useEffect(() => keepFresh(() => void refresh.current()), []);
  const { repositories } = useProject();
  const theme = useTheme();
  const connected = !repositories.accessDenied && !repositories.error;

  return (
    <div className="flex h-full flex-col gap-4 p-3">
      <Link href="/" className="flex items-center gap-2 px-2 pt-1" onClick={onNavigate}>
        <span className="grid size-7 place-items-center rounded-md bg-primary font-mono text-sm font-bold text-primary-foreground">
          SF
        </span>
        <span className="font-mono text-sm font-semibold">Software Factory</span>
        <span
          // Beside the name: the right-hand corner is where the phone menu has its close button.
          className={cn("size-2 shrink-0 rounded-full", connected ? "bg-success" : "bg-danger")}
          title={connected ? "Connected" : "Not connected"}
        />
      </Link>
      <ProjectPicker />
      <nav aria-label="Main navigation" className="flex flex-col gap-0.5">
        {navigation.map(({ href, label, icon: Icon }) => {
          const count = href === "/review" ? review.count : 0;
          // A waiting agent is paused until answered, so it is marked apart from finished work.
          const asking = href === "/review" && review.asking > 0;
          const active =
            href === "/"
              ? pathname === "/"
              : pathname.startsWith(href) || (href === "/work" && pathname.startsWith("/goals"));

          return (
            <Link
              key={href}
              href={href}
              onClick={onNavigate}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm text-muted-foreground hover:bg-muted " +
                  "hover:text-foreground [&_svg]:size-4",
                active && "bg-muted font-medium text-foreground",
              )}
            >
              <Icon />
              {label}
              {count > 0 && (
                <span
                  className={cn(
                    "ml-auto rounded-full px-1.5 text-xs font-medium",
                    asking ? "bg-warning text-background" : "bg-primary text-primary-foreground",
                  )}
                  title={asking ? "An agent is waiting for your answer" : undefined}
                >
                  {asking ? `${count} ?` : count}
                </span>
              )}
            </Link>
          );
        })}
      </nav>
      <div className="mt-auto flex flex-col gap-0.5 border-t border-border pt-3">
        <button
          type="button"
          onClick={theme.toggle}
          className="flex cursor-pointer items-center gap-2.5 rounded-md border-0 bg-transparent px-2.5 py-2 text-left text-sm text-muted-foreground hover:bg-muted hover:text-foreground [&_svg]:size-4"
        >
          {theme.dark ? <Sun /> : <Moon />}
          {theme.dark ? "Light mode" : "Dark mode"}
        </button>
        {local ? (
          <p className="m-0 px-2.5 py-2 text-xs text-muted-foreground">Local mode · this machine only</p>
        ) : (
          <form action="/auth/logout" method="post">
            <button
              type="submit"
              className="flex w-full cursor-pointer items-center gap-2.5 rounded-md border-0 bg-transparent px-2.5 py-2 text-left text-sm text-muted-foreground hover:bg-muted hover:text-foreground [&_svg]:size-4"
            >
              <LogOut />
              Sign out
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

export function AppShell({ children, local, nonce }: { children: ReactNode; local: boolean; nonce?: string }) {
  const [open, setOpen] = useState(false);

  // Dialogs and menus lock page scrolling with a small style element; the content policy needs its nonce.
  if (nonce) {
    setNonce(nonce);
  }

  return (
    <ProjectProvider>
      <div className="flex min-h-svh bg-background text-foreground">
        <aside
          className="sticky top-0 hidden h-svh w-64 shrink-0 border-r border-border bg-sidebar md:block"
          aria-label="Sidebar"
        >
          <Sidebar local={local} onNavigate={() => {}} />
        </aside>
        {open && (
          <div className="fixed inset-0 z-40 md:hidden">
            <button
              type="button"
              aria-label="Close navigation"
              className="absolute inset-0 border-0 bg-black/50"
              onClick={() => setOpen(false)}
            />
            <aside className="absolute inset-y-0 left-0 w-72 border-r border-border bg-sidebar" aria-label="Sidebar">
              <Button
                variant="ghost"
                size="icon"
                className="absolute top-2 right-2"
                aria-label="Close navigation"
                onClick={() => setOpen(false)}
              >
                <X />
              </Button>
              <Sidebar local={local} onNavigate={() => setOpen(false)} />
            </aside>
          </div>
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center gap-2 border-b border-border p-2 md:hidden">
            <Button variant="ghost" size="icon" aria-label="Open navigation" onClick={() => setOpen(true)}>
              <Menu />
            </Button>
            <span className="font-mono text-sm font-semibold">Software Factory</span>
          </div>
          <main id="main-content" className="min-w-0 flex-1 p-4 pb-20 md:p-8 md:pb-20">
            {children}
          </main>
          <AssistantDrawer />
        </div>
      </div>
    </ProjectProvider>
  );
}

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="m-0 font-mono text-2xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="m-0 mt-1 text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
