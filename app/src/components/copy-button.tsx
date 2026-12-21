"use client";

import { Copy, Check } from "@phosphor-icons/react";
import { useState } from "react";

export function CopyButton({ text, label }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);

  const copy = () => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (label) {
    return (
      <button
        onClick={copy}
        className="text-muted-foreground hover:text-foreground border-border/60 inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 font-mono text-xs transition-colors active:scale-[0.98]"
        aria-label={label}
      >
        {copied ? (
          <Check size={13} weight="bold" className="text-foreground" />
        ) : (
          <Copy size={13} />
        )}
        {copied ? "Copied!" : label}
      </button>
    );
  }

  return (
    <button
      onClick={copy}
      className="text-muted hover:text-foreground p-1 transition-colors active:scale-[0.95]"
      aria-label="Copy to clipboard"
    >
      {copied ? (
        <Check size={14} weight="bold" className="text-foreground" />
      ) : (
        <Copy size={14} />
      )}
    </button>
  );
}
