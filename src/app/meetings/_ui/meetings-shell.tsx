"use client";

import { Suspense, useState } from "react";
import Link from "next/link";
import { AppFrame } from "@/components/shell/app-frame";
import { AccountMenu } from "@/components/shell/account-menu";
import { HeaderLead } from "@/components/shell/header-lead";
import { CollapsibleNav, type NavRowGroup, type NavRowItem } from "@/components/shell/collapsible-nav";
import { FeedbackButton } from "@/components/shell/feedback-button";
import { Icon } from "@/components/shell/icons";
import { NotificationBell } from "@/components/shell/notification-bell";
import { cx } from "@/components/ui/primitives";
import { ToastProvider } from "@/components/ui/toast";
import type { Notification } from "@/db/schema";
import type { AppDefinition } from "@/lib/apps";
import { Sparkle } from "./kit";
import { AskButton, MeetingsUIProvider, NewMeetingButton } from "./meetings-ui";
import type { AppOption, PersonOption } from "./suggestion-dialogs";

/* ---------------------------------------------------------------------------
 * The Meetings app's shell — the same frame as Tasks and the ERP (sidebar
 * under the Mahek mark, lavender header, switcher, bell, account). Inside it,
 * `data-mt` carries the meeting screens' own look (meetings.css), and the
 * provider holds the record, new-meeting and Ask AI dialogs every screen opens.
 * ------------------------------------------------------------------------- */

export type MeetingsNav = { pinned: NavRowItem[]; groups: NavRowGroup[] };

export function MeetingsShell({
  nav,
  counts,
  user,
  hat,
  notifications,
  apps,
  people,
  taskApps,
  today,
  aiNote,
  children,
}: {
  nav: MeetingsNav;
  counts: Record<string, { n: number; late?: boolean }>;
  user: { name: string; email: string | null; phone: string | null; initials: string; role: string };
  hat: { label: string; sentence: string };
  notifications: Notification[];
  apps: AppDefinition[];
  people: PersonOption[];
  taskApps: AppOption[];
  today: string;
  aiNote: { title: string; note: string };
  children: React.ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(false);
  return (
    <ToastProvider>
      <Suspense>
        <MeetingsUIProvider people={people} apps={taskApps} today={today}>
          <div data-v4 className="contents">
            <AppFrame
              floor={false}
              sidebarFirst
              header={
                <header data-v4-header className="z-30 flex h-14 flex-none items-center gap-3 border-b border-brand-softer bg-brand-soft px-3">
                  <div className="flex flex-none items-center">
                    <HeaderLead
                      apps={apps}
                      current="meetings"
                      collapsed={collapsed}
                      onToggleSidebar={() => setCollapsed((c) => !c)}
                      href="/meetings"
                      label="MAHEK MEETINGS"
                      wordmark={false}
                      toggleIcon={
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                          <path d="M4 5h16v14H4zM9 5v14" />
                        </svg>
                      }
                    />
                  </div>
                  <div className="flex-1" />
                  <div data-mt className="flex flex-none items-center gap-2" style={{ fontSize: 13 }}>
                    <AskButton className="btn sm" style={{ height: 34, borderColor: "#dcd1fc", background: "transparent" }} />
                    <NewMeetingButton style={{ height: 34 }} />
                  </div>
                  <div className="flex flex-none items-center gap-2">
                    <FeedbackButton compact className="xl:hidden" />
                    <FeedbackButton className="hidden xl:flex" />
                    <NotificationBell notifications={notifications} />
                    <AccountMenu user={user} hat={hat} variant="header" nameFromXl />
                  </div>
                </header>
              }
              sidebar={
                <aside className={cx("flex flex-none flex-col border-r border-line bg-surface transition-[width] duration-150", collapsed ? "w-16" : "w-[232px]")}>
                  <Link href="/meetings" title="MahekOne Meetings" className="flex h-14 flex-none items-center gap-2.5 px-4 no-underline hover:no-underline">
                    {/* eslint-disable-next-line @next/next/no-img-element -- a 256px static mark, nothing for the optimiser to do */}
                    <img src="/brand/mahek-logo.png" alt="Mahek" width={30} height={30} className="h-7.5 w-7.5 flex-none rounded-full bg-surface object-contain" />
                    {collapsed ? null : (
                      <span className="text-md font-bold tracking-tight whitespace-nowrap text-ink">
                        MahekOne <span className="font-medium text-faint">Meetings</span>
                      </span>
                    )}
                  </Link>
                  <CollapsibleNav
                    storageKey="meetings.nav.open"
                    ariaLabel="Meetings sections"
                    pinned={nav.pinned}
                    groups={nav.groups}
                    countFor={(item) => counts[item.href]?.n ?? 0}
                    railed={collapsed}
                    renderIcon={(name, size) => <Icon name={name} size={size} className="flex-none" />}
                    badgeToneFor={(item) => (counts[item.href]?.late ? "danger" : "warn")}
                    showSizes={false}
                  />
                  {collapsed ? null : (
                    <div data-mt style={{ flex: "none", padding: 10, borderTop: "1px solid #dce3ee", marginTop: "auto" }}>
                      <div className="aibox" style={{ padding: "9px 11px", fontSize: 12 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                          <Sparkle size={13} />
                          {aiNote.title}
                        </div>
                        <div style={{ color: "#4f5bc4", marginTop: 2 }}>{aiNote.note}</div>
                      </div>
                    </div>
                  )}
                </aside>
              }
            >
              <div data-mt style={{ padding: "24px 24px 96px", maxWidth: 1440, width: "100%", boxSizing: "border-box" }}>
                {children}
              </div>
            </AppFrame>
          </div>
        </MeetingsUIProvider>
      </Suspense>
    </ToastProvider>
  );
}
