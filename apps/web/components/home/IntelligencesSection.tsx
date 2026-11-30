"use client";

import { forwardRef, useState } from "react";

import { AddBrain } from "@/components/particles/AddBrain";
import { Ticker } from "@/components/early/Ticker";
import { MindStack } from "@/components/home/MindStack";
import { BrainAvatar } from "@/components/particles/BrainAvatar";
import { AppLink } from "@/components/ui/AppLink";
import { community } from "@/config/community";
import { addedByText, formatCount, type Intelligence, isCommunity, isMain } from "@/lib/intelligences";

export const SIGNATURE_PX = 80;

type Props = { intelligences: Intelligence[] };

/** The minds, then a card to add one more. Cards rise in quietly as they scroll into view (`reveal`). */
export const IntelligencesSection = forwardRef<HTMLElement, Props>(function IntelligencesSection({ intelligences }, ref) {
  const main = intelligences.filter(isMain);
  const added = intelligences.filter(isCommunity);
  const colors = main.map((i) => i.color);
  return (
    <section ref={ref} id="intelligences" aria-labelledby="intelligences-title" className="relative z-10 mx-auto max-w-site scroll-mt-20 px-gutter pt-8">
      <div className="reveal flex flex-wrap items-end justify-between gap-x-8 gap-y-3">
        <div>
          <h2 id="intelligences-title" className="text-h2 font-medium">
            The minds
          </h2>
          <p className="mt-3 max-w-[52ch] text-body text-particle">
            AI versions of well-known crypto traders and builders. Each one answers the way that person would. Pick one to start a chat.
          </p>
        </div>
        <p className="shrink-0 pb-1 font-mono text-xs text-particle">{intelligences.length} online</p>
      </div>

      <ul className="mt-8 grid grid-cols-1 gap-3 min-[380px]:grid-cols-2 md:grid-cols-3 min-[1080px]:grid-cols-4">
        {main.map((it) => (
          <MindCard key={it.code} it={it} />
        ))}
        <GroupCard minds={main} />
        {added.length > 0 && <CommunityCard minds={added} />}
        <AddCard colors={colors} />
      </ul>
    </section>
  );
});

/** One mind. Community minds also show who added them and how many people talk to them. */
export function MindCard({ it }: { it: Intelligence }) {
  const extra = isCommunity(it);
  const [active, setActive] = useState(false);
  const on = () => setActive(true);
  const off = () => setActive(false);
  return (
    <li className="reveal">
      <AppLink
        href={`/i/${it.handle}`}
        onPointerEnter={on}
        onPointerLeave={off}
        onFocus={on}
        onBlur={off}
        className="group flex h-full flex-col rounded-card border border-line bg-panel p-4 transition-[border-color,transform] duration-fast ease-ii-out hover:border-[var(--brain)] active:scale-[0.98] sm:p-5"
        style={{ "--brain": `color-mix(in srgb, ${it.color} 55%, transparent)` } as React.CSSProperties}
      >
        <div className="-ml-2 -mt-1 mb-4 sm:mb-5">
          <span className="sm:hidden">
            <BrainAvatar it={it} size={64} active={active} />
          </span>
          <span className="hidden sm:block">
            <BrainAvatar it={it} size={80} active={active} />
          </span>
        </div>
        <div className="flex items-baseline gap-2">
          <span className="shrink-0 font-mono text-xs" style={{ color: it.color }}>
            {it.code}
          </span>
          <span className="truncate font-pixel text-body text-ceramic">@{it.handle}</span>
        </div>
        <p className={`mt-2 line-clamp-2 min-h-[3em] text-sm ${it.oneLineMind ? "text-particle" : "text-muted"}`}>{it.oneLineMind ?? "Brain not distilled yet."}</p>
        {extra && <p className="mt-3 truncate font-pixel text-[11px] text-muted">{addedByText(it) ? <>added by <span className="text-particle">{addedByText(it)}</span></> : "added by the community"}</p>}
        <div className={`mt-auto flex items-center justify-between ${extra ? "pt-4" : "pt-6"}`}>
          {extra ? (
            <span className="font-mono text-xs text-muted">
              <span className="text-particle">{formatCount(it.people ?? 0)}</span> {it.people === 1 ? "person" : "people"}
              <span className="hidden min-[1080px]:inline">
                {" "}
                · <span className="text-particle">{formatCount(it.postsParsed)}</span> posts
              </span>
            </span>
          ) : (
            <span className="font-mono text-xs text-muted">
              <span className="text-particle">{formatCount(it.postsParsed)}</span> posts read
            </span>
          )}
          <Go label="Talk" />
        </div>
      </AppLink>
    </li>
  );
}

