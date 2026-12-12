/* TEMPORARY, while screens move to ../ui: the old call shapes over the new parts. Deleted with ../web. */
import type { CSSProperties, ReactNode } from "react";
import type { Task } from "@/lib/factory/types";
import { avStyle } from "../kit";
import { useStore } from "../state/store";
import { BoxesOn, MenuRow, PageHead, personAt, SectionLabel } from "./shared";
export const personAvatar = (key: string, s?: number): CSSProperties => avStyle(personAt(key), s);
export const boxesEl = (t: Task): ReactNode => <BoxesOn t={t} />;
export const menuRow = (l: string, s: string, icn: string, run: () => void, tone?: "danger", badge?: number): ReactNode => <MenuRow key={l} title={l} sub={s} icon={icn} onPress={run} danger={tone === "danger"} badge={badge} />;
export const pageHead = (title: string, sub?: string, back?: () => void): ReactNode => <PageHead title={title} sub={sub} onBack={back} />;
export const sectionLabel = (l: string): ReactNode => <SectionLabel>{l}</SectionLabel>;
/** A screen still drawn by the old function: it draws again on every change. */
export function Old({ draw }: { draw: () => ReactNode }) {
  useStore();
  return <>{draw()}</>;
}
