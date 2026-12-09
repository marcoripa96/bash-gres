import { highlight } from "@/lib/highlight";

import { CopyButton } from "./copy-button";

export async function CodeBlock({
  code,
  lang = "typescript",
  filename,
}: {
  code: string;
  lang?: string;
  filename?: string;
}) {
  const html = await highlight(code, lang);

  return (
    <div className="bg-surface/50 border-border/50 overflow-hidden rounded-xl border">
      {filename && (
        <div className="border-border/50 flex items-center justify-between border-b px-4 py-2.5">
          <span className="text-muted font-mono text-xs">{filename}</span>
          <CopyButton text={code} />
        </div>
      )}
      {!filename && (
        <div className="flex justify-end px-4 pt-3">
          <CopyButton text={code} />
        </div>
      )}
      <div className="overflow-x-auto p-4 [&_code]:text-[13px] [&_code]:leading-relaxed">
        <div dangerouslySetInnerHTML={{ __html: html }} />
      </div>
    </div>
  );
}
