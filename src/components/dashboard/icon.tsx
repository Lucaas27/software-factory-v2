const paths = {
  board: "M3 4h18v16H3z M9 4v16 M15 4v16 M5.5 8h1 M11.5 8h1 M17.5 8h1",
  list: "M8 6h13 M8 12h13 M8 18h13 M3 6h.01 M3 12h.01 M3 18h.01",
  inbox: "M4 4h16l2 11v5H2v-5z M2 15h6l2 3h4l2-3h6",
  plus: "M12 5v14 M5 12h14",
  repository: "M4 3h12a2 2 0 0 1 2 2v5 M4 3v16a2 2 0 0 0 2 2h7 M4 16h8 M16 14l-3 3 3 3 M20 14l3 3-3 3",
  worker: "M3 3h18v7H3z M3 14h18v7H3z M6 6.5h.01 M6 17.5h.01 M10 6.5h8 M10 17.5h8",
  settings: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1z",
  panel: "M3 4h18v16H3z M9 4v16",
  menu: "M4 6h16 M4 12h16 M4 18h16",
  moon: "M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14z",
  sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1.5 1.5 M17.5 17.5 19 19 M5 19l1.5-1.5 M17.5 6.5 19 5",
  disconnected: "M8 3v4 M16 3v4 M6 7h12v3a6 6 0 0 1-6 6 M12 16v5 M3 3l18 18",
  arrow: "M5 12h14 M14 7l5 5-5 5",
  shield: "M12 3l8 3v6c0 5-8 9-8 9s-8-4-8-9V6z M12 8v5 M12 16h.01",
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
