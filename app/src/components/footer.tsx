const MINI_ASCII = `██████╗  ██████╗
██╔══██╗██╔════╝
██████╔╝██║  ███╗
██╔══██╗██║   ██║
██████╔╝╚██████╔╝
╚═════╝  ╚═════╝`;

export function Footer() {
  return (
    <footer className="border-border/50 mt-8 border-t">
      <div className="mx-auto flex max-w-[1400px] flex-col items-start justify-between gap-4 px-6 py-10 sm:flex-row sm:items-center lg:px-8">
        <pre className="text-muted font-mono text-[4px] leading-[1.1] select-none">
          {MINI_ASCII}
        </pre>
        <div className="text-muted-foreground flex items-center gap-6 text-sm">
          <a
            href="https://www.npmjs.com/package/bash-gres"
            className="hover:text-foreground transition-colors"
            target="_blank"
            rel="noopener noreferrer"
          >
            npm
          </a>
          <a
            href="https://github.com/marcoripa96/bash-gres"
            className="hover:text-foreground transition-colors"
            target="_blank"
            rel="noopener noreferrer"
          >
            GitHub
          </a>
          <span className="text-muted">MIT License</span>
        </div>
      </div>
    </footer>
  );
}
