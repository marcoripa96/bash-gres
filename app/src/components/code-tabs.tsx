"use client";

import { useState } from "react";

import { CopyButton } from "./copy-button";
import { useDriverTab } from "./driver-tab-context";

interface Tab {
  label: string;
  code: string;
  html: string;
}

export function CodeTabs({
  tabs,
  className,
}: {
  tabs: Tab[];
  className?: string;
}) {
  const driverCtx = useDriverTab();
  const [localTab, setLocalTab] = useState(0);

  // If a driver context exists and one of our tabs matches, sync to it
  const syncedIndex = driverCtx
    ? tabs.findIndex((t) => t.label === driverCtx.activeLabel)
    : -1;
  const activeTab = syncedIndex >= 0 ? syncedIndex : localTab;

  function handleClick(i: number) {
    setLocalTab(i);
    if (driverCtx) {
      driverCtx.setActiveLabel(tabs[i].label);
    }
  }

  return (
    <div
      className={`bg-surface/50 border-border/50 overflow-hidden rounded-xl border ${className ?? ""}`}
    >
      <div className="border-border/50 flex items-center overflow-x-auto border-b">
        {tabs.map((tab, i) => (
          <button
            key={tab.label}
            onClick={() => handleClick(i)}
            className={`relative px-5 py-3 font-mono text-sm font-medium whitespace-nowrap transition-colors active:scale-[0.98] ${
              i === activeTab
                ? "text-foreground"
                : "text-muted hover:text-muted-foreground"
            }`}
          >
            {tab.label}
            {i === activeTab && (
              <span className="bg-foreground absolute right-0 bottom-0 left-0 h-[2px]" />
            )}
          </button>
        ))}
        <div className="ml-auto flex items-center pr-4">
          <CopyButton text={tabs[activeTab].code} />
        </div>
      </div>
      <div className="overflow-x-auto p-5 [&_code]:text-[13px] [&_code]:leading-relaxed">
        <div dangerouslySetInnerHTML={{ __html: tabs[activeTab].html }} />
      </div>
    </div>
  );
}
