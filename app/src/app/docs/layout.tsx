import type { Metadata } from "next";

import { DocsSidebar, DocsMobileNav } from "@/components/docs-sidebar";
import { Footer } from "@/components/footer";
import { getPackageVersion } from "@/lib/version";

export const metadata: Metadata = {
  title: "Docs -- BashGres",
  description:
    "Documentation for BashGres, a PostgreSQL-backed virtual filesystem with bash interface, full-text search, and multi-tenant isolation.",
};

export default function DocsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const version = getPackageVersion();
  return (
    <>
      <main className="mx-auto max-w-[1100px] px-6 pt-12 pb-24 lg:px-8 lg:pt-16">
        <div className="flex gap-12">
          <DocsSidebar version={version} />
          <article className="max-w-[768px] min-w-0 flex-1">
            <DocsMobileNav />
            {children}
          </article>
        </div>
      </main>
      <Footer />
    </>
  );
}
