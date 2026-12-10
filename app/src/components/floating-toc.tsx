"use client";

import { CaretLeft, CaretRight } from "@phosphor-icons/react";
import { motion, AnimatePresence } from "framer-motion";
import { useEffect, useState, useRef, useMemo } from "react";

interface TocItem {
  id: string;
  label: string;
}

export function FloatingToc({ items }: { items: TocItem[] }) {
  const [active, setActive] = useState(items[0]?.id ?? "");
  const [visible, setVisible] = useState(false);
  const indicatorRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const linkRefs = useRef<Map<string, HTMLAnchorElement>>(new Map());

  const activeIndex = useMemo(
    () => items.findIndex((i) => i.id === active),
    [items, active]
  );
  const prev = activeIndex > 0 ? items[activeIndex - 1] : null;
  const next = activeIndex < items.length - 1 ? items[activeIndex + 1] : null;

  function scrollTo(id: string) {
    document.querySelector(`#${id}`)?.scrollIntoView({ behavior: "smooth" });
  }

  // Track active section
  useEffect(() => {
    const observers: IntersectionObserver[] = [];

    for (const item of items) {
      const el = document.querySelector(`#${CSS.escape(item.id)}`);
      if (!el) {
        continue;
      }

      const observer = new IntersectionObserver(
        ([entry]) => {
          if (entry.isIntersecting) {
            setActive(item.id);
          }
        },
        { rootMargin: "-30% 0px -60% 0px" }
      );

      observer.observe(el);
      observers.push(observer);
    }

    return () => {
      for (const o of observers) {
        o.disconnect();
      }
    };
  }, [items]);

  // Show after scrolling past hero, hide near bottom
  useEffect(() => {
    const onScroll = () => {
      const scrolledPast = window.scrollY > 400;
      const nearBottom =
        window.innerHeight + window.scrollY >= document.body.scrollHeight - 200;
      setVisible(scrolledPast && !nearBottom);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // Slide indicator to active link (desktop)
  useEffect(() => {
    const link = linkRefs.current.get(active);
    const container = containerRef.current;
    const indicator = indicatorRef.current;
    if (!link || !container || !indicator) {
      return;
    }

    const containerRect = container.getBoundingClientRect();
    const linkRect = link.getBoundingClientRect();

    indicator.style.width = `${linkRect.width}px`;
    indicator.style.transform = `translateX(${linkRect.left - containerRect.left}px)`;
  }, [active]);

  const glassClass =
    "backdrop-blur-2xl backdrop-saturate-150 bg-zinc-900/50 border border-white/[0.1] shadow-[inset_0_1px_0_rgba(255,255,255,0.08),inset_0_-1px_0_rgba(0,0,0,0.2),0_0_0_1px_rgba(0,0,0,0.3),0_8px_40px_rgba(0,0,0,0.5),0_2px_8px_rgba(0,0,0,0.3)]";

  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          initial={{ opacity: 0, y: 20, scale: 0.95 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 20, scale: 0.95 }}
          transition={{ type: "spring", stiffness: 300, damping: 30 }}
          className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2"
        >
          {/* Desktop: full bar */}
          <div
            ref={containerRef}
            className={`relative hidden items-center gap-0.5 rounded-full px-1.5 py-1.5 md:flex ${glassClass}`}
          >
            <div
              ref={indicatorRef}
              className="pointer-events-none absolute top-1.5 left-0 h-[calc(100%-12px)] rounded-full bg-white/[0.08] transition-all duration-300 ease-[cubic-bezier(0.25,0.1,0.25,1)]"
            />
            {items.map((item) => (
              <a
                key={item.id}
                ref={(el) => {
                  if (el) {
                    linkRefs.current.set(item.id, el);
                  }
                }}
                href={`#${item.id}`}
                onClick={(e) => {
                  e.preventDefault();
                  scrollTo(item.id);
                }}
                className={`relative z-10 rounded-full px-3 py-1.5 font-mono text-[12px] font-medium whitespace-nowrap transition-colors duration-200 ${
                  active === item.id
                    ? "text-foreground"
                    : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                {item.label}
              </a>
            ))}
          </div>

          {/* Mobile: prev / current / next */}
          <div
            className={`flex items-center gap-1 rounded-full px-1.5 py-1.5 md:hidden ${glassClass}`}
          >
            <button
              onClick={() => prev && scrollTo(prev.id)}
              disabled={!prev}
              className="relative z-10 flex items-center gap-1 rounded-full py-1.5 pr-1.5 pl-2.5 text-zinc-500 transition-all duration-200 hover:text-zinc-300 active:scale-[0.92] disabled:pointer-events-none disabled:opacity-0"
              aria-label="Previous section"
            >
              <CaretLeft size={12} weight="bold" />
              <span className="font-mono text-[11px]">prev</span>
            </button>

            <div className="relative z-10 min-w-[5rem] overflow-hidden">
              <AnimatePresence mode="popLayout" initial={false}>
                <motion.span
                  key={active}
                  initial={{ opacity: 0, y: 8, filter: "blur(4px)" }}
                  animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
                  exit={{ opacity: 0, y: -8, filter: "blur(4px)" }}
                  transition={{ duration: 0.25, ease: [0.25, 0.1, 0.25, 1] }}
                  className="text-foreground block px-3 py-1 text-center font-mono text-[12px] font-medium whitespace-nowrap"
                >
                  {items[activeIndex]?.label}
                </motion.span>
              </AnimatePresence>
            </div>

            <button
              onClick={() => next && scrollTo(next.id)}
              disabled={!next}
              className="relative z-10 flex items-center gap-1 rounded-full py-1.5 pr-2.5 pl-1.5 text-zinc-500 transition-all duration-200 hover:text-zinc-300 active:scale-[0.92] disabled:pointer-events-none disabled:opacity-0"
              aria-label="Next section"
            >
              <span className="font-mono text-[11px]">next</span>
              <CaretRight size={12} weight="bold" />
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