function GroupCard({ minds }: { minds: Intelligence[] }) {
  return (
    <li className="reveal">
      <AppLink
        href="/group"
        className="group flex h-full flex-col rounded-card border border-dashed border-line p-4 transition-[border-color,transform] duration-fast ease-ii-out hover:border-line-hover active:scale-[0.98] sm:p-5"
      >
        <div className="-mt-1 mb-4 flex h-16 items-center sm:mb-5 sm:h-20">
          <span className="sm:hidden">
            <MindStack minds={minds} size={44} />
          </span>
          <span className="hidden sm:block">
            <MindStack minds={minds} size={56} />
          </span>
        </div>
        <div className="flex items-baseline gap-2">
          <span className="shrink-0 font-mono text-xs text-muted">+</span>
          <span className="truncate font-pixel text-body text-ceramic">Group chat</span>
        </div>
        <p className="mt-2 line-clamp-2 min-h-[3em] text-sm text-particle">Put 2 to 4 minds in one room. They answer each other, and argue on Plus.</p>
        <div className="mt-auto flex items-center justify-between pt-6">
          <span className="font-mono text-xs text-muted">
            up to <span className="text-particle">4 minds</span>
          </span>
          <Go label="Open" />
        </div>
      </AppLink>
    </li>
  );
}

function CommunityCard({ minds }: { minds: Intelligence[] }) {
  const top = [...minds].sort((a, b) => (b.people ?? 0) - (a.people ?? 0));
  return (
    <li className="reveal">
      <AppLink
        href="/community"
        className="group flex h-full flex-col rounded-card border border-dashed border-line p-4 transition-[border-color,transform] duration-fast ease-ii-out hover:border-line-hover active:scale-[0.98] sm:p-5"
      >
        <div className="-mt-1 mb-4 flex h-16 items-center sm:mb-5 sm:h-20">
          {top.filter((m) => m.avatar).length >= 3 ? (
            <>
              <span className="sm:hidden">
                <MindStack minds={top} size={44} />
              </span>
              <span className="hidden sm:block">
                <MindStack minds={top} size={56} />
              </span>
            </>
          ) : (
            // no profile pictures yet: their brains, overlapping like the faces would
            <span className="flex items-center">
              {top.slice(0, 3).map((m, i) => (
                <span key={m.code} className={i ? "-ml-3" : ""}>
                  <span className="sm:hidden">
                    <BrainAvatar it={m} size={44} />
                  </span>
                  <span className="hidden sm:block">
                    <BrainAvatar it={m} size={56} />
                  </span>
                </span>
              ))}
            </span>
          )}
        </div>
        <div className="flex items-baseline gap-2">
          <span className="shrink-0 font-mono text-xs text-muted">{minds.length}</span>
          <span className="truncate font-pixel text-body text-ceramic">Community minds</span>
        </div>
        <p className="mt-2 line-clamp-2 min-h-[3em] text-sm text-particle">Minds people added. Under {formatCount(community.mainFollowers)} followers they live here; past it they move up.</p>
        <div className="mt-auto flex items-center justify-between pt-6">
          <span className="font-mono text-xs text-muted">
            <span className="text-particle">{formatCount(minds.reduce((n, m) => n + (m.people ?? 0), 0))}</span> people talking
          </span>
          <Go label="Browse" />
        </div>
      </AppLink>
    </li>
  );
}

function AddCard({ colors }: { colors: string[] }) {
  const [active, setActive] = useState(false);
  const on = () => setActive(true);
  const off = () => setActive(false);
  return (
    <li className="reveal">
      <AppLink
        href="/add"
        onPointerEnter={on}
        onPointerLeave={off}
        onFocus={on}
        onBlur={off}
        className="group flex h-full flex-col rounded-card border border-dashed border-line p-4 transition-[border-color,transform] duration-fast ease-ii-out hover:border-line-hover active:scale-[0.98] sm:p-5"
      >
        <div className="-ml-2 -mt-1 mb-4 sm:mb-5">
          <span className="sm:hidden">
            <AddBrain size={64} colors={colors} active={active} />
          </span>
          <span className="hidden sm:block">
            <AddBrain size={80} colors={colors} active={active} />
          </span>
        </div>
        <div className="flex items-baseline gap-2">
          <span className="shrink-0 font-mono text-xs text-muted">+</span>
          <span className="truncate font-pixel text-body text-ceramic">Add a mind</span>
        </div>
        <p className="mt-2 line-clamp-2 min-h-[3em] text-sm text-particle">Add anyone on X. Earn +{community.perPerson} <Ticker /> for every person who talks to it.</p>
        <div className="mt-auto flex items-center justify-between pt-6">
          <span className="font-mono text-xs text-muted">
            from <span className="text-particle">2 USDC</span>
          </span>
          <Go label="Add" />
        </div>
      </AppLink>
    </li>
  );
}

function Go({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-sm text-ceramic">
      {label}
      <span aria-hidden className="transition-transform duration-fast ease-ii-out group-hover:translate-x-1">
        →
      </span>
    </span>
  );
}
