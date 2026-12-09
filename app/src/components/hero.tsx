import Link from "next/link";

import { getSetupGuide } from "@/lib/setup-guide";
import { getPackageVersion } from "@/lib/version";

import { AsciiHeader } from "./ascii-header";
import { CopyButton } from "./copy-button";
import { Magnetic } from "./magnetic";
import { Marquee } from "./marquee";
import { SetupWithAgentButton } from "./setup-with-agent-button";
import { TerminalDemo } from "./terminal-demo";

export function Hero() {
  const version = getPackageVersion();
  const guide = getSetupGuide();
  return (
    <section className="pt-12 pb-0 lg:pt-20">
      <div className="mx-auto max-w-[768px] px-6 lg:px-8">
        <nav className="mb-8 flex items-center justify-end gap-4 font-mono text-xs">
          <Link
            href="/docs"
            className="text-muted-foreground hover:text-foreground transition-colors"
          >
            Docs
          </Link>
          <a
            href="https://github.com/marcoripa96/bash-gres"
            className="text-muted-foreground hover:text-foreground transition-colors"
            target="_blank"
            rel="noopener noreferrer"
          >
            GitHub
          </a>
        </nav>
        <AsciiHeader />
        <a
          href="https://www.npmjs.com/package/bash-gres"
          target="_blank"
          rel="noopener noreferrer"
          className="text-muted-foreground hover:text-foreground border-border/60 mt-3 inline-block rounded-full border px-2 py-0.5 font-mono text-[10px] tracking-tight transition-colors sm:text-xs"
        >
          v{version}
        </a>
        <p className="text-muted-foreground mt-4 max-w-[48ch] text-sm leading-relaxed">
          PostgreSQL-backed virtual filesystem with a bash interface.
        </p>
        <div className="text-muted mt-4 flex items-center gap-3 font-mono text-sm">
          <Magnetic strength={0.4}>
            <div className="bg-surface border-border flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-1.5 transition-colors hover:border-zinc-600">
              <span className="text-muted select-none">$</span>
              <code className="text-foreground text-xs select-all">
                npm i bash-gres
              </code>
              <CopyButton text="npm install bash-gres" />
            </div>
          </Magnetic>
          <Magnetic strength={0.4}>
            <SetupWithAgentButton guide={guide} />
          </Magnetic>
        </div>
        <div className="mt-8">
          <TerminalDemo />
        </div>
      </div>
      <div className="mt-10">
        <Marquee />
      </div>
    </section>
  );
}
