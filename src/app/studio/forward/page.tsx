import type { Metadata } from "next";
import Link from "next/link";
import { Badge, Callout, Card, PageHeader, cx } from "@/components/ui/primitives";
import { canOpenModule } from "@/lib/access";
import { requireUser } from "@/lib/auth";
import { stamp } from "@/lib/format";
import { isProductShare } from "@/lib/studio/domain/product-share";
import { myForwards, imageUrlOf } from "@/lib/studio/forward-service";
import { productShareTemplateConfig } from "@/lib/studio/inbox-service";
import { ForwardUpload } from "../_ui/forward-upload";
import { ProductShareStart } from "../_ui/product-share-start";

export const metadata: Metadata = { title: "Upload & Bulk Forward" };
export const dynamic = "force-dynamic";

export default async function ForwardHome({ searchParams }: { searchParams: Promise<{ mode?: string }> }) {
  const user = await requireUser();
  /* Product Sharing goes out through the WhatsApp Inbox, so only somebody holding it is offered the mode. */
  const canShare = await canOpenModule(user.id, "studio.inbox");
  const product = canShare && (await searchParams).mode === "product";
  const template = product ? await productShareTemplateConfig() : null;
  const forwards = await myForwards(user.id);
  return (
    <div className="mx-auto w-full min-w-0 px-6 py-6">
      <PageHeader title="Upload & Bulk Forward" subtitle="Upload a finished poster and forward the same picture, unchanged, to many of your own leads and customers." subtitleShown />
      {canShare ? (
        <div className="mb-3 flex flex-wrap gap-2" role="tablist" aria-label="Mode">
          {[
            { href: "/studio/forward", on: !product, label: "Poster forward" },
            { href: "/studio/forward?mode=product", on: product, label: "Product sharing" },
          ].map((m) => (
            <Link key={m.label} href={m.href} role="tab" aria-selected={m.on} className={cx("rounded-full border px-3 py-1 text-sm no-underline hover:no-underline", m.on ? "border-brand bg-brand-soft text-brand" : "border-line text-muted")}>
              {m.label}
            </Link>
          ))}
        </div>
      ) : null}
      {product ? (
        template ? (
          <Callout tone="info">
            <span className="block">
            Product Sharing sends the approved WhatsApp template <b>{template.name}</b> from the company number: your picture as its header, each customer&apos;s name as {"{{1}}"} and the product&apos;s name as {"{{2}}"}. Because it is an approved template, it also reaches people who have not written in the last 24 hours. Do Not Contact, WhatsApp DND, STOP, staff numbers and the weekly limit still apply.
            </span>
          </Callout>
        ) : (
          <Callout tone="warn">No approved WhatsApp template is set for Product Sharing (setting “Studio: the approved WhatsApp template a product is shared with”), so nothing can be sent.</Callout>
        )
      ) : (
        <Callout tone="info">MahekOne does not send WhatsApp messages itself. For each person it opens their chat with your message written; you attach the poster and press send, then mark it done here.</Callout>
      )}
      <div className="mt-4">{product ? <ProductShareStart template={template?.name ?? null} /> : <ForwardUpload />}</div>
      <h2 className="mb-2 mt-6 text-sm font-semibold text-ink">Your uploaded posters</h2>
      {!forwards.length ? (
        <p className="text-sm text-muted">Nothing uploaded yet.</p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {forwards.map((f) => (
            <Link key={f.id} href={`/studio/forward/${f.id}`} className="no-underline hover:no-underline">
              <Card className="overflow-hidden">
                {/* eslint-disable-next-line @next/next/no-img-element -- the uploaded poster, served by our own route */}
                <img src={imageUrlOf(f.id)} alt={f.title} className="aspect-square w-full bg-surface-2 object-contain" />
                <div className="p-3">
                  <div className="truncate text-sm font-medium text-ink">{f.title}</div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[12.5px] text-muted">
                    {isProductShare(f.kind) ? <Badge tone="muted">Product share · {f.productName}</Badge> : null}
                    {f.status === "cancelled" ? <Badge tone="neutral">Cancelled · {f.tally.sent} marked sent</Badge> : f.status === "draft" ? <Badge tone="warn">Not started</Badge> : isProductShare(f.kind) ? <Badge tone="brand">{f.tally.total} on the list</Badge> : <Badge tone="brand">{f.tally.sent} of {f.tally.total} marked sent</Badge>}
                    <span>{stamp(f.createdAt)}</span>
                  </div>
                </div>
              </Card>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
