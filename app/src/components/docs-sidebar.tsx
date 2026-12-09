"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const MINI_ASCII = `██████╗  ██████╗
██╔══██╗██╔════╝
██████╔╝██║  ███╗
██╔══██╗██║   ██║
██████╔╝╚██████╔╝
╚═════╝  ╚═════╝`;

const NAV = [
  {
    heading: "Getting Started",
    items: [
      { href: "/docs", label: "Overview" },
      { href: "/docs/connect", label: "Connect" },
      { href: "/docs/schema", label: "Schema & Setup" },
    ],
  },
  {
    heading: "Features",
    items: [
      { href: "/docs/filesystem", label: "Filesystem" },
      { href: "/docs/versioning", label: "Versioning" },
      { href: "/docs/search", label: "Search" },
      { href: "/docs/bash", label: "Bash" },
    ],
  },
  {
    heading: "Reference",
    items: [
      { href: "/docs/configuration", label: "Configuration" },
      { href: "/docs/errors", label: "Errors" },
      { href: "/docs/migration", label: "Migrating to 3.0" },
    ],
  },
];

export function DocsSidebar({ version }: { version?: string }) {
  const pathname = usePathname();

  return (
    <aside className="hidden w-56 shrink-0 lg:block">
      <div className="sticky top-8 space-y-6">
        <div>
          <Link
            href="/"
            className="text-muted hover:text-foreground block transition-colors"
          >
            <pre className="font-mono text-[4px] leading-[1.1] select-none">
              {MINI_ASCII}
            </pre>
          </Link>
          {version && (
            <a
              href="https://www.npmjs.com/package/bash-gres"
              target="_blank"
              rel="noopener noreferrer"
              className="text-muted-foreground hover:text-foreground border-border/60 mt-2 inline-block rounded-full border px-2 py-0.5 font-mono text-[10px] tracking-tight transition-colors"
            >
              v{version}
            </a>
          )}
        </div>
        <nav className="space-y-5">
          {NAV.map((section) => (
            <div key={section.heading}>
              <p className="text-muted mb-2 font-mono text-[11px] font-medium tracking-widest uppercase">
                {section.heading}
              </p>
              <ul className="space-y-0.5">
                {section.items.map((item) => {
                  const active = pathname === item.href;
                  return (
                    <li key={item.href}>
                      <Link
                        href={item.href}
                        className={`block py-1 text-sm transition-colors ${
                          active
                            ? "text-foreground font-medium"
                            : "text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {item.label}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </nav>
      </div>
    </aside>
  );
}

export function DocsMobileNav() {
  const pathname = usePathname();
  const allItems = NAV.flatMap((s) => s.items);

  return (
    <nav className="border-border/50 -mx-6 mb-8 flex items-center gap-1 overflow-x-auto border-b px-6 pb-4 lg:hidden">
      {allItems.map((item) => {
        const active = pathname === item.href;
        return (
          <Link
            key={item.href}
            href={item.href}
            className={`shrink-0 rounded-full px-3 py-1.5 font-mono text-sm transition-colors ${
              active
                ? "text-foreground bg-white/[0.08]"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}
