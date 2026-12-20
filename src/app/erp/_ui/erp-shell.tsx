"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { AppFrame } from "@/components/shell/app-frame";
import { AccountMenu } from "@/components/shell/account-menu";
import { HeaderLead } from "@/components/shell/header-lead";
import { CollapsibleNav, type NavRowGroup, type NavRowItem } from "@/components/shell/collapsible-nav";
import { FeedbackButton } from "@/components/shell/feedback-button";
import { Icon as ShellIcon } from "@/components/shell/icons";
import { NotificationBell } from "@/components/shell/notification-bell";
import { Button, cx } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/overlays";
import { ToastProvider, useToast } from "@/components/ui/toast";
import { erpLocateWorkingGodown, erpSetWorkingGodown, erpStartViewAs, erpStopViewAs, type ErpLocateResult } from "@/lib/actions/erp";
import { SmartSearch } from "@/components/shell/smart-search";
import { AskPanel } from "@/components/shell/ask-panel";
import { ERP_ASK } from "@/components/shell/ask-setups";
import type { ErpViewingAs } from "@/lib/erp/access";
import type { PreviewTargets } from "@/lib/services/erp-designation-service";
import type { Notification } from "@/db/schema";
import type { AppDefinition } from "@/lib/apps";
import { erpLink } from "@/lib/erp/registry";
import { nf } from "@/lib/erp/ui";
import { GodownPicker } from "./godown-picker";
import { Icon } from "./icons";
import { ErpUiProvider } from "./erp-ui";
import { IconButton } from "./look";

/* ---------------------------------------------------------------------------
 * The ERP's shell, and it is the CRM's shell.
 *
 * It was drawn from the ERP's own design with its own header, its own
 * sidebar, its own toast and its own search — a second answer to every
 * question the CRM's shell already answers, in the same suite, a click apart.
 * Somebody moving between the two apps learned two layouts. So this is the
 * CRM's pattern with the ERP's content: the same frame, the same header row
 * (switcher, collapse, wordmark, search, then Feedback, shortcuts, the bell and
 * the account), the same `CollapsibleNav` in the same 216px column and the
 * same account menu on its floor. What is the ERP's own is the working
 * location, which sits where the CRM's Viewing switch sits and is drawn the
 * same way, because it answers the same kind of question — whose figures am
 * I looking at.
 * ------------------------------------------------------------------------- */

/** Screens whose table wants the room: the sidebar starts shut there (the toggle opens it). */
const WIDE_SCREENS = new Set([erpLink("quoteManager")]);

export type NavScreen = { key: string; label: string; href: string; step?: number; heading?: string };
export type NavGroup = { id: string; label: string; icon: string; single: boolean; screens: NavScreen[] };

/** Every sub-item carries its own icon, as the CRM's do. */
const SCREEN_ICON: Record<string, string> = {
  dashboard: "dashboard",
  alerts: "bell",
  rawMaterials: "flask",
  suppliers: "people",
  products: "can",
  customers: "person",
  godowns: "home",
  refLists: "clipboard",
  requisitions: "clipboard",
  purchaseOrders: "book",
  register: "book",
  testing: "beaker",
  quoteManager: "calc",
  sfgBatches: "beaker",
  fgFill: "can",
  packBatches: "box",
  recipes: "file",
  stock: "db",
  stockCheck: "check",
  units: "grid",
  transfers: "swap",
  rmLevels: "chart",
  fgLevels: "chart",
  orders: "clipboard",
  underProcess: "clock",
  dispatch: "scan",
  dispatchRegister: "doc",
  trace: "pin",
  transport: "truck",
  requests: "chat",
  vendorReturns: "upload",
  customerReturns: "dl",
  emptyDrums: "bin",
  drumWeight: "flask",
  scrapSales: "wallet",
  expenses: "rupee",
  videos: "play",
  myTasks: "check",
  myExpenses: "wallet",
  feedback: "chat",
  settings: "settings",
};

/** The registry's group icons, in the shell set's names where it has one. */
const GROUP_ICON: Record<string, string> = { home: "dashboard", gear: "settings", file: "doc" };

/* The CRM's icon set first — so a shared idea (people, clock, rupee) is the
   same glyph in both apps — and the ERP's own for what the CRM never needed:
   flasks, cans, lorries. */
const SHELL_ICONS = new Set([
  "dashboard", "phone", "bell", "history", "rupee", "wallet", "doc", "eye", "person", "people", "warning",
  "chart", "target", "clipboard", "chat", "book", "search", "chevron", "chevronLeft", "close", "plus", "copy",
  "check", "alert", "menu", "grid", "settings", "signOut", "mail", "lock", "arrowRight", "tick", "clock",
]);

function renderIcon(name: string, size: number) {
  return SHELL_ICONS.has(name) ? <ShellIcon name={name} size={size} className="flex-none" /> : <Icon n={name} s={size} />;
}

const PINNED_GROUPS = new Set(["dashboard", "alerts"]);

const SHORTCUTS = [
  { what: "Focus search", key: "/" },
  { what: "Ask the ERP — end the search with a question mark", key: "?  Enter" },
  { what: "Close a dialog", key: "Esc" },
  { what: "Show this list", key: "?" },
];

export function ErpShell({
  nav,
  badges,
  user,
  hat,
  godowns,
  working,
  notifications,
  apps,
  voice = false,
  ask = false,
  locate = false,
  preview = null,
  children,
}: {
  nav: NavGroup[];
  /**
   * Each sidebar row's count of waiting work, by href. A PROMISE, because the
   * layout does not wait for it: the shell is drawn at once and the badges
   * fill in when the counting lands.
   */
  badges: Promise<Record<string, number>>;
  user: { name: string; email: string | null; phone: string | null; initials: string; role: string };
  hat: { label: string; sentence: string };
  godowns: { id: string; name: string }[];
  working: { id: string; name: string } | null;
  notifications: Notification[];
  /* The apps to switch between. Data, not a rendered switcher: an element
     built on the server and dropped into this header tripped React's key
     check on every render, which the CRM avoids by building its own. */
  apps: AppDefinition[];
  voice?: boolean;
  ask?: boolean;
  /** `erp.location.autoDetect` — find the working godown from where somebody stands. */
  locate?: boolean;
  /** Drawn only for an ERP administrator: who the ERP can be previewed as, and who it is being. */
  preview?: { targets: PreviewTargets; current: ErpViewingAs | null; self: { id: string; name: string } } | null;
  children: React.ReactNode;
}) {
  /* The sidebar is shut by default on the screens that need the width — the
     Quotation manager's table — and opened there with the same toggle. What
     somebody chose elsewhere is kept for the rest of the ERP. */
  const pathname = usePathname();
  const wide = WIDE_SCREENS.has(pathname);
  const [userCollapsed, setUserCollapsed] = useState(false);
  const [openedOn, setOpenedOn] = useState<string | null>(null);
  const collapsed = wide ? openedOn !== pathname : userCollapsed;
  const setCollapsed = (f: (c: boolean) => boolean) => {
    if (wide) setOpenedOn(f(collapsed) ? null : pathname);
    else setUserCollapsed(f);
  };
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  /* The last counts that landed: a refresh after a save keeps showing them until the new ones arrive, rather than blanking every badge. */
  const [counts, setCounts] = useState<Record<string, number>>({});
  useEffect(() => {
    let live = true;
    void badges.then((c) => {
      if (live) setCounts(c);
    });
    return () => {
      live = false;
    };
  }, [badges]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
      if (e.key === "?" && !typing) {
        e.preventDefault();
        setShortcutsOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const toRow = (s: NavScreen, fallback: string): NavRowItem => ({
    href: s.href,
    label: s.label,
    icon: SCREEN_ICON[s.key] ?? fallback,
    exact: s.href === "/erp",
    ...(s.step ? { step: s.step } : {}),
    ...(s.heading ? { heading: s.heading } : {}),
  });
  const pinned: NavRowItem[] = nav.filter((g) => PINNED_GROUPS.has(g.id)).flatMap((g) => g.screens.map((s) => toRow(s, g.icon)));
  const groups: NavRowGroup[] = nav
    .filter((g) => !PINNED_GROUPS.has(g.id))
    .map((g) => {
      const icon = GROUP_ICON[g.icon] ?? g.icon;
      /* A flat group's one row wears the group's icon, so it looks the same shut or open. */
      return { label: g.label, icon, items: g.screens.map((s) => (g.single ? { ...toRow(s, icon), icon } : toRow(s, icon))), flat: g.single };
    });

  return (
    <ToastProvider>
      <ErpUiProvider voice={voice}>
        {/* `data-v4` is what styles/v4-theme.css answers to — the v4 look the ERP and the CRM share. */}
        <div data-v4 className="contents">
        <AppFrame
          /* Used on a tablet at the godown gate as much as at a desk: no 1100px floor. */
          floor={false}
          sidebarFirst
          header={
            <header data-v4-header className="z-30 flex h-14 flex-none items-center gap-3 border-b border-brand-softer bg-brand-soft px-3">
              <div className="flex flex-none items-center">
                <HeaderLead
                  apps={apps}
                  current="erp"
                  collapsed={collapsed}
                  onToggleSidebar={() => setCollapsed((c) => !c)}
                  href="/erp"
                  label="MAHEK ERP"
                  wordmark={false}
                  toggleIcon={
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M4 5h16v14H4zM9 5v14" />
                    </svg>
                  }
                />
              </div>

              {/* The shared header box: find a customer, lot, PR, PO, box or
                  order — or, typed as a question, ask the ERP in the drawer. */}
              <SmartSearch
                endpoint="/api/erp/search"
                placeholder={ask ? "Search customers, lots, PRs, POs, boxes, orders — or ask a question" : "Search customers, lots, PRs, POs, boxes, orders"}
                ask={ask ? ERP_ASK.title : undefined}
                className="max-w-[520px]"
              />

              <div className="flex-1" />

              <div className="flex flex-none items-center gap-2">
                <WorkingAt godowns={godowns} working={working} locate={locate} />
                {ask ? <AskPanel setup={ERP_ASK} /> : null}
                {/* Below 1280px the header has a tablet's width to fit in: the
                    Feedback button and the account chip are drawn as icons. */}
                <FeedbackButton compact className="xl:hidden" />
                <FeedbackButton className="hidden xl:flex" />
                <IconButton label="Keyboard shortcuts" onClick={() => setShortcutsOpen(true)} className="text-meta font-medium">
                  ?
                </IconButton>
                <NotificationBell notifications={notifications} />
                <AccountMenu user={user} hat={hat} variant="header" nameFromXl />
              </div>
            </header>
          }
          sidebar={
            <aside
              className={cx(
                "flex flex-none flex-col border-r border-line bg-surface transition-[width] duration-150",
                collapsed ? "w-16" : "w-[232px]",
              )}
            >
              <Link href="/erp" title="MahekOne ERP" className="flex h-14 flex-none items-center gap-2.5 px-4 no-underline hover:no-underline">
                {/* eslint-disable-next-line @next/next/no-img-element -- a 256px static mark, nothing for the optimiser to do */}
                <img src="/brand/mahek-logo.png" alt="Mahek" width={30} height={30} className="h-7.5 w-7.5 flex-none rounded-full bg-surface object-contain" />
                {collapsed ? null : (
                  <span className="text-md font-bold tracking-tight whitespace-nowrap text-ink">
                    MahekOne <span className="font-medium text-faint">ERP</span>
                  </span>
                )}
              </Link>
              <CollapsibleNav
                storageKey="erp.nav.open"
                ariaLabel="ERP sections"
                pinned={pinned}
                groups={groups}
                countFor={(item) => counts[item.href] ?? 0}
                railed={collapsed}
                renderIcon={renderIcon}
                /* Alerts are the one queue that is red whatever it counts: an
                   open alert is something the ERP could not explain. */
                badgeToneFor={(item) => (item.href === erpLink("alerts") ? "danger" : "warn")}
                showSizes={false}
                flyout
              />
              {/* The account is in the header, top right; a second copy of it
                  here was the same name, the same menu, twice on one screen. */}
              {preview && !collapsed ? <PreviewAs preview={preview} /> : null}
            </aside>
          }
        >
          {preview?.current ? <PreviewBanner current={preview.current} /> : null}
          {children}
        </AppFrame>
        </div>

        <Modal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} title="Keyboard shortcuts" width={460}>
          <div className="flex flex-col">
            {SHORTCUTS.map((s) => (
              <div key={s.what} className="flex items-center justify-between border-b border-divider py-2.5 last:border-0">
                <span className="text-sm text-body">{s.what}</span>
                <kbd className="rounded-control border border-line bg-canvas px-2 py-0.5 font-mono text-xs text-body">{s.key}</kbd>
              </div>
            ))}
          </div>
        </Modal>
      </ErpUiProvider>
    </ToastProvider>
  );
}

/*
 * PREVIEW ACCESS AS — the design's control, at the foot of the sidebar where
 * the design puts it. It was a prototype's way of showing every role on one
 * page; here it is an administrator checking what a Quality tester actually
 * gets before handing the designation out, or why somebody says a screen is
 * missing. Read-only on the server, whatever this control says.
 */
function PreviewAs({ preview }: { preview: { targets: PreviewTargets; current: ErpViewingAs | null; self: { id: string; name: string } } }) {
  const router = useRouter();
  const { push } = useToast();
  const [busy, setBusy] = useState(false);
  const value = preview.current ? `${preview.current.kind}:${preview.current.id}` : "";
  const pick = async (v: string) => {
    const [kind, ...rest] = v.split(":");
    const id = rest.join(":");
    setBusy(true);
    try {
      if (!v) {
        /* Leaving a preview stays on this screen, as the banner's button does: every
           screen a preview could open, the administrator holds. */
        const r = await erpStopViewAs();
        if (!r.ok) return push(r.error, "error");
        push(r.message ?? "Back to your own ERP");
        router.refresh();
        return;
      }
      const r = await erpStartViewAs({ kind: kind as "designation" | "user", id });
      if (!r.ok) return push(r.error, "error");
      push(r.message ?? "Previewing");
      /* The dashboard, because the screen in view may be one this preview does not hold. */
      router.push("/erp");
      router.refresh();
    } catch {
      push("That did not go through. Check the connection and try again.", "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex-none border-t border-line p-2">
      <label
        className={cx(
          "flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5",
          preview.current ? "border-brand bg-brand-soft" : "border-line bg-page",
        )}
      >
        <span className="flex flex-none text-faint">
          <ShellIcon name="eye" size={15} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col leading-4">
          <span className="text-2xs text-faint">View the ERP as</span>
      <select
        value={value}
        onChange={(e) => void pick(e.target.value)}
        disabled={busy}
        aria-label="Preview access as"
        className={cx(
          "-ml-1 w-full min-w-0 cursor-pointer truncate border-0 bg-transparent text-meta font-semibold outline-none",
          preview.current ? "text-brand-hover" : "text-ink",
        )}
      >
        <option value="">Myself</option>
        {preview.targets.designations.length ? (
          <optgroup label="Designations">
            {preview.targets.designations.map((d) => (
              <option key={d.id} value={`designation:${d.id}`}>
                {d.name}
              </option>
            ))}
          </optgroup>
        ) : null}
        {preview.targets.people.filter((p) => p.id !== preview.self.id).length ? (
          <optgroup label="People">
            {preview.targets.people
              .filter((p) => p.id !== preview.self.id)
              .map((p) => (
                <option key={p.id} value={`user:${p.id}`}>
                  {p.name}
                  {p.designation ? ` — ${p.designation}` : ""}
                </option>
              ))}
          </optgroup>
        ) : null}
      </select>
        </span>
      </label>
    </div>
  );
}

/** Said across the top of every screen while previewing, with the way out beside it. */
function PreviewBanner({ current }: { current: ErpViewingAs }) {
  const router = useRouter();
  const { push } = useToast();
  const [busy, setBusy] = useState(false);
  const leave = async () => {
    setBusy(true);
    try {
      const r = await erpStopViewAs();
      if (!r.ok) return push(r.error, "error");
      push(r.message ?? "Back to your own ERP");
      router.refresh();
    } catch {
      push("That did not go through. Check the connection and try again.", "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-brand bg-brand-soft px-6 py-2 text-meta text-ink">
      <Icon n="lock" s={14} />
      <span>
        Previewing the ERP as <span className="font-medium">{current.label}</span>
        {current.kind === "designation" ? " (designation)" : ""} — read-only. Nothing you do here is saved
        {current.kind === "designation" ? ", and lists that belong to a person show yours" : ""}.
      </span>
      <span className="flex-1" />
      <Button type="button" size="sm" disabled={busy} onClick={() => void leave()}>
        Back to my ERP
      </Button>
    </div>
  );
}

/*
 * THE WORKING GODOWN CAN BE FOUND RATHER THAN PICKED. Once per tab, where the
 * browser already holds location permission, the shell takes a fix and asks
 * the server which assigned godown's fence it falls inside; the server
 * measures and switches, so a crafted fix can only pick what this menu offers.
 * It never puts up the browser's permission prompt on its own — a dialog on
 * every page load is how people learn to press Block — so where permission has
 * not been given the locate button beside the chip is the way to give it.
 * A godown chosen by hand stays chosen for the rest of the tab: the person
 * walking between two sheds knows where they are working better than a fix.
 */
const LOCATED_KEY = "erp.workingGodown.located";

function remembered(): boolean {
  try {
    return sessionStorage.getItem(LOCATED_KEY) === "1";
  } catch {
    return false;
  }
}
function remember() {
  try {
    sessionStorage.setItem(LOCATED_KEY, "1");
  } catch {
    /* private window — the worst case is one more check next page */
  }
}

/** A pressed button wants a fresh fix; the automatic check may reuse one a minute old. */
function readFix(fresh: boolean): Promise<{ lat: number; lng: number; accuracyM: number | null } | { error: string }> {
  return new Promise((resolve) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      resolve({ error: "This browser cannot share a location." });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracyM: Number.isFinite(p.coords.accuracy) ? p.coords.accuracy : null }),
      (e) =>
        resolve({
          error:
            e.code === e.PERMISSION_DENIED
              ? "Location is blocked for MahekOne in this browser — allow it in the address bar to find your godown."
              : "Could not get a location fix just now.",
        }),
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: fresh ? 0 : 60_000 },
    );
  });
}

/** What the result says, in words — null where there is nothing worth a toast. */
function locateLine(r: ErpLocateResult, asked: boolean): { text: string; tone?: "error" } | null {
  if ("status" in r) {
    if (r.status === "switched") return { text: `You are at ${r.godown} (${r.metres} m from its pin) · working location switched` };
    if (r.status === "already") return asked ? { text: `You are at ${r.godown} — already your working location` } : null;
    return asked ? { text: "Finding the godown by location is switched off in ERP settings", tone: "error" } : null;
  }
  if (!asked) return null;
  if (r.kind === "unpinned") return { text: "None of your godowns has a map pin yet — set one under Masters → Godowns", tone: "error" };
  if (r.kind === "imprecise") return { text: `Location is only good to ${r.accuracyM} m here — too vague to tell which godown. Pick it from the list.`, tone: "error" };
  return {
    text: r.nearest ? `Not inside any of your godowns — nearest is ${r.nearest.name}, ${r.nearest.metres >= 1000 ? `${(r.nearest.metres / 1000).toFixed(1)} km` : `${r.nearest.metres} m`} away` : "Not inside any of your godowns",
    tone: "error",
  };
}

/** Where this person is working — the CRM's Viewing switch, holding a godown. */
function WorkingAt({
  godowns,
  working,
  locate,
}: {
  godowns: { id: string; name: string }[];
  working: { id: string; name: string } | null;
  locate: boolean;
}) {
  const router = useRouter();
  const { push } = useToast();
  const [finding, setFinding] = useState(false);

  const find = (asked: boolean) => {
    setFinding(true);
    remember();
    void (async () => {
      try {
        const fix = await readFix(asked);
        if ("error" in fix) {
          if (asked) push(fix.error, "error");
          return;
        }
        const res = await erpLocateWorkingGodown(fix);
        if (!res.ok) {
          if (asked) push(res.error, "error");
          return;
        }
        const line = locateLine(res.data, asked);
        if (line) push(line.text, line.tone);
        if ("status" in res.data && res.data.status === "switched") router.refresh();
      } catch {
        if (asked) push("Could not find your godown just now. Check the connection and try again.", "error");
      } finally {
        setFinding(false);
      }
    })();
  };

  const multiple = godowns.length > 1;
  useEffect(() => {
    if (!locate || !multiple || remembered()) return;
    if (typeof navigator === "undefined" || !navigator.permissions?.query) return;
    let live = true;
    navigator.permissions
      .query({ name: "geolocation" as PermissionName })
      .then((p) => {
        if (live && p.state === "granted") find(false);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
    // Once per mount; `find` closes over nothing that changes the answer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locate, multiple]);

  if (!godowns.length) {
    return (
      <span
        title="Ask an ERP administrator to assign you to a godown"
        className="flex h-7.5 items-center rounded-control border border-dashed border-warn-line px-2 text-meta whitespace-nowrap text-warn-ink"
      >
        No godown assigned
      </span>
    );
  }
  return (
    <div data-working-at className="flex h-9 items-center gap-1 rounded-lg border border-brand-softer pr-1 pl-1">
      <GodownPicker
        look="chip"
        caption="Working at"
        value={working?.id ?? ""}
        label={working?.name ?? "Choose one"}
        items={godowns.map((g) => ({ v: g.id, l: g.name }))}
        placeholder={`Search ${nf(godowns.length)} godowns you are assigned to`}
        onPick={(id) => {
          if (!id) return;
          remember();
          void erpSetWorkingGodown(id)
            .then((res) => {
              if (res.ok) {
                push(res.message ?? "Working location changed");
                router.refresh();
              } else push(res.error, "error");
            })
            .catch(() => push("The working location did not change. Check the connection and try again.", "error"));
        }}
      />
      {locate && multiple ? (
        <button
          type="button"
          onClick={() => find(true)}
          disabled={finding}
          title="Find my godown from where I am standing"
          aria-label="Find my godown from where I am standing"
          className={cx(
            "inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-control text-muted hover:bg-canvas hover:text-brand-hover disabled:cursor-wait",
            finding && "animate-pulse text-brand-hover",
          )}
        >
          <Icon n="locate" s={14} />
        </button>
      ) : null}
    </div>
  );
}

